/**
 * Model-fingerprint check: is the relay actually serving the model it claims?
 *
 * Three independent kinds of evidence are collected:
 *
 * 1. Envelope metadata — the response `model` field, `id` prefix, and usage
 *    field dialect. A response `model` that differs from the requested model
 *    is direct evidence of substitution. Only raw-HTTP transports expose the
 *    envelope; the DSH host path reports it as unavailable.
 * 2. Identity self-report — the model is asked which model/company it is and
 *    the reply is matched against known model families. Weak on its own
 *    (system prompts and hallucination can skew it), so it never escalates
 *    beyond `warn`.
 * 3. Tokenizer calibration — the same mixed-script text is sent to the target
 *    and, when configured, to a reference channel. The same model tokenizes
 *    identical text identically, so a count ratio far from 1 means the
 *    upstream tokenizer (and therefore likely the model) differs.
 *
 * @module dsh-water-check/fingerprint
 */

import { formatRatio, formatTokens } from './format.mjs'
import { buildIdentityPrompt, buildTokenizerSample } from './payload.mjs'
import { summarizeCall } from './probe-call.mjs'
import { classifyInputCount, estimateTokens, median, textStats } from './token-estimate.mjs'

export const TOKENIZER_SAMPLE_CHARS = 1200
export const TOKENIZER_BASELINE_PROMPT = 'OK'

const IDENTITY_MAX_TOKENS = 96
const TOKENIZER_MAX_TOKENS = 16
const REFERENCE_RATIO_LOW = 0.85
const REFERENCE_RATIO_HIGH = 1.15
const TOKENIZER_SPREAD_INFO = 1.15
const TOKENIZER_SPREAD_WARN = 1.3

const FAMILIES = Object.freeze([
  { id: 'anthropic', label: 'Anthropic Claude', model: /^(claude|anthropic)/u, text: /\b(claude|anthropic|sonnet|opus|haiku)\b/giu },
  { id: 'openai', label: 'OpenAI GPT', model: /^(gpt|chatgpt|codex|text-davinci|davinci|o[134](?:-|$))/u, text: /\b(openai|chatgpt|codex|gpt(?:-?\d[\w.-]*)?)\b/giu },
  { id: 'deepseek', label: 'DeepSeek', model: /^deepseek/u, text: /(deepseek|深度求索)/giu },
  { id: 'google', label: 'Google Gemini', model: /^gemini/u, text: /(\bgemini\b|\bgoogle\b|\bbard\b|谷歌)/giu },
  { id: 'alibaba', label: '阿里通义千问', model: /^(qwen|qwq|tongyi)/u, text: /(qwen|通义|千问|alibaba|阿里)/giu },
  { id: 'zhipu', label: '智谱 GLM', model: /^(glm|chatglm|zhipu)/u, text: /(chatglm|\bglm\b|智谱|zhipu)/giu },
  { id: 'meta', label: 'Meta Llama', model: /^llama/u, text: /(\bllama\b|\bmeta\b)/giu },
  { id: 'xai', label: 'xAI Grok', model: /^grok/u, text: /(\bgrok\b|\bxai\b|x\.ai)/giu },
  { id: 'moonshot', label: '月之暗面 Kimi', model: /^(kimi|moonshot)/u, text: /(kimi|moonshot|月之暗面)/giu },
  { id: 'bytedance', label: '字节豆包', model: /^doubao/u, text: /(doubao|豆包|bytedance|字节跳动)/giu },
  { id: 'baidu', label: '百度文心', model: /^(ernie|wenxin)/u, text: /(ernie|文心|baidu|百度)/giu },
  { id: 'mistral', label: 'Mistral', model: /^(mistral|mixtral|codestral|ministral)/u, text: /\b(mistral|mixtral|codestral)\b/giu },
  { id: 'minimax', label: 'MiniMax', model: /^minimax/u, text: /(minimax|海螺)/giu },
  { id: '01ai', label: '零一万物 Yi', model: /^yi(?:-|$)/u, text: /(零一万物|01\.ai|\byi\b)/giu },
])

