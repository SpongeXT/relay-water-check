/**
 * Raw HTTP transports for the standalone CLI (no DSH dependency).
 *
 * Supports the three wire protocols relays expose to coding agents:
 * - `openai-completions` — POST /chat/completions (most relays, Cline, etc.)
 * - `openai-responses`   — POST /responses (Codex CLI and compatible relays)
 * - `anthropic-messages` — POST /v1/messages (Claude Code and compatible relays)
 *
 * Each transport returns the same record shape as `callModel()` so the TTL and
 * audit engines are shared between the DSH plugin and the CLI.
 *
 * @module dsh-water-check/standalone/transport
 */

import { ProbeError } from '../core/probe-call.mjs'
import { textStats } from '../core/token-estimate.mjs'

const SUPPORTED_PROTOCOLS = Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages'])

/**
 * Validate a protocol name.
 * @param protocol - candidate.
 * @returns normalized protocol.
 */
export function normalizeProtocol(protocol) {
  const value = typeof protocol === 'string' ? protocol.trim().toLowerCase() : ''
  if (!SUPPORTED_PROTOCOLS.includes(value)) {
    throw new Error(`不支持的协议：${protocol ?? ''}（可选 ${SUPPORTED_PROTOCOLS.join(' / ')}）`)
  }
  return value
}

/**
 * Join a base URL with a protocol suffix without doubling path segments.
 * @param baseURL - configured base URL.
 * @param suffix - endpoint path.
 * @returns absolute URL.
 */
export function joinEndpoint(baseURL, suffix) {
  const base = String(baseURL ?? '').trim().replace(/\/+$/u, '')
  if (base.endsWith(suffix)) return base
  return `${base}${suffix}`
}

/**
 * Anthropic endpoint: `/messages` appended to `/v1` bases, or `/v1/messages` otherwise.
 * @param baseURL - configured base URL.
 * @returns absolute URL.
 */
export function anthropicEndpoint(baseURL) {
  const base = String(baseURL ?? '').trim().replace(/\/+$/u, '')
  if (base.endsWith('/messages')) return base
  if (base.endsWith('/v1')) return `${base}/messages`
  return `${base}/v1/messages`
}

/**
 * Parse an SSE payload into `{ event, data }` records.
 * @param raw - full response text.
 * @returns array of events.
 */
export function parseSse(raw) {
  const events = []
  let dataLines = []
  let eventName = null
  const flush = () => {
    if (dataLines.length > 0) events.push({ event: eventName, data: dataLines.join('\n') })
    dataLines = []
    eventName = null
  }
  for (const line of String(raw).split(/\r?\n/u)) {
    if (line === '') {
      flush()
      continue
    }
    if (line.startsWith(':')) continue
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim()
      continue
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /u, ''))
  }
  flush()
  return events
}

/**
 * Try JSON parsing, returning undefined on failure.
 * @param text - candidate JSON.
 * @returns parsed value or undefined.
 */
function tryJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Coerce a count to a non-negative finite number.
 * @param value - candidate.
 * @returns number.
 */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Normalize OpenAI Chat Completions usage.
 *
 * `prompt_tokens` includes cached tokens on this protocol. DeepSeek also
 * reports `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`, while OpenAI
 * uses `prompt_tokens_details.cached_tokens`.
 * @param usage - raw usage object.
 * @returns normalized usage buckets, or null when absent.
 */
export function normalizeOpenAiChatUsage(usage) {
  if (usage === null || typeof usage !== 'object') return null
  const hasAny = usage.prompt_tokens !== undefined || usage.input_tokens !== undefined
    || usage.completion_tokens !== undefined || usage.output_tokens !== undefined
  if (!hasAny) return null
  const prompt = num(usage.prompt_tokens ?? usage.input_tokens)
  const output = num(usage.completion_tokens ?? usage.output_tokens)
  const details = usage.prompt_tokens_details ?? usage.input_tokens_details ?? {}
  const cacheRead = num(details.cached_tokens ?? usage.cached_tokens ?? usage.prompt_cache_hit_tokens)
  const cacheOverPrompt = cacheRead > prompt
  const cacheWrite = Math.min(num(details.cache_write_tokens ?? usage.cache_write_tokens), Math.max(0, prompt - cacheRead))
  const uncached = Math.max(0, prompt - cacheRead - cacheWrite)
  return {
    hasUsage: true,
    inputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    promptTotal: prompt,
    ...(cacheOverPrompt ? { cacheOverPrompt: true } : {}),
  }
}

