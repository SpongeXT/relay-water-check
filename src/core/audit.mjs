/**
 * Billing-water audit: does the relay report the tokens it actually served?
 *
 * Probes cover four independent claims a relay can bend:
 *
 * 1. Input counting — several content types at several lengths must produce
 *    plausible token counts that scale with the text. A count above the UTF-8
 *    byte ceiling is physically impossible; a count that ignores length is a
 *    fabricated `usage`. A second, optional channel tokenizing the same text
 *    gives the strongest one-to-one comparison.
 * 2. Output counting — reported output tokens must fit within the bytes of
 *    content actually streamed back (visible text plus any streamed reasoning),
 *    and must respect `max_tokens`.
 * 3. Cache billing — after a warm-up, an identical prefix must report cache
 *    reads without inflating the total prompt count (double charging a cache
 *    hit is a common relay bug).
 * 4. Effective multiplier — the claimed multiplier times the measured input
 *    inflation gives the effective multiplier the user actually pays.
 *
 * @module dsh-water-check/audit
 */

import { formatRatio, formatTokens } from './format.mjs'
import {
  buildCachePayload,
  buildCachePrompt,
  buildInputSample,
  buildListOutputPrompt,
  buildShortOutputPrompt,
} from './payload.mjs'
import { summarizeCall } from './probe-call.mjs'
import {
  classifyInputCount,
  classifyOutputCount,
  estimateOutputFromCounts,
  estimateTokens,
  median,
  mergeStats,
  textStats,
} from './token-estimate.mjs'

const TYPE_LABELS = Object.freeze({
  en: '英文',
  zh: '中文',
  code: '代码',
  json: 'JSON',
})

const CACHE_CHECK_CHARS = 6000
const SHORT_OUTPUT_MAX_TOKENS = 16

/**
 * Build the stored probe plan for an audit job.
 * @param options - normalized audit options.
 * @param seed - job seed used to make every prompt unique and reproducible.
 * @returns probe metadata list.
 */
export function buildAuditProbeItems(options, seed) {
  const probes = []

  for (const type of options.inputTypes) {
    for (const size of options.sizes) {
      const key = `input-${type}-${size}`
      const prompt = buildInputSample({ type, chars: size, nonce: `${seed}-${key}` })
      const stats = textStats(prompt)
      const estimate = estimateTokens(stats, type)
      probes.push({
        key,
        kind: 'input',
        contentType: type,
        targetChars: size,
        label: `${TYPE_LABELS[type] ?? type} · ${formatTokens(size)} 字符`,
        maxTokens: options.maxTokens,
        chars: stats.chars,
        bytes: stats.bytes,
        estimate: { low: estimate.low, expected: estimate.expected, high: estimate.high, hardMax: estimate.hardMax },
        phase: 'pending',
        result: null,
        reference: null,
        referenceError: null,
        error: null,
      })
    }
  }

  if (options.includeOutput) {
    probes.push({
      key: 'output-short',
      kind: 'output',
      subtype: 'short',
      label: '输出 · 短回复（OK）',
      maxTokens: SHORT_OUTPUT_MAX_TOKENS,
      phase: 'pending',
      result: null,
      reference: null,
      referenceError: null,
      error: null,
    })
    probes.push({
      key: 'output-list',
      kind: 'output',
      subtype: 'list',
      label: '输出 · 数字列表 1–120',
      maxTokens: options.outputMaxTokens,
      phase: 'pending',
      result: null,
      reference: null,
      referenceError: null,
      error: null,
    })
  }

  if (options.includeCache) {
    for (const subtype of ['warm', 'hit']) {
      probes.push({
        key: `cache-${subtype}`,
        kind: 'cache',
        subtype,
        label: subtype === 'warm' ? '缓存 · 首次（预热）' : '缓存 · 复测（命中）',
        maxTokens: 16,
        chars: CACHE_CHECK_CHARS,
        phase: 'pending',
        result: null,
        reference: null,
        referenceError: null,
        error: null,
      })
    }
  }

  return probes
}