const ID_PREFIX_BY_PROTOCOL = Object.freeze({
  'openai-completions': 'chatcmpl',
  'openai-responses': 'resp',
  'anthropic-messages': 'msg',
})

const USAGE_STYLE_BY_FAMILY = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  deepseek: 'deepseek',
})

/**
 * Human label for a family id.
 * @param id - family id or null.
 * @returns label.
 */
export function familyLabel(id) {
  if (typeof id !== 'string' || id.length === 0) return '未知'
  return FAMILIES.find((family) => family.id === id)?.label ?? id
}

/**
 * Normalize a model id for comparison: lowercase, drop provider prefix and
 * date/version suffixes.
 * @param model - raw model id.
 * @returns normalized id.
 */
export function normalizeModelId(model) {
  let id = String(model ?? '').trim().toLowerCase()
  const slash = id.lastIndexOf('/')
  if (slash >= 0) id = id.slice(slash + 1)
  const at = id.indexOf('@')
  if (at > 0) id = id.slice(0, at)
  id = id.replace(/[-_](20\d{2}[-_]?\d{2}[-_]?\d{2})$/u, '')
  return id
}

/**
 * Infer the model family from a model id.
 * @param model - model id.
 * @returns family id or null.
 */
export function familyOfModel(model) {
  const id = normalizeModelId(model)
  if (id.length === 0) return null
  return FAMILIES.find((family) => family.model.test(id))?.id ?? null
}

/**
 * Infer the model family named in a free-text reply.
 * @param text - model reply.
 * @returns family id or null.
 */
export function detectFamilyFromText(text) {
  const value = typeof text === 'string' ? text : ''
  if (value.trim().length === 0) return null
  let best = null
  let bestScore = 0
  for (const family of FAMILIES) {
    const matches = value.match(family.text)
    const score = matches === null ? 0 : matches.length
    if (score > bestScore) {
      best = family.id
      bestScore = score
    }
  }
  return best
}

/**
 * Whether a response `model` field is consistent with the requested model.
 * @param requested - requested model id.
 * @param returned - model id echoed in the response.
 * @returns true/false, or null when either side is empty.
 */
export function modelNamesMatch(requested, returned) {
  const a = normalizeModelId(requested)
  const b = normalizeModelId(returned)
  if (a.length === 0 || b.length === 0) return null
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (!long.startsWith(`${short}-`)) return false
  const rest = long.slice(short.length + 1)
  return /^(latest|v\d+(?:\.\d+)*|\d{4,8})$/u.test(rest)
}

/**
 * Build the stored probe plan for a fingerprint job.
 * @param options - normalized fingerprint options.
 * @param seed - job seed used to make every prompt unique and reproducible.
 * @returns probe metadata list.
 */
export function buildFingerprintProbeItems(options, seed) {
  const probes = []
  const blank = (entry) => ({
    phase: 'pending',
    result: null,
    reference: null,
    referenceError: null,
    error: null,
    ...entry,
  })
  if (options.includeIdentity) {
    probes.push(blank({
      key: 'identity-self',
      kind: 'identity',
      subtype: 'self',
      label: '身份自述 · 模型名',
      maxTokens: IDENTITY_MAX_TOKENS,
    }))
    probes.push(blank({
      key: 'identity-maker',
      kind: 'identity',
      subtype: 'maker',
      label: '身份自述 · 开发方',
      maxTokens: IDENTITY_MAX_TOKENS,
    }))
  }
  if (options.includeTokenizer) {
    const samples = Math.max(1, Math.min(5, Number(options.tokenizerSamples) || 1))
    for (let index = 1; index <= samples; index += 1) {
      const nonce = `${seed}-tokenizer-${index}`
      const prompt = buildTokenizerSample({ chars: TOKENIZER_SAMPLE_CHARS, nonce })
      const stats = textStats(prompt)
      const estimate = estimateTokens(stats, 'en')
      probes.push(blank({
        key: `tokenizer-${index}`,
        kind: 'tokenizer',
        label: samples === 1 ? '分词器校准文本' : `分词器校准文本 #${index}`,
        maxTokens: TOKENIZER_MAX_TOKENS,
        targetChars: TOKENIZER_SAMPLE_CHARS,
        nonce,
        chars: stats.chars,
        bytes: stats.bytes,
        estimate: { low: estimate.low, expected: estimate.expected, high: estimate.high, hardMax: estimate.hardMax },
      }))
    }
    probes.push(blank({
      key: 'tokenizer-baseline',
      kind: 'tokenizer-baseline',
      label: '分词器基线',
      maxTokens: TOKENIZER_MAX_TOKENS,
    }))
  }
  return probes
}