/**
 * Normalize OpenAI Responses usage.
 * @param usage - raw usage object (`input_tokens`, `output_tokens`, details).
 * @returns normalized usage buckets, or null when absent.
 */
export function normalizeResponsesUsage(usage) {
  if (usage === null || typeof usage !== 'object') return null
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return null
  const totalInput = num(usage.input_tokens)
  const output = num(usage.output_tokens)
  const details = usage.input_tokens_details ?? {}
  const cacheRead = num(details.cached_tokens)
  const cacheOverPrompt = cacheRead > totalInput
  const cacheWrite = Math.min(num(details.cache_write_tokens), Math.max(0, totalInput - cacheRead))
  const uncached = Math.max(0, totalInput - cacheRead - cacheWrite)
  return {
    hasUsage: true,
    inputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    promptTotal: totalInput,
    ...(cacheOverPrompt ? { cacheOverPrompt: true } : {}),
  }
}

/**
 * Normalize Anthropic Messages usage. `input_tokens` already excludes cache
 * reads and cache creation, so the three buckets are disjoint.
 * @param usage - raw usage object.
 * @returns normalized usage buckets, or null when absent.
 */
export function normalizeAnthropicUsage(usage) {
  if (usage === null || typeof usage !== 'object') return null
  if (usage.input_tokens === undefined && usage.output_tokens === undefined
    && usage.cache_read_input_tokens === undefined && usage.cache_creation_input_tokens === undefined) return null
  const input = num(usage.input_tokens)
  const output = num(usage.output_tokens)
  const cacheRead = num(usage.cache_read_input_tokens)
  const cacheWrite = num(usage.cache_creation_input_tokens)
  return {
    hasUsage: true,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    promptTotal: input + cacheRead + cacheWrite,
  }
}

/**
 * Extract text from an OpenAI Chat content field (string or parts array).
 * @param content - delta/message content.
 * @returns text.
 */
function chatContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    if (typeof part.text === 'string') out += part.text
    else if (typeof part.content === 'string') out += part.content
  }
  return out
}

/**
 * Classify which cache-field dialect an OpenAI-style usage object uses.
 * @param usage - raw usage object.
 * @returns `deepseek`, `openai`, `generic`, or null.
 */
function openAiUsageStyle(usage) {
  if (usage === null || typeof usage !== 'object') return null
  if (usage.prompt_cache_hit_tokens !== undefined || usage.prompt_cache_miss_tokens !== undefined) return 'deepseek'
  if (usage.prompt_tokens_details !== undefined || usage.input_tokens_details !== undefined) return 'openai'
  if (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined) return 'generic'
  return null
}

/**
 * Parse an OpenAI Chat Completions response (SSE or JSON).
 * @param raw - response text.
 * @returns `{ usage, text, reasoning, finishKind, meta }`.
 */