/**
 * Rebuild one audit probe's prompt from the job seed.
 * @param job - job carrying `seed`.
 * @param probe - stored probe metadata.
 * @returns prompt text.
 */
export function buildAuditPrompt(job, probe) {
  if (probe.kind === 'input') {
    return buildInputSample({ type: probe.contentType, chars: probe.targetChars, nonce: `${job.seed}-${probe.key}` })
  }
  if (probe.kind === 'output') {
    return probe.subtype === 'short'
      ? buildShortOutputPrompt(`${job.seed}-${probe.key}`)
      : buildListOutputPrompt(`${job.seed}-${probe.key}`)
  }
  const prefix = buildCachePayload({ chars: probe.chars ?? CACHE_CHECK_CHARS, nonce: `${job.seed}-cache-pair` })
  return buildCachePrompt(prefix)
}

/**
 * Execute (or resume) one audit job.
 * @param job - job object mutated in place.
 * @param deps - `{ call, now, sleep, signal, onUpdate }`.
 */
export async function executeAuditJob(job, deps) {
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

    const prompt = buildAuditPrompt(job, probe)
    const keepText = probe.kind === 'output'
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

    // Reference comparison is meaningful for input counts; output text can
    // legitimately differ between two runs, and the cache pair is local.
    if (probe.kind === 'input' && referenceActive && result.ok && probe.reference === null) {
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
      if (referenceResult.ok) probe.reference = summarizeCall(referenceResult)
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
 * Build one input-probe row and its flags.
 * @param probe - probe metadata with a completed result.
 * @returns summary row.
 */
function buildInputRow(probe) {
  const result = probe.result
  if (!result?.ok) return errorRow(probe)
  if (!result.hasUsage) {
    return {
      key: probe.key,
      kind: 'input',
      label: probe.label,
      contentType: probe.contentType,
      targetChars: probe.targetChars,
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
  const cacheOverPrompt = result.cacheOverPrompt === true || result.cacheReadTokens > result.promptTotal
  if (cacheOverPrompt) flags.push('cache_over_prompt')
  else if (result.cacheReadTokens > Math.max(16, result.promptTotal * 0.2)) flags.push('cache_polluted')

  let reference = null
  if (probe.reference?.ok && probe.reference.promptTotal > 0) {
    const ratio = result.promptTotal / probe.reference.promptTotal
    reference = {
      promptTotal: probe.reference.promptTotal,
      ratio,
      status: ratio > 1.15 ? 'above' : ratio < 0.85 ? 'below' : 'ok',
    }
  }

  let severity = classification.severity
  if (reference !== null && reference.ratio > 1.2 && severity !== 'critical') severity = 'warn'
  if (flags.includes('cache_polluted') && severity === 'ok') severity = 'warn'
  if (cacheOverPrompt) severity = 'critical'

  return {
    key: probe.key,
    kind: 'input',
    label: probe.label,
    contentType: probe.contentType,
    targetChars: probe.targetChars,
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
    flags,
    severity,
    durationMs: result.durationMs,
  }
}

/**
 * Build one output-probe row and its flags.
 * @param probe - probe metadata with a completed result.
 * @returns summary row.
 */
function buildOutputRow(probe) {
  const result = probe.result
  if (!result?.ok) return errorRow(probe)
  if (!result.hasUsage) {
    return {
      key: probe.key,
      kind: 'output',
      label: probe.label,
      subtype: probe.subtype,
      status: 'no-usage',
      maxTokens: probe.maxTokens,
      flags: ['no_usage'],
      severity: 'info',
    }
  }
  const visible = result.textStats ?? textStats('')
  const reasoning = result.reasoningStats ?? textStats('')
  const counts = mergeStats(visible, reasoning)
  const estimate = estimateOutputFromCounts(counts)
  const classification = classifyOutputCount(result.outputTokens, estimate)
  const flags = [...classification.flags]

  if (result.outputTokens > probe.maxTokens + 2) flags.push('over_max')
  if (counts.chars === 0) flags.push('empty_output')
  if (reasoning.chars === 0 && visible.bytes > 0 && result.outputTokens > visible.bytes + 24 && result.outputTokens > 24) {
    flags.push('hidden_reasoning')
  }

  let severity = classification.severity
  if (flags.includes('over_max') && severity === 'ok') severity = 'warn'
  if (flags.includes('hidden_reasoning') && severity === 'ok') severity = 'warn'
  if (flags.includes('empty_output') && severity === 'ok') severity = 'info'

  return {
    key: probe.key,
    kind: 'output',
    label: probe.label,
    subtype: probe.subtype,
    status: 'ok',
    maxTokens: probe.maxTokens,
    reported: {
      outputTokens: result.outputTokens,
      promptTotal: result.promptTotal,
      inputTokens: result.inputTokens,
      cacheReadTokens: result.cacheReadTokens,
    },
    content: {
      chars: counts.chars,
      bytes: counts.bytes,
      textChars: visible.chars,
      textBytes: visible.bytes,
      reasoningChars: reasoning.chars,
      reasoningBytes: reasoning.bytes,
    },
    estimate: {
      low: estimate.low,
      expected: estimate.expected,
      high: estimate.high,
      hardMax: estimate.hardMax,
    },
    ratio: classification.ratio,
    flags,
    severity,
    textPreview: result.textPreview ?? '',
    durationMs: result.durationMs,
  }
}

/**
 * Evaluate the warm-up / cache-hit pair.
 * @param probes - all probe metadata.
 * @returns cache check object or null.
 */
function buildCacheCheck(probes) {
  const warm = probes.find((probe) => probe.kind === 'cache' && probe.subtype === 'warm')
  const hit = probes.find((probe) => probe.kind === 'cache' && probe.subtype === 'hit')
  if (warm === undefined || hit === undefined || warm.result === null || hit.result === null) return null
  const base = {
    warm: warm.result,
    hit: hit.result,
    warmError: warm.result.ok ? null : warm.result.error ?? warm.error,
    hitError: hit.result.ok ? null : hit.result.error ?? hit.error,
  }
  if (!warm.result.ok || !hit.result.ok) {
    return { ...base, status: 'error', severity: 'info', flags: ['cache_error'] }
  }
  if (!warm.result.hasUsage || !hit.result.hasUsage) {
    return { ...base, status: 'no-usage', severity: 'info', flags: ['cache_no_usage'] }
  }
  const warmTotal = warm.result.promptTotal
  const hitTotal = hit.result.promptTotal
  const cacheRead = hit.result.cacheReadTokens
  const uncached = hit.result.inputTokens + hit.result.cacheWriteTokens
  const hitRatio = hitTotal > 0 ? cacheRead / hitTotal : 0
  const inflation = warmTotal > 0 ? hitTotal / warmTotal : null
  const flags = []
  let status
  let severity
  if (cacheRead <= 0) {
    status = 'no-hit'
    severity = 'info'
    flags.push('cache_no_hit')
  } else if (hit.result.cacheOverPrompt === true || cacheRead > hitTotal) {
    status = 'double-charge'
    severity = 'critical'
    flags.push('cache_double_charge', 'cache_over_prompt')
  } else if ((inflation !== null && inflation > 1.3)
    || (warmTotal > 0 && uncached > warmTotal * 0.75 && cacheRead > warmTotal * 0.3)) {
    status = 'double-charge'
    severity = 'critical'
    flags.push('cache_double_charge')
  } else if (warmTotal > 0 && uncached > warmTotal * 0.35) {
    status = 'partial-charge'
    severity = 'warn'
    flags.push('cache_partial_charge')
  } else {
    status = 'ok'
    severity = 'ok'
    flags.push('cache_billing_ok')
  }
  return {
    ...base,
    status,
    severity,
    flags,
    warmTotal,
    hitTotal,
    cacheRead,
    uncached,
    hitRatio,
    inflation,
  }
}

/**
 * Analyze a finished audit job and build the verdict, findings, rows, and
 * effective-multiplier estimate.
 * @param job - finished audit job.
 * @returns analysis summary.
 */
export function analyzeAuditJob(job) {
  const rows = []
  for (const probe of job.probes) {
    if (probe.kind === 'input') rows.push(buildInputRow(probe))
    else if (probe.kind === 'output') rows.push(buildOutputRow(probe))
  }
  const inputRows = rows.filter((row) => row.kind === 'input')
  const outputRows = rows.filter((row) => row.kind === 'output')
  const okInput = inputRows.filter((row) => row.status === 'ok')
  const okOutput = outputRows.filter((row) => row.status === 'ok')
  const cacheCheck = buildCacheCheck(job.probes)

  const findings = []
  const add = (id, severity, title, detail) => findings.push({ id, severity, title, detail })

  // --- Input side: scaling, hard impossibility, plausibility ---
  const byType = new Map()
  for (const row of okInput) {
    if (!byType.has(row.contentType)) byType.set(row.contentType, [])
    byType.get(row.contentType).push(row)
  }
  for (const [type, group] of byType) {
    const sorted = [...group].sort((a, b) => a.chars - b.chars)
    if (sorted.length < 2) continue
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    if (last.reported.promptTotal <= first.reported.promptTotal * 1.15 && last.chars >= first.chars * 2.5) {
      add(
        'INPUT_FLAT_COUNTING',
        'critical',
        `「${TYPE_LABELS[type] ?? type}」输入 token 与文本长度几乎无关`,
        `${first.chars} 字符上报 ${formatTokens(first.reported.promptTotal)} token，${last.chars} 字符只上报 ${formatTokens(last.reported.promptTotal)} token。正常分词器应随长度近似线性增长；该计数疑似伪造。`,
      )
    }
  }

  const impossibleInput = okInput.filter((row) => row.flags.includes('impossible'))
  if (impossibleInput.length > 0) {
    const example = impossibleInput[0]
    add(
      'INPUT_IMPOSSIBLE',
      'critical',
      '上报的输入 token 超过文本字节上限',
      `${impossibleInput.length} 条探针的输入 token 高于 UTF-8 字节数 + 模板开销（物理上限）。例如「${example.label}」：${formatTokens(example.bytes)} 字节上报 ${formatTokens(example.reported.promptTotal)} token。输入计数确定被注水。`,
    )
  }

  const aboveInput = okInput.filter((row) => row.flags.includes('above'))
  if (aboveInput.length >= Math.max(2, Math.ceil(okInput.length * 0.34))) {
    const ratio = median(aboveInput.map((row) => row.ratio))
    add(
      'INPUT_INFLATED',
      'warn',
      '多数探针的输入 token 高于合理区间',
      `${aboveInput.length}/${okInput.length} 条探针超过参考区间上限的 1.35 倍，中位为期望值的 ${formatRatio(ratio)}。可能站点对输入计数注水，或使用了明显不同的分词器。`,
    )
  }

  const belowInput = okInput.filter((row) => row.flags.includes('below'))
  if (belowInput.length >= Math.max(2, Math.ceil(okInput.length * 0.5))) {
    add(
      'INPUT_BELOW',
      'info',
      '输入 token 低于常见分词器范围',
      `${belowInput.length}/${okInput.length} 条探针低于参考区间下限的 0.6 倍。通常只是模板不计费或分词器更省 token，不构成注水证据。`,
    )
  }

  const polluted = okInput.filter((row) => row.flags.includes('cache_polluted'))
  if (polluted.length > 0) {
    add(
      'CACHE_ON_UNIQUE_INPUT',
      'warn',
      '唯一前缀的探针也报告了缓存命中',
      `${polluted.length} 条带随机 nonce 的探针返回了 cacheReadTokens。可能站点按非前缀方式复用或伪造了缓存字段，建议结合缓存寿命测试复核。`,
    )
  }

  const overPrompt = okInput.filter((row) => row.flags.includes('cache_over_prompt'))
  if (overPrompt.length > 0) {
    const example = overPrompt[0]
    add(
      'CACHE_OVER_PROMPT',
      'critical',
      '上报的缓存读 token 超过总 prompt',
      `${overPrompt.length} 条探针的 cacheReadTokens 大于 prompt 总 token。例如「${example.label}」：总 prompt ${formatTokens(example.reported.promptTotal)}，其中缓存读 ${formatTokens(example.reported.cacheReadTokens)}。缓存读是 prompt 的子集，超过总数说明 usage 被改写或伪造。`,
    )
  }

  // --- Reference-channel comparison ---
  const referenceRows = okInput.filter((row) => row.reference !== null)
  let referenceSummary = null
  if (referenceRows.length >= 2) {
    const ratios = referenceRows.map((row) => row.reference.ratio)
    const med = median(ratios)
    const min = Math.min(...ratios)
    const max = Math.max(...ratios)
    const above = ratios.filter((ratio) => ratio > 1.15).length
    referenceSummary = { count: referenceRows.length, median: med, min, max, aboveCount: above }
    if (med > 1.2 && above >= Math.ceil(referenceRows.length * 0.6)) {
      add(
        'INPUT_REFERENCE_INFLATED',
        'critical',
        '与参考渠道逐条对比，输入 token 明显膨胀',
        `${referenceRows.length} 条相同文本：目标渠道 / 参考渠道的中位比为 ${formatRatio(med)}（范围 ${formatRatio(min)}–${formatRatio(max)}，${above} 条 > 1.15×）。在模型与分词器相同的前提下，这是直接的输入注水证据。`,
      )
    } else if (med >= 0.82 && med <= 1.2) {
      add(
        'INPUT_REFERENCE_MATCH',
        'ok',
        '与参考渠道输入计数一致',
        `${referenceRows.length} 条相同文本的中位比为 ${formatRatio(med)}（范围 ${formatRatio(min)}–${formatRatio(max)}）。`,
      )
    } else if (med < 0.82) {
      add(
        'INPUT_REFERENCE_LOWER',
        'info',
        '输入计数低于参考渠道',
        `目标 / 参考中位比为 ${formatRatio(med)}（范围 ${formatRatio(min)}–${formatRatio(max)}）。可能分词器更省 token 或站点少计，不构成注水。`,
      )
    } else {
      add(
        'INPUT_REFERENCE_MIXED',
        'warn',
        '与参考渠道的输入计数差异不一致',
        `目标 / 参考中位比为 ${formatRatio(med)}（范围 ${formatRatio(min)}–${formatRatio(max)}），不同长度的比值波动较大，建议重测。`,
      )
    }
  } else if (referenceRows.length === 1) {
    add('INPUT_REFERENCE_INCOMPLETE', 'info', '参考渠道有效对比不足', '只取得 1 条可对比结果，无法形成统计结论。')
  }

  if (okInput.length > 0 && !findings.some((finding) => ['INPUT_IMPOSSIBLE', 'INPUT_INFLATED', 'INPUT_FLAT_COUNTING', 'INPUT_REFERENCE_INFLATED', 'CACHE_OVER_PROMPT'].includes(finding.id))) {
    add(
      'INPUT_OK',
      'ok',
      '输入计数未发现异常',
      `${okInput.length} 条输入探针的计数随长度增长，且落在参考区间内。局部低于参考区间只代表分词器差异。`,
    )
  }

  // --- Output side ---
  if (okOutput.length > 0) {
    const overMax = okOutput.filter((row) => row.flags.includes('over_max'))
    if (overMax.length > 0) {
      const example = overMax[0]
      add(
        'OUTPUT_MAX_IGNORED',
        'warn',
        '上报输出 token 超过 max_tokens 上限',
        `${overMax.length} 条输出探针超过请求的 max_tokens。例如「${example.label}」：max_tokens=${example.maxTokens}，上报 output ${formatTokens(example.reported.outputTokens)} token。可能忽略了参数，或把隐藏思考计入输出。`,
      )
    }

    const impossibleOutput = okOutput.filter((row) => row.flags.includes('impossible'))
    const hidden = okOutput.filter((row) => row.flags.includes('hidden_reasoning'))
    if (impossibleOutput.length > 0 || hidden.length > 0) {
      const example = (impossibleOutput[0] ?? hidden[0])
      add(
        'OUTPUT_IMPOSSIBLE',
        'warn',
        '上报输出 token 高于实际返回内容',
        `${example.label}：收到正文 ${example.content.textChars} 字 / ${example.content.textBytes} 字节，思考 ${example.content.reasoningChars} 字，但上报 output ${formatTokens(example.reported.outputTokens)} token。可能隐藏了思考链并按输出计费，或输出计数虚报。若该模型默认不下发思考内容，本条不能单独定罪。`,
      )
    }

    const aboveOutput = okOutput.filter((row) => row.flags.includes('above') && !row.flags.includes('impossible'))
    if (aboveOutput.length > 0) {
      add(
        'OUTPUT_ABOVE',
        'warn',
        '上报输出 token 高于参考区间',
        `${aboveOutput.length} 条输出探针高于参考区间上限的 1.4 倍，最高为期望值的 ${formatRatio(Math.max(...aboveOutput.map((row) => row.ratio)))}。`,
      )
    }

    if (!findings.some((finding) => ['OUTPUT_MAX_IGNORED', 'OUTPUT_IMPOSSIBLE', 'OUTPUT_ABOVE'].includes(finding.id))) {
      add(
        'OUTPUT_OK',
        'ok',
        '输出计数未发现异常',
        `${okOutput.length} 条输出探针的上报 token 与实际收到内容及 max_tokens 上限相符。`,
      )
    }
  }

  // --- Cache billing side ---
  if (cacheCheck !== null) {
    if (cacheCheck.status === 'double-charge') {
      const overNote = cacheCheck.flags.includes('cache_over_prompt')
        ? `复测上报的缓存读 ${formatTokens(cacheCheck.cacheRead)} 已超过总 prompt ${formatTokens(cacheCheck.hitTotal)}，usage 字段自相矛盾。`
        : ''
      add(
        'CACHE_DOUBLE_CHARGE',
        'critical',
        '缓存命中后疑似重复计费',
        `首次 prompt ${formatTokens(cacheCheck.warmTotal)} token；复测 prompt ${formatTokens(cacheCheck.hitTotal)} token（${formatRatio(cacheCheck.inflation)}），其中缓存读 ${formatTokens(cacheCheck.cacheRead)}、未缓存 ${formatTokens(cacheCheck.uncached)}。命中缓存后总 prompt 不应膨胀，疑似把缓存部分又按未缓存计了一次。${overNote}`,
      )
    } else if (cacheCheck.status === 'partial-charge') {
      add(
        'CACHE_PARTIAL_CHARGE',
        'warn',
        '缓存命中后未缓存部分偏高',
        `复测未缓存输入 ${formatTokens(cacheCheck.uncached)} token，占首次 prompt 的 ${formatRatio(cacheCheck.warmTotal > 0 ? cacheCheck.uncached / cacheCheck.warmTotal : null)}；缓存读 ${formatTokens(cacheCheck.cacheRead)}（${formatTokens(cacheCheck.hitTotal)} 总 prompt vs 首次 ${formatTokens(cacheCheck.warmTotal)}）。`,
      )
    } else if (cacheCheck.status === 'no-hit') {
      add(
        'CACHE_NO_HIT',
        'info',
        '复测未报告缓存命中',
        `预热 prompt ${formatTokens(cacheCheck.warmTotal)} token，立即复测仍未返回 cacheReadTokens，无法核对缓存计费。可能该渠道未启用缓存或剥离了缓存字段。`,
      )
    } else if (cacheCheck.status === 'ok') {
      add(
        'CACHE_BILLING_OK',
        'ok',
        '缓存命中计费自洽',
        `复测总 prompt ${formatTokens(cacheCheck.hitTotal)} ≈ 首次 ${formatTokens(cacheCheck.warmTotal)}，其中缓存读 ${formatTokens(cacheCheck.cacheRead)}（${(cacheCheck.hitRatio * 100).toFixed(1)}%）、未缓存 ${formatTokens(cacheCheck.uncached)}。`,
      )
    } else {
      add('CACHE_INCONCLUSIVE', 'info', '缓存计费核对未完成', cacheCheck.warmError?.message ?? cacheCheck.hitError?.message ?? '渠道未返回 usage，无法判定。')
    }
  }

  // --- Overall verdict ---
  const critical = findings.filter((finding) => finding.severity === 'critical')
  const warns = findings.filter((finding) => finding.severity === 'warn')
  const oks = findings.filter((finding) => finding.severity === 'ok')
  let verdict
  let headline
  if (critical.length > 0) {
    verdict = 'inflated'
    headline = `检测到水分：${critical[0].title}`
  } else if (warns.length > 0) {
    verdict = 'suspect'
    headline = `发现可疑项：${warns[0].title}`
  } else if (oks.length > 0 && (okInput.length > 0 || okOutput.length > 0)) {
    verdict = 'clean'
    headline = '在本次检测范围内未发现注水'
  } else {
    verdict = 'inconclusive'
    headline = '有效探针不足，无法判定'
  }

  // --- Effective multiplier ---
  let inputInflation
  if (referenceSummary !== null) {
    inputInflation = {
      value: referenceSummary.median,
      min: referenceSummary.min,
      max: referenceSummary.max,
      source: 'reference',
    }
  } else if (okInput.length > 0) {
    const ratios = okInput.map((row) => row.ratio)
    inputInflation = {
      value: median(ratios),
      min: Math.min(...ratios),
      max: Math.max(...ratios),
      source: 'heuristic',
    }
  } else {
    inputInflation = null
  }
  const claimed = job.options.claimedMultiplier
  const effective = inputInflation === null
    ? null
    : {
        claimed,
        inputInflation: inputInflation.value,
        effective: claimed * inputInflation.value,
        min: claimed * inputInflation.min,
        max: claimed * inputInflation.max,
        source: inputInflation.source,
      }

  // --- Stats ---
  let requests = 0
  let promptTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  for (const probe of job.probes) {
    if (probe.result !== null) {
      requests += 1
      promptTokens += probe.result.promptTotal ?? 0
      outputTokens += probe.result.outputTokens ?? 0
      cacheReadTokens += probe.result.cacheReadTokens ?? 0
      cacheWriteTokens += probe.result.cacheWriteTokens ?? 0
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
    cacheReadTokens,
    cacheWriteTokens,
    durationSeconds: Math.max(0, Math.round(((job.finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt ?? Date.now())) / 1000)),
  }

  return {
    verdict,
    headline,
    findings,
    rows,
    inputInflation,
    reference: referenceSummary,
    cacheCheck,
    effectiveMultiplier: effective,
    stats,
    routing: {
      target: { provider: job.provider, model: job.model },
      reference: job.options.reference,
    },
    generatedAt: job.finishedAt ?? Date.now(),
  }
}