/**
 * Rebuild one fingerprint probe's prompt from the job seed.
 * @param job - job carrying `seed`.
 * @param probe - stored probe metadata.
 * @returns prompt text.
 */
export function buildFingerprintPrompt(job, probe) {
  if (probe.kind === 'identity') {
    return buildIdentityPrompt(`${job.seed}-${probe.key}`, probe.subtype)
  }
  if (probe.kind === 'tokenizer-baseline') {
    return TOKENIZER_BASELINE_PROMPT
  }
  return buildTokenizerSample({
    chars: probe.targetChars ?? TOKENIZER_SAMPLE_CHARS,
    nonce: probe.nonce ?? `${job.seed}-${probe.key}`,
  })
}

/**
 * Execute (or resume) one fingerprint job.
 * @param job - job object mutated in place.
 * @param deps - `{ call, now, sleep, signal, onUpdate }`.
 */
export async function executeFingerprintJob(job, deps) {
  const { call, signal, onUpdate } = deps
  const update = async () => {
    await onUpdate?.()
  }
  const timeoutMs = job.options.timeout * 1000
  const reference = job.options.reference ?? null
  const referenceActive = reference !== null
    && !(reference.provider === job.provider && reference.model === job.model)

  for (const probe of job.probes) {
    if (probe.phase === 'done' || probe.phase === 'error') continue
    if (signal?.aborted) return
    probe.phase = 'probing'
    probe.error = null
    await update()

    const prompt = buildFingerprintPrompt(job, probe)
    const keepText = probe.kind === 'identity'
    const result = await call({
      prompt,
      maxTokens: probe.maxTokens,
      reasoningEffort: job.reasoning,
      timeoutMs,
      signal,
    })
    if (!result.ok && result.error?.code === 'ABORTED') {
      probe.phase = 'pending'
      await update()
      return
    }
    probe.result = summarizeCall(result, { keepText })
    if (result.ok) probe.phase = 'done'
    else {
      probe.phase = 'error'
      probe.error = result.error ?? { code: 'PROBE_FAILED', message: '探测失败' }
    }
    await update()

    if (referenceActive && result.ok && probe.reference === null) {
      const referenceResult = await call({
        prompt,
        maxTokens: probe.maxTokens,
        reasoningEffort: undefined,
        timeoutMs,
        signal,
        route: reference,
      })
      if (!referenceResult.ok && referenceResult.error?.code === 'ABORTED') {
        await update()
        return
      }
      if (referenceResult.ok) probe.reference = summarizeCall(referenceResult, { keepText })
      else probe.referenceError = referenceResult.error ?? { code: 'PROBE_FAILED', message: '参考渠道请求失败' }
      await update()
    }
  }
}

/**
 * Turn a failed probe into an error row.
 * @param probe - probe metadata.
 * @returns error row.
 */
function errorRow(probe) {
  return {
    key: probe.key,
    kind: probe.kind,
    label: probe.label,
    status: 'error',
    error: probe.error ?? probe.result?.error ?? { code: 'PROBE_FAILED', message: '探测失败' },
    flags: ['error'],
    severity: 'info',
  }
}