export function parseOpenAiChatResponse(raw) {
  const trimmed = String(raw).trim()
  let usage = null
  let text = ''
  let reasoning = ''
  let finishKind = null
  const meta = { responseModel: null, responseId: null, systemFingerprint: null, usageStyle: null }
  const consume = (payload) => {
    if (payload === null || typeof payload !== 'object') return
    if (payload.error !== undefined) {
      const message = payload.error?.message ?? JSON.stringify(payload.error)
      throw new ProbeError('UPSTREAM_ERROR', String(message))
    }
    if (typeof payload.model === 'string' && payload.model.length > 0) meta.responseModel = payload.model
    if (typeof payload.id === 'string' && payload.id.length > 0) meta.responseId = payload.id
    if (typeof payload.system_fingerprint === 'string' && payload.system_fingerprint.length > 0) meta.systemFingerprint = payload.system_fingerprint
    const style = openAiUsageStyle(payload.usage)
    if (style !== null) meta.usageStyle = style
    const normalized = normalizeOpenAiChatUsage(payload.usage)
    if (normalized !== null) usage = normalized
    const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
    if (choice === null || typeof choice !== 'object') return
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) finishKind = choice.finish_reason
    const delta = choice.delta ?? choice.message ?? {}
    text += chatContentText(delta.content)
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
    else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning
  }

  if (trimmed.includes('data:')) {
    for (const event of parseSse(trimmed)) {
      if (event.data === '[DONE]') continue
      const payload = tryJson(event.data)
      if (payload !== undefined) consume(payload)
    }
  } else {
    const payload = tryJson(trimmed)
    if (payload === undefined) throw new ProbeError('INVALID_RESPONSE', `响应不是合法 JSON 或 SSE：${trimmed.slice(0, 200)}`)
    consume(payload)
  }
  return { usage, text, reasoning, finishKind, meta }
}

/**
 * Extract Output text/reasoning from a Responses API `output` array.
 * @param output - response.output.
 * @returns `{ text, reasoning }`.
 */
function responsesOutputText(output) {
  let text = ''
  let reasoning = ''
  if (!Array.isArray(output)) return { text, reasoning }
  for (const item of output) {
    if (item === null || typeof item !== 'object') continue
    if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary : []
      for (const part of summary) if (typeof part?.text === 'string') reasoning += part.text
      continue
    }
    const content = Array.isArray(item.content) ? item.content : []
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      if (typeof part.text === 'string') text += part.text
    }
  }
  return { text, reasoning }
}

/**
 * Parse an OpenAI Responses API response (SSE or JSON).
 * @param raw - response text.
 * @returns `{ usage, text, reasoning, finishKind, meta }`.
 */
export function parseResponsesResponse(raw) {
  const trimmed = String(raw).trim()
  let usage = null
  let text = ''
  let reasoning = ''
  let finishKind = null
  let completedResponse = null
  const meta = { responseModel: null, responseId: null, systemFingerprint: null, usageStyle: null }

  const captureMeta = (response) => {
    if (response === null || typeof response !== 'object') return
    if (typeof response.model === 'string' && response.model.length > 0) meta.responseModel = response.model
    if (typeof response.id === 'string' && response.id.length > 0) meta.responseId = response.id
    if (typeof response.system_fingerprint === 'string' && response.system_fingerprint.length > 0) meta.systemFingerprint = response.system_fingerprint
    if (response.usage !== null && typeof response.usage === 'object') meta.usageStyle = 'openai'
  }

  const consume = (eventName, payload) => {
    if (payload === null || typeof payload !== 'object') return
    const type = typeof eventName === 'string' && eventName.length > 0 ? eventName : payload.type
    if (type === 'response.output_text.delta' && typeof payload.delta === 'string') text += payload.delta
    else if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && typeof payload.delta === 'string') reasoning += payload.delta
    else if (type === 'response.completed' || type === 'response.incomplete') {
      completedResponse = payload.response ?? payload
    } else if (type === 'response.failed' || type === 'error') {
      const err = payload.response?.error ?? payload.error ?? payload
      throw new ProbeError('UPSTREAM_ERROR', String(err?.message ?? JSON.stringify(err).slice(0, 300)))
    }
    if (payload.response !== undefined && payload.response?.usage !== undefined) {
      completedResponse = payload.response
    }
    captureMeta(payload.response ?? payload)
    const normalized = normalizeResponsesUsage(payload.usage ?? payload.response?.usage)
    if (normalized !== null) usage = normalized
  }

  if (trimmed.includes('data:')) {
    for (const event of parseSse(trimmed)) {
      if (event.data === '[DONE]') continue
      const payload = tryJson(event.data)
      if (payload !== undefined) consume(event.event, payload)
    }
  } else {
    const payload = tryJson(trimmed)
    if (payload === undefined) throw new ProbeError('INVALID_RESPONSE', `响应不是合法 JSON 或 SSE：${trimmed.slice(0, 200)}`)
    consume(payload.type, payload)
    if (payload.response !== undefined) completedResponse = payload.response
  }

  if (completedResponse !== null) {
    captureMeta(completedResponse)
    const normalized = normalizeResponsesUsage(completedResponse.usage)
    if (normalized !== null) usage = normalized
    if (typeof completedResponse.status === 'string') {
      finishKind = completedResponse.status === 'completed' ? 'stop'
        : completedResponse.status === 'incomplete' ? 'length'
          : completedResponse.status === 'failed' ? 'error' : completedResponse.status
    }
    if (text.length === 0 && reasoning.length === 0) {
      const extracted = responsesOutputText(completedResponse.output)
      text = extracted.text
      reasoning = extracted.reasoning
    }
  }
  return { usage, text, reasoning, finishKind, meta }
}

