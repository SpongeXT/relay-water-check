/**
 * One direct model call through the host LLM service.
 *
 * Probes call `ctx.llm.prepareCall()` directly with a synthetic request-only
 * user message: nothing is appended to any session, and no tool loop is
 * involved. The call returns a plain record instead of throwing so a batch of
 * probes can keep going when one request fails.
 *
 * @module dsh-water-check/probe-call
 */

import { textStats } from './token-estimate.mjs'

/** Failure carrying a stable provider-neutral code. */
export class ProbeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ProbeError'
    this.code = code
  }
}

/**
 * Whether a chunk carries generated output for first-token timing.
 * @param chunk - stream chunk.
 * @returns true for a non-empty text/reasoning/tool-call fragment.
 */
function isTokenChunk(chunk) {
  switch (chunk?.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return typeof chunk.text === 'string' && chunk.text.length > 0
    case 'tool-call-delta':
      return (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0)
        || chunk.name !== undefined
    default:
      return false
  }
}

/**
 * Normalize mapped harness usage into explicit buckets.
 *
 * The harness reports three mutually exclusive input buckets: `inputTokens`
 * is uncached input, `cacheReadTokens` is cache-hit input, and
 * `cacheWriteTokens` is cache creation. `promptTotal` is their sum.
 * @param usage - mapped `TokenUsage`, possibly undefined.
 * @returns normalized counts and `hasUsage`.
 */
export function normalizeUsage(usage) {
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  const hasUsage = usage !== null && typeof usage === 'object'
  const inputTokens = num(usage?.inputTokens)
  const outputTokens = num(usage?.outputTokens)
  const cacheReadTokens = num(usage?.cacheReadTokens)
  const cacheWriteTokens = num(usage?.cacheWriteTokens)
  return {
    hasUsage,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTotal: inputTokens + cacheReadTokens + cacheWriteTokens,
    cacheOverPrompt: false,
  }
}

/**
 * Run one probe request and return a structured record.
 * @param input - `{ llm, route, prompt, maxTokens, reasoningEffort, signal, timeoutMs, now }`.
 * @returns record with usage, response text stats, timings, or `{ ok: false, error }`.
 */
export async function callModel(input) {
  const {
    llm,
    route,
    prompt,
    maxTokens = 32,
    reasoningEffort,
    signal,
    timeoutMs = 120_000,
    now = Date.now,
  } = input

  const startedAt = now()
  const controller = new AbortController()
  let timedOut = false
  const onOuterAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  let firstTokenAt
  let text = ''
  let reasoning = ''
  let usage
  let finish

  try {
    if (signal?.aborted) throw new ProbeError('ABORTED', '探测已取消')
    const config = { provider: route.provider, model: route.model }
    if (Number.isSafeInteger(maxTokens) && maxTokens > 0) config.maxTokens = maxTokens
    const configure = typeof reasoningEffort === 'string' && reasoningEffort.length > 0
      ? (controls) => ({ ...controls, reasoningEffort })
      : (controls) => controls
    const prepared = await llm.prepareCall(config, controller.signal, configure)
    const options = {
      ...prepared.config,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: controller.signal,
    }

    for await (const chunk of prepared.stream(options)) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'usage') {
        usage = chunk.usage
        continue
      }
      if (chunk.type === 'finish') {
        finish = chunk.reason
        continue
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text
      if (firstTokenAt === undefined && isTokenChunk(chunk)) firstTokenAt = now()
    }
    const finishedAt = now()

    if (signal?.aborted) throw new ProbeError('ABORTED', '探测已取消')
    if (timedOut) throw new ProbeError('TIMEOUT', `单次请求超时（${Math.round(timeoutMs / 1000)}s）`)
    if (finish?.kind === 'aborted') throw new ProbeError('ABORTED', '探测已取消')
    if (finish?.kind === 'error' && usage === undefined) {
      throw new ProbeError(finish.failure?.code ?? 'LLM_ERROR', finish.failure?.message ?? '渠道请求失败')
    }

    const normalized = normalizeUsage(usage)
    const visible = textStats(text)
    const thinking = textStats(reasoning)
    return {
      ok: true,
      ...normalized,
      text,
      reasoning,
      textStats: visible,
      reasoningStats: thinking,
      startedAt,
      firstTokenAt: firstTokenAt ?? null,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      finishKind: finish?.kind ?? null,
    }
  } catch (error) {
    const finishedAt = now()
    let normalizedError = error
    if (timedOut) normalizedError = new ProbeError('TIMEOUT', `单次请求超时（${Math.round(timeoutMs / 1000)}s）`)
    else if (signal?.aborted) normalizedError = new ProbeError('ABORTED', '探测已取消')
    else if (normalizedError?.name === 'AbortError') normalizedError = new ProbeError('ABORTED', '探测已取消')
    else if (!(normalizedError instanceof ProbeError)) {
      normalizedError = new ProbeError(
        typeof normalizedError?.code === 'string' ? normalizedError.code : 'PROBE_FAILED',
        normalizedError instanceof Error ? normalizedError.message : String(error),
      )
    }
    return {
      ok: false,
      error: { code: normalizedError.code, message: normalizedError.message },
      hasUsage: false,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      promptTotal: 0,
      cacheOverPrompt: false,
      text: '',
      reasoning: '',
      textStats: textStats(''),
      reasoningStats: textStats(''),
      startedAt,
      firstTokenAt: null,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      finishKind: null,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onOuterAbort)
  }
}

/**
 * Compact a call record for persistence and summaries.
 * @param record - result from callModel.
 * @param options - `{ keepText }` keeps a bounded preview of output text.
 * @returns serializable summary without prompt-sized payloads.
 */
export function summarizeCall(record, options = {}) {
  const base = {
    ok: record.ok === true,
    error: record.error ?? null,
    hasUsage: record.hasUsage === true,
    inputTokens: record.inputTokens ?? 0,
    outputTokens: record.outputTokens ?? 0,
    cacheReadTokens: record.cacheReadTokens ?? 0,
    cacheWriteTokens: record.cacheWriteTokens ?? 0,
    promptTotal: record.promptTotal ?? 0,
    cacheOverPrompt: record.cacheOverPrompt === true,
    protocol: record.protocol ?? null,
    responseModel: record.responseModel ?? null,
    responseId: record.responseId ?? null,
    systemFingerprint: record.systemFingerprint ?? null,
    usageStyle: record.usageStyle ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs ?? 0,
    finishKind: record.finishKind ?? null,
  }
  if (options.keepText === true) {
    base.textStats = record.textStats ?? textStats('')
    base.reasoningStats = record.reasoningStats ?? textStats('')
    base.textPreview = typeof record.text === 'string' ? record.text.slice(0, 2000) : ''
    base.reasoningPreview = typeof record.reasoning === 'string' ? record.reasoning.slice(0, 1000) : ''
  }
  return base
}