/**
 * Build one identity-probe row.
 * @param probe - probe metadata with a completed result.
 * @param claimedFamily - family inferred from the requested model id.
 * @returns summary row.
 */
function buildIdentityRow(probe, claimedFamily) {
  const result = probe.result
  if (!result?.ok) return errorRow(probe)
  const text = String(result.textPreview ?? '').trim().slice(0, 200)
  const family = detectFamilyFromText(text)
  const reference = probe.reference?.ok
    ? {
        text: String(probe.reference.textPreview ?? '').trim().slice(0, 200),
        family: detectFamilyFromText(probe.reference.textPreview ?? ''),
      }
    : null
  const flags = []
  let severity = 'ok'
  if (family === null) {
    flags.push('unclear')
    severity = 'info'
  } else if (claimedFamily === null) {
    flags.push('family_detected')
    severity = 'info'
  } else if (family !== claimedFamily) {
    flags.push('family_mismatch')
    severity = 'warn'
  } else {
    flags.push('family_match')
  }
  return {
    key: probe.key,
    kind: 'identity',
    subtype: probe.subtype,
    label: probe.label,
    status: 'ok',
    text,
    family,
    claimedFamily,
    reference,
    referenceError: probe.referenceError ?? null,
    flags,
    severity,
    durationMs: result.durationMs,
  }
}

/**
 * Build one tokenizer-probe row.
 * @param probe - probe metadata with a completed result.
 * @returns summary row.
 */
function buildTokenizerRow(probe) {
  const result = probe.result
  if (!result?.ok) return errorRow(probe)
  if (!result.hasUsage) {
    return {
      key: probe.key,
      kind: 'tokenizer',
      label: probe.label,
      status: 'no-usage',
      chars: probe.chars,
      bytes: probe.bytes,
      flags: ['no_usage'],
      severity: 'info',
    }
  }
  const estimate = probe.estimate
  const classification = classifyInputCount(result.promptTotal, estimate)
  const flags = [...classification.flags]
  let reference = null
  if (probe.reference?.ok && probe.reference.promptTotal > 0 && result.promptTotal > 0) {
    const ratio = result.promptTotal / probe.reference.promptTotal
    reference = {
      promptTotal: probe.reference.promptTotal,
      ratio,
      status: ratio > REFERENCE_RATIO_HIGH ? 'above' : ratio < REFERENCE_RATIO_LOW ? 'below' : 'ok',
    }
  }
  let severity = classification.severity
  if (reference !== null) {
    if (reference.status !== 'ok') {
      severity = 'critical'
      flags.push('reference_mismatch')
    } else if (severity !== 'critical') {
      severity = 'ok'
    }
  }
  return {
    key: probe.key,
    kind: 'tokenizer',
    label: probe.label,
    status: 'ok',
    chars: probe.chars,
    bytes: probe.bytes,
    reported: {
      promptTotal: result.promptTotal,
      inputTokens: result.inputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheWriteTokens: result.cacheWriteTokens,
      outputTokens: result.outputTokens,
    },
    estimate: {
      low: estimate.low,
      expected: estimate.expected,
      high: estimate.high,
      hardMax: estimate.hardMax,
    },
    ratio: classification.ratio,
    reference,
    referenceError: probe.referenceError ?? null,
    envelope: {
      responseModel: result.responseModel ?? null,
      responseId: result.responseId ?? null,
      systemFingerprint: result.systemFingerprint ?? null,
      usageStyle: result.usageStyle ?? null,
      protocol: result.protocol ?? null,
    },
    flags,
    severity,
    durationMs: result.durationMs,
  }
}

/**
 * Build one tokenizer-baseline row.
 * @param probe - probe metadata with a completed result.
 * @returns summary row.
 */