/**
 * Parse an Anthropic Messages response (SSE or JSON).
 * @param raw - response text.
 * @returns `{ usage, text, reasoning, finishKind, meta }`.
 */
export function parseAnthropicResponse(raw) {
  const trimmed = String(raw).trim()
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let hasUsage = false
  let text = ''
  let reasoning = ''
  let finishKind = null
  const meta = { responseModel: null, responseId: null, systemFingerprint: null, usageStyle: null }

  const captureMeta = (message) => {
    if (message === null || typeof message !== 'object') return
    if (typeof message.model === 'string' && message.model.length > 0) meta.responseModel = message.model
    if (typeof message.id === 'string' && message.id.length > 0) meta.responseId = message.id
  }

  const mergeUsage = (usage) => {
    if (usage === null || typeof usage !== 'object') return
    meta.usageStyle = 'anthropic'
    if (usage.input_tokens !== undefined) {
      input = num(usage.input_tokens)
      hasUsage = true
    }
    if (usage.cache_read_input_tokens !== undefined) {
      cacheRead = num(usage.cache_read_input_tokens)
      hasUsage = true
    }
    if (usage.cache_creation_input_tokens !== undefined) {
      cacheWrite = num(usage.cache_creation_input_tokens)
      hasUsage = true
    }
    if (usage.output_tokens !== undefined) {
      output = num(usage.output_tokens)
      hasUsage = true
    }
  }

  const consume = (eventName, payload) => {
    if (payload === null || typeof payload !== 'object') return
    const type = typeof payload.type === 'string' ? payload.type : eventName
    if (type === 'error') {
      const err = payload.error ?? payload
      throw new ProbeError('UPSTREAM_ERROR', String(err?.message ?? JSON.stringify(err).slice(0, 300)))
    }
    if (type === 'message_start') {
      captureMeta(payload.message)
      mergeUsage(payload.message?.usage)
      return
    }
    if (type === 'content_block_delta') {
      const delta = payload.delta ?? {}
      if (delta.type === 'text_delta' && typeof delta.text === 'string') text += delta.text
      else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') reasoning += delta.thinking
      else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') text += delta.partial_json
      return
    }
    if (type === 'message_delta') {
      mergeUsage(payload.usage)
      if (typeof payload.delta?.stop_reason === 'string') finishKind = payload.delta.stop_reason
      return
    }
    if (type === 'message' && Array.isArray(payload.content)) {
      captureMeta(payload)
      mergeUsage(payload.usage)
      for (const block of payload.content) {
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text
        else if (block?.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking
      }
      if (typeof payload.stop_reason === 'string') finishKind = payload.stop_reason
    }
  }

  if (trimmed.includes('data:')) {
    for (const event of parseSse(trimmed)) {
      if (event.data === '[DONE]') continue
      const payload = tryJson(event.data)
      if (payload !== undefined) consume(event.event, payload)
    }
  } else {
    const payload = tryJson(trimmed)
    if (payload === undefined) throw new ProbeError('INVALID_RESPONSE', `响应不是合法 JSON 或 SSE：${trimmed.slice(0, 200)}`)
    consume(payload.type, payload)
  }

  const usage = hasUsage
    ? {
        hasUsage: true,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        promptTotal: input + cacheRead + cacheWrite,
      }
    : null
  return { usage, text, reasoning, finishKind, meta }
}

/**
 * Build a timeout-aware error result matching `callModel`'s shape.
 * @param error - thrown error.
 * @param startedAt - start epoch ms.
 * @param finishedAt - end epoch ms.
 * @param timedOut - whether our timer fired.
 * @param signal - outer abort signal.
 * @param timeoutMs - timeout setting.
 * @returns failure record.
 */
function failureRecord(error, startedAt, finishedAt, timedOut, signal, timeoutMs) {
  let code = typeof error?.code === 'string' ? error.code : 'PROBE_FAILED'
  let message = error instanceof Error ? error.message : String(error)
  if (timedOut) {
    code = 'TIMEOUT'
    message = `单次请求超时（${Math.round(timeoutMs / 1000)}s）`
  } else if (signal?.aborted || error?.name === 'AbortError') {
    code = 'ABORTED'
    message = '探测已取消'
  }
  return {
    ok: false,
    error: { code, message },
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
    responseModel: null,
    responseId: null,
    systemFingerprint: null,
    usageStyle: null,
  }
}

/**
 * Create a raw-HTTP probe call for one endpoint/model.
 * @param config - `{ protocol, baseURL, apiKey, model, headers, anthropicCache }`.
 * @returns `call(input)` matching the shared probe-call contract.
 */
export function createHttpCall(config) {
  const protocol = normalizeProtocol(config.protocol ?? 'openai-completions')
  const baseURL = String(config.baseURL ?? '').trim()
  const apiKey = String(config.apiKey ?? '')
  const model = String(config.model ?? '').trim()
  const extraHeaders = config.headers !== null && typeof config.headers === 'object' ? config.headers : {}
  const anthropicCache = config.anthropicCache !== false
  if (baseURL.length === 0) throw new Error('缺少 base URL')
  if (model.length === 0) throw new Error('缺少 model')

  async function send(url, headers, body, signal) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream, application/json', ...headers, ...extraHeaders },
      body: JSON.stringify(body),
      signal,
    })
    if (!response.ok) {
      let detail = ''
      try {
        detail = await response.text()
      } catch {
        detail = ''
      }
      throw new ProbeError(`HTTP_${response.status}`, `${response.status} ${response.statusText}${detail ? `: ${detail.slice(0, 500)}` : ''}`)
    }
    return response
  }

  /**
   * Read a response body chunk by chunk so the first output arrival time is
   * observable, and return the decoded text.
   * @param response - fetch response.
   * @param now - clock.
   * @returns `{ raw, firstChunkAt }`.
   */
  async function readBody(response, now) {
    const stream = response.body
    if (stream === null || typeof stream?.getReader !== 'function') {
      return { raw: await response.text(), firstChunkAt: null }
    }
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let raw = ''
    let firstChunkAt = null
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined && value.length > 0) {
        if (firstChunkAt === null) firstChunkAt = now()
        raw += decoder.decode(value, { stream: true })
      }
    }
    raw += decoder.decode()
    return { raw, firstChunkAt }
  }

  return async function call(input) {
    const prompt = String(input.prompt ?? '')
    const maxTokens = Number.isSafeInteger(input.maxTokens) && input.maxTokens > 0 ? input.maxTokens : 32
    const startedAt = (input.now ?? Date.now)()
    const controller = new AbortController()
    let timedOut = false
    const outer = input.signal
    const onOuterAbort = () => controller.abort()
    if (outer?.aborted) controller.abort()
    else outer?.addEventListener('abort', onOuterAbort, { once: true })
    const timeoutMs = input.timeoutMs ?? 120_000
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    try {
      if (outer?.aborted) throw new ProbeError('ABORTED', '探测已取消')
      let url
      let headers
      let body
      let parse
      const reasoning = typeof input.reasoningEffort === 'string' ? input.reasoningEffort : ''

      if (protocol === 'openai-completions') {
        url = joinEndpoint(baseURL, '/chat/completions')
        headers = apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}
        body = {
          model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: maxTokens,
          stream: true,
          stream_options: { include_usage: true },
        }
        if (reasoning.length > 0) body.reasoning_effort = reasoning === 'off' ? 'none' : reasoning
        parse = parseOpenAiChatResponse
      } else if (protocol === 'openai-responses') {
        url = joinEndpoint(baseURL, '/responses')
        headers = apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}
        body = {
          model,
          input: prompt,
          max_output_tokens: maxTokens,
          stream: true,
          store: false,
        }
        if (reasoning.length > 0 && reasoning !== 'off' && reasoning !== 'none') body.reasoning = { effort: reasoning }
        parse = parseResponsesResponse
      } else {
        url = anthropicEndpoint(baseURL)
        headers = {
          'anthropic-version': '2023-06-01',
          ...(apiKey.length > 0 ? { 'x-api-key': apiKey } : {}),
        }
        const textBlock = { type: 'text', text: prompt }
        if (anthropicCache) textBlock.cache_control = { type: 'ephemeral' }
        body = {
          model,
          max_tokens: maxTokens,
          stream: true,
          messages: [{ role: 'user', content: [textBlock] }],
        }
        parse = parseAnthropicResponse
      }

      let response
      try {
        response = await send(url, headers, body, controller.signal)
      } catch (error) {
        // One compatibility retry for relays that reject streaming usage or
        // newer parameter names with HTTP 400.
        const message = error instanceof Error ? error.message : String(error)
        if (protocol === 'openai-completions' && error?.code === 'HTTP_400') {
          let changed = false
          if (/stream_options/u.test(message) && body.stream_options !== undefined) {
            delete body.stream_options
            changed = true
          }
          if (/reasoning_effort/u.test(message) && body.reasoning_effort !== undefined) {
            delete body.reasoning_effort
            changed = true
          }
          if (/max_completion_tokens/u.test(message)) {
            body.max_completion_tokens = body.max_tokens
            delete body.max_tokens
            changed = true
          } else if (/max_tokens/u.test(message) && body.max_completion_tokens === undefined) {
            body.max_completion_tokens = body.max_tokens
            delete body.max_tokens
            changed = true
          }
          if (changed) response = await send(url, headers, body, controller.signal)
          else throw error
        } else if (protocol === 'openai-responses' && error?.code === 'HTTP_400' && body.reasoning !== undefined && /reasoning/u.test(message)) {
          delete body.reasoning
          response = await send(url, headers, body, controller.signal)
        } else {
          throw error
        }
      }

      const clock = input.now ?? Date.now
      const { raw, firstChunkAt } = await readBody(response, clock)
      const finishedAt = clock()
      if (outer?.aborted) throw new ProbeError('ABORTED', '探测已取消')
      if (timedOut) throw new ProbeError('TIMEOUT', `单次请求超时（${Math.round(timeoutMs / 1000)}s）`)
      const parsed = parse(raw)
      const usage = parsed.usage
      const base = usage ?? { hasUsage: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, promptTotal: 0 }
      const meta = parsed.meta ?? { responseModel: null, responseId: null, systemFingerprint: null, usageStyle: null }
      return {
        ok: true,
        ...base,
        cacheOverPrompt: base.cacheOverPrompt === true,
        text: parsed.text,
        reasoning: parsed.reasoning,
        textStats: textStats(parsed.text),
        reasoningStats: textStats(parsed.reasoning),
        startedAt,
        firstTokenAt: firstChunkAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        finishKind: parsed.finishKind,
        protocol,
        responseModel: meta.responseModel,
        responseId: meta.responseId,
        systemFingerprint: meta.systemFingerprint,
        usageStyle: meta.usageStyle,
      }
    } catch (error) {
      return { ...failureRecord(error, startedAt, (input.now ?? Date.now)(), timedOut, outer, timeoutMs), protocol }
    } finally {
      clearTimeout(timer)
      outer?.removeEventListener?.('abort', onOuterAbort)
    }
  }
}