function buildBaselineRow(probe) {
  const result = probe.result
  if (!result?.ok) return errorRow(probe)
  if (!result.hasUsage) {
    return {
      key: probe.key,
      kind: 'tokenizer-baseline',
      label: probe.label,
      status: 'no-usage',
      flags: ['no_usage'],
      severity: 'info',
    }
  }
  return {
    key: probe.key,
    kind: 'tokenizer-baseline',
    label: probe.label,
    status: 'ok',
    reported: { promptTotal: result.promptTotal },
    reference: probe.reference?.ok && probe.reference.promptTotal > 0
      ? { promptTotal: probe.reference.promptTotal }
      : null,
    referenceError: probe.referenceError ?? null,
    flags: [],
    severity: 'ok',
    durationMs: result.durationMs,
  }
}

/**
 * Analyze a finished fingerprint job and build the verdict, findings, rows,
 * and evidence summary.
 * @param job - finished fingerprint job.
 * @returns analysis summary.
 */
export function analyzeFingerprintJob(job) {
  const claimedFamily = familyOfModel(job.model)
  const rows = job.probes.map((probe) => {
    if (probe.kind === 'identity') return buildIdentityRow(probe, claimedFamily)
    if (probe.kind === 'tokenizer-baseline') return buildBaselineRow(probe)
    return buildTokenizerRow(probe)
  })
  const okRows = rows.filter((row) => row.status === 'ok')
  const identityRows = rows.filter((row) => row.kind === 'identity' && row.status === 'ok')
  const tokenizerRows = rows.filter((row) => row.kind === 'tokenizer')
  const baselineRow = rows.find((row) => row.kind === 'tokenizer-baseline') ?? null
  const baselineTarget = baselineRow?.status === 'ok' ? baselineRow.reported.promptTotal : 0
  const baselineRef = baselineRow?.status === 'ok' && baselineRow.reference !== null ? baselineRow.reference.promptTotal : 0

  const findings = []
  const add = (id, severity, title, detail) => findings.push({ id, severity, title, detail })

  // --- Envelope metadata ---
  const envelopeRows = okRows.filter((row) => row.envelope !== undefined)
  const firstEnvelope = (field) => envelopeRows
    .map((row) => row.envelope[field])
    .find((value) => typeof value === 'string' && value.length > 0) ?? null
  const responseModel = firstEnvelope('responseModel')
  const responseId = firstEnvelope('responseId')
  const systemFingerprint = firstEnvelope('systemFingerprint')
  const usageStyle = firstEnvelope('usageStyle')
  const protocol = firstEnvelope('protocol')

  if (responseModel === null && responseId === null) {
    add(
      'ENVELOPE_UNAVAILABLE',
      'info',
      '未取得响应元数据',
      '当前通道（DSH 宿主 ctx.llm）不暴露原始响应包络，无法核对响应 model / id 字段；CLI 与 MCP 通道可以核对。',
    )
  } else {
    if (responseModel !== null) {
      const match = modelNamesMatch(job.model, responseModel)
      if (match === true) {
        add('ENVELOPE_MODEL_MATCH', 'ok', '响应 model 字段与请求一致', `请求 ${job.model}，响应 model=${responseModel}。`)
      } else if (match === false) {
        add(
          'ENVELOPE_MODEL_MISMATCH',
          'critical',
          '响应 model 字段与请求不一致',
          `请求 ${job.model}，但响应返回 model=${responseModel}。中转站很可能把请求路由到了其他模型。`,
        )
      }
    }
    if (responseId !== null && protocol !== null) {
      const expected = ID_PREFIX_BY_PROTOCOL[protocol]
      if (expected !== undefined && !responseId.startsWith(expected)) {
        add(
          'ENVELOPE_ID_MISMATCH',
          'warn',
          '响应 id 前缀与协议不符',
          `协议 ${protocol} 的响应 id 通常以 ${expected} 开头，实际为 ${responseId}。可能是中转站做了跨协议转换或改写了响应。`,
        )
      }
    }
    if (usageStyle !== null && claimedFamily !== null) {
      const expectedStyle = USAGE_STYLE_BY_FAMILY[claimedFamily]
      if (expectedStyle !== undefined && usageStyle !== expectedStyle && usageStyle !== 'generic') {
        add(
          'USAGE_STYLE_DIFFERS',
          'info',
          'usage 字段风格与标称模型家族不同',
          `标称 ${familyLabel(claimedFamily)}，但 usage 字段呈 ${usageStyle} 风格。仅作提示，很多中转站会统一字段格式。`,
        )
      }
    }
  }

  const responseModels = [...new Set(envelopeRows
    .map((row) => row.envelope.responseModel)
    .filter((value) => typeof value === 'string' && value.length > 0)
    .map((value) => normalizeModelId(value)))]
  if (responseModels.length > 1) {
    add(
      'ENVELOPE_MODEL_INCONSISTENT',
      'warn',
      '不同探针返回的响应 model 不一致',
      `多次请求返回了不同的响应 model：${responseModels.join('、')}。中转站可能在多个模型之间轮换路由。`,
    )
  }

  // --- Identity self-report ---
  if (identityRows.length > 0) {
    const mismatched = identityRows.filter((row) => row.flags.includes('family_mismatch'))
    const matched = identityRows.filter((row) => row.flags.includes('family_match'))
    if (mismatched.length > 0) {
      const example = mismatched[0]
      add(
        'IDENTITY_MISMATCH',
        'warn',
        '模型自述与标称模型不一致',
        `标称模型属于 ${familyLabel(claimedFamily)}，但「${example.label}」回复「${example.text}」，识别为 ${familyLabel(example.family)}。自述可能受系统提示或幻觉影响，需结合其他证据。`,
      )
    } else if (matched.length > 0) {
      add(
        'IDENTITY_MATCH',
        'ok',
        '模型自述与标称模型一致',
        `${matched.length} 条身份探针均指向 ${familyLabel(claimedFamily)}。`,
      )
    } else if (identityRows.some((row) => row.flags.includes('family_detected'))) {
      const example = identityRows.find((row) => row.flags.includes('family_detected'))
      add(
        'IDENTITY_DETECTED',
        'info',
        '模型自述已识别家族（标称模型家族未知）',
        `「${example.label}」回复「${example.text}」，识别为 ${familyLabel(example.family)}；标称模型 ${job.model} 不在已知家族表中，无法自动比对。`,
      )
    } else {
      add('IDENTITY_UNCLEAR', 'info', '模型自述无法识别家族', '回复中没有出现已知模型家族关键词，自述仅作参考。')
    }
    const refDiff = identityRows.find((row) => row.reference?.family && row.family && row.reference.family !== row.family)
    if (refDiff !== undefined) {
      add(
        'REFERENCE_IDENTITY_DIFFERS',
        'warn',
        '目标与参考渠道自述不同',
        `目标回复「${refDiff.text}」（${familyLabel(refDiff.family)}），参考渠道回复「${refDiff.reference.text}」（${familyLabel(refDiff.reference.family)}）。`,
      )
    }
  }

  // --- Tokenizer calibration ---
  const tokenizerSamples = tokenizerRows.map((row) => {
    if (row.status !== 'ok') {
      return { row, adjusted: null, ratio: null, estimateRatio: null, flags: row.flags, severity: row.severity }
    }
    const target = Math.max(1, row.reported.promptTotal - baselineTarget)
    const ref = row.reference !== null ? Math.max(1, row.reference.promptTotal - baselineRef) : null
    const ratio = ref === null ? null : target / ref
    const estimateRatio = target / Math.max(1, row.estimate.expected)
    const classification = classifyInputCount(target, row.estimate)
    const flags = [...classification.flags]
    let severity = classification.severity
    if (ratio !== null) {
      if (ratio > REFERENCE_RATIO_HIGH || ratio < REFERENCE_RATIO_LOW) {
        flags.push('reference_mismatch')
        severity = 'critical'
      } else if (severity !== 'critical') {
        severity = 'ok'
      }
    }
    return { row, adjusted: { target, ref }, ratio, estimateRatio, flags, severity }
  })
  const okTokenizer = tokenizerSamples.filter((sample) => sample.row.status === 'ok')
  const referenceRatios = okTokenizer.map((sample) => sample.ratio).filter((value) => value !== null)
  const medianRatio = median(referenceRatios)
  const spread = referenceRatios.length > 1 ? Math.max(...referenceRatios) / Math.min(...referenceRatios) : null
  const estimateRatios = okTokenizer.map((sample) => sample.estimateRatio)
  const medianEstimateRatio = median(estimateRatios)
  const estimateSpread = estimateRatios.length > 1 ? Math.max(...estimateRatios) / Math.min(...estimateRatios) : null

  if (tokenizerRows.length > 0) {
    if (okTokenizer.length === 0) {
      const failed = tokenizerRows.find((row) => row.status !== 'ok')
      add(
        'TOKENIZER_INCOMPLETE',
        'info',
        '分词器校准未完成',
        failed?.status === 'no-usage'
          ? '渠道未返回 usage，无法比较分词器计数。'
          : failed?.error?.message ?? '探测失败。',
      )
    } else if (medianRatio !== null) {
      const detail = `同一段校准文本（已扣除基线开销）：目标/参考渠道 token 比值中位数 ${formatRatio(medianRatio)}（各样本 ${referenceRatios.map((value) => formatRatio(value)).join(' / ')}）。同一模型的分词器应给出几乎相同的计数，差异超过 15% 说明上游很可能不是同一模型。`
      if (medianRatio > REFERENCE_RATIO_HIGH || medianRatio < REFERENCE_RATIO_LOW) {
        add('TOKENIZER_MISMATCH', 'critical', '分词器计数与参考渠道明显不同', detail)
      } else {
        add('TOKENIZER_MATCH', 'ok', '分词器计数与参考渠道一致', detail)
      }
      if (spread !== null && spread > TOKENIZER_SPREAD_INFO) {
        add(
          'TOKENIZER_UNSTABLE',
          spread > TOKENIZER_SPREAD_WARN ? 'warn' : 'info',
          '各样本的分词器比值波动较大',
          `${referenceRatios.length} 个样本的比值最大/最小为 ${formatRatio(spread)}，可能中转改写了 token 计数或路由不稳定。`,
        )
      }
    } else {
      const impossible = okTokenizer.find((sample) => sample.flags.includes('impossible'))
      const above = okTokenizer.find((sample) => sample.flags.includes('above'))
      if (impossible !== undefined) {
        add(
          'TOKENIZER_IMPLAUSIBLE',
          'critical',
          '分词器计数超过物理上限',
          `校准文本 ${formatTokens(impossible.row.bytes)} 字节，扣除基线后上报 ${formatTokens(impossible.adjusted.target)} token，超过 UTF-8 字节上限。`,
        )
      } else if (above !== undefined) {
        add(
          'TOKENIZER_ABOVE',
          'warn',
          '分词器计数高于参考区间',
          `校准文本 ${above.row.chars} 字符扣除基线后上报 ${formatTokens(above.adjusted.target)} token，约为期望值的 ${formatRatio(above.estimateRatio)}。未配置参考渠道，仅作粗略校验。`,
        )
      } else {
        add(
          'TOKENIZER_PLAUSIBLE',
          'ok',
          '分词器计数落在合理区间',
          `校准文本 ${okTokenizer[0].row.chars} 字符扣除基线后上报约 ${formatTokens(Math.round(median(okTokenizer.map((sample) => sample.adjusted.target)) ?? 0))} token（期望约 ${formatTokens(okTokenizer[0].row.estimate.expected)}）。未配置参考渠道，仅作粗略校验。`,
        )
      }
      if (estimateSpread !== null && estimateSpread > TOKENIZER_SPREAD_INFO) {
        add(
          'TOKENIZER_UNSTABLE',
          estimateSpread > TOKENIZER_SPREAD_WARN ? 'warn' : 'info',
          '各样本的分词器计数波动较大',
          `${estimateRatios.length} 个样本的计数/期望比值最大/最小为 ${formatRatio(estimateSpread)}，可能中转改写了 token 计数。`,
        )
      }
    }
  }

  // --- Overall verdict ---
  const critical = findings.filter((finding) => finding.severity === 'critical')
  const warns = findings.filter((finding) => finding.severity === 'warn')
  const oks = findings.filter((finding) => finding.severity === 'ok')
  let verdict
  let headline
  if (critical.length > 0) {
    verdict = 'mismatch'
    headline = `模型指纹不符：${critical[0].title}`
  } else if (warns.length > 0) {
    verdict = 'suspicious'
    headline = `模型指纹可疑：${warns[0].title}`
  } else if (oks.length > 0 && okRows.length > 0) {
    verdict = 'match'
    headline = '模型指纹与标称模型一致'
  } else {
    verdict = 'inconclusive'
    headline = '有效探针不足，无法判定模型指纹'
  }

  // --- Stats ---
  let requests = 0
  let promptTokens = 0
  let outputTokens = 0
  for (const probe of job.probes) {
    if (probe.result !== null) {
      requests += 1
      promptTokens += probe.result.promptTotal ?? 0
      outputTokens += probe.result.outputTokens ?? 0
    }
    if (probe.reference !== null) {
      requests += 1
      promptTokens += probe.reference.promptTotal ?? 0
      outputTokens += probe.reference.outputTokens ?? 0
    }
  }
  const stats = {
    requests,
    promptTokens,
    outputTokens,
    durationSeconds: Math.max(0, Math.round(((job.finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt ?? Date.now())) / 1000)),
  }

  return {
    verdict,
    headline,
    findings,
    rows,
    claimedFamily,
    identity: identityRows.map((row) => ({
      key: row.key,
      label: row.label,
      text: row.text,
      family: row.family,
      reference: row.reference,
      flags: row.flags,
    })),
    tokenizer: tokenizerRows.length === 0 ? null : {
      status: okTokenizer.length === 0 ? tokenizerRows[0].status : 'ok',
      chars: tokenizerRows[0].chars ?? null,
      bytes: tokenizerRows[0].bytes ?? null,
      reported: tokenizerRows[0].reported ?? null,
      estimate: tokenizerRows[0].estimate ?? null,
      reference: tokenizerRows[0].reference ?? null,
      flags: tokenizerRows[0].flags,
      baseline: baselineRow === null ? null : {
        status: baselineRow.status,
        reported: baselineRow.reported ?? null,
        reference: baselineRow.reference ?? null,
      },
      medianRatio,
      medianEstimateRatio,
      spread,
      samples: tokenizerSamples.map((sample) => ({
        key: sample.row.key,
        label: sample.row.label,
        status: sample.row.status,
        chars: sample.row.chars ?? null,
        bytes: sample.row.bytes ?? null,
        reported: sample.row.reported ?? null,
        estimate: sample.row.estimate ?? null,
        reference: sample.row.reference ?? null,
        adjusted: sample.adjusted,
        ratio: sample.ratio,
        estimateRatio: sample.estimateRatio,
        flags: sample.flags,
        severity: sample.severity,
      })),
    },
    envelope: {
      responseModel,
      responseId,
      systemFingerprint,
      usageStyle,
      protocol,
    },
    stats,
    routing: {
      target: { provider: job.provider, model: job.model },
      reference: job.options.reference,
    },
    generatedAt: job.finishedAt ?? Date.now(),
  }
}
