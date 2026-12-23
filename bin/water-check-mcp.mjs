#!/usr/bin/env node
/**
 * Stdio MCP server for dsh-water-check.
 *
 * Exposes the same TTL and billing-audit engine as `water-check.mjs` to MCP
 * clients such as Codex and Antigravity. API keys are read from environment
 * variables and never echoed in tool output or logs.
 */

import { readFileSync } from 'node:fs'
import readline from 'node:readline'
import { analyzeAuditJob, buildAuditProbeItems, executeAuditJob } from '../src/core/audit.mjs'
import { analyzeFingerprintJob, buildFingerprintProbeItems, executeFingerprintJob } from '../src/core/fingerprint.mjs'
import { estimateRemainingSeconds, formatDuration } from '../src/core/format.mjs'
import { defaultSleep } from '../src/core/jobs.mjs'
import { normalizeAuditOptions, normalizeFingerprintOptions, normalizeTtlOptions } from '../src/core/options.mjs'
import { randomToken } from '../src/core/payload.mjs'
import { buildAuditReport, buildFingerprintReport, buildTtlReport } from '../src/core/report.mjs'
import { buildTtlPlanItems, executeTtlJob, inferTtlSummary } from '../src/core/ttl.mjs'
import { createHttpCall, normalizeProtocol } from '../src/standalone/transport.mjs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const PROTOCOL_ENUM = ['openai-completions', 'openai-responses', 'anthropic-messages']
const INPUT_TYPE_ENUM = ['en', 'zh', 'code', 'json']

const INSTRUCTIONS = `water-check measures relay prompt-cache lifetime (TTL), audits token billing for inflated multipliers, and fingerprints whether the relay serves the claimed model.
Use water_check_ttl to probe cache lifetime at chosen second offsets (default 60,300,900; this waits in real time).
Use water_check_audit to compare reported input/output/cache token counts against physical bounds, optional reference channel, and claimed multiplier.
Use water_check_fingerprint to compare the response model/id envelope, model identity self-report, and tokenizer counts (against an optional reference channel) with the claimed model.
All tools send real billable requests. Configure WATER_CHECK_API_KEY and WATER_CHECK_BASE_URL (and optionally WATER_CHECK_MODEL, WATER_CHECK_PROTOCOL) in the MCP server env, or pass baseUrl/model/apiKeyEnv per call. For keyless endpoints such as local Ollama, pass noAuth: true. The plugin cannot read Capy's own model endpoint or API key; when the person asks about the model this thread is using, pass the thread's model id (the system context line "It runs on <provider/model>") as model automatically.`

const TOOLS = [
  {
    name: 'water_check_ttl',
    description: 'Measure relay prompt-cache lifetime (TTL) with independent random prefixes at each time point. Points run in parallel, so the total wait is the largest point. Sends real billable requests and waits in real time; returns a text report.',
    inputSchema: {
      type: 'object',
      properties: {
        protocol: { type: 'string', enum: PROTOCOL_ENUM, description: 'Endpoint protocol. Defaults to WATER_CHECK_PROTOCOL or openai-completions.' },
        baseUrl: { type: 'string', description: 'API base URL, e.g. https://relay.example.com/v1. Defaults to WATER_CHECK_BASE_URL.' },
        model: { type: 'string', description: 'Model id. Defaults to WATER_CHECK_MODEL; when checking the current thread\'s model, pass the thread\'s model id from the system context.' },
        apiKeyEnv: { type: 'string', description: 'Environment variable holding the API key. Defaults to WATER_CHECK_API_KEY.' },
        noAuth: { type: 'boolean', description: 'Send requests without an Authorization header for keyless endpoints (e.g. local Ollama). Default false.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort id (e.g. off, low, high).' },
        timeout: { type: 'number', minimum: 10, maximum: 300, description: 'Per-request timeout in seconds. Default 120.' },
        points: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'string' }], description: 'Probe times in seconds, e.g. [60,300,900] or "60,300,900".' },
        payloadChars: { type: 'integer', minimum: 2000, maximum: 100000, description: 'Cache prefix length in characters. Default 12000.' },
        baseline: { type: 'boolean', description: 'Run the baseline hit check after warmup. Default true.' },
        baselineDelay: { type: 'integer', minimum: 1, maximum: 120, description: 'Baseline delay in seconds. Default 5.' },
        renewal: { type: 'boolean', description: 'Enable sliding-renewal verification. Default false.' },
        renewalProbes: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'string' }], description: 'Two renewal probe times in seconds. Default [180,360].' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'water_check_audit',
    description: 'Audit relay token billing: input token inflation, output/max_tokens checks, cache double-charge check, optional reference channel comparison, and effective multiplier. Sends real billable requests; returns a text report.',
    inputSchema: {
      type: 'object',
      properties: {
        protocol: { type: 'string', enum: PROTOCOL_ENUM, description: 'Endpoint protocol. Defaults to WATER_CHECK_PROTOCOL or openai-completions.' },
        baseUrl: { type: 'string', description: 'API base URL, e.g. https://relay.example.com/v1. Defaults to WATER_CHECK_BASE_URL.' },
        model: { type: 'string', description: 'Model id. Defaults to WATER_CHECK_MODEL; when checking the current thread\'s model, pass the thread\'s model id from the system context.' },
        apiKeyEnv: { type: 'string', description: 'Environment variable holding the API key. Defaults to WATER_CHECK_API_KEY.' },
        noAuth: { type: 'boolean', description: 'Send requests without an Authorization header for keyless endpoints (e.g. local Ollama). Default false.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort id (e.g. off, low, high).' },
        timeout: { type: 'number', minimum: 10, maximum: 300, description: 'Per-request timeout in seconds. Default 120.' },
        inputTypes: { type: 'array', items: { type: 'string', enum: INPUT_TYPE_ENUM }, description: 'Input content types. Default [en,zh,code,json].' },
        sizes: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'string' }], description: 'Input sizes in characters. Default [400,2000,8000].' },
        includeOutput: { type: 'boolean', description: 'Run output/max_tokens probes. Default true.' },
        includeCache: { type: 'boolean', description: 'Run cache billing check. Default true.' },
        maxTokens: { type: 'integer', minimum: 1, maximum: 64, description: 'Output cap for input probes. Default 16.' },
        outputMaxTokens: { type: 'integer', minimum: 16, maximum: 2048, description: 'Output cap for the number-list probe. Default 256.' },
        claimedMultiplier: { type: 'number', minimum: 0.01, maximum: 1000, description: 'Site claimed multiplier used for effective multiplier. Default 1.' },
        referenceBaseUrl: { type: 'string', description: 'Optional reference channel base URL (official/trusted same model).' },
        referenceModel: { type: 'string', description: 'Optional reference channel model id.' },
        referenceProtocol: { type: 'string', enum: PROTOCOL_ENUM, description: 'Reference channel protocol. Defaults to target protocol.' },
        referenceApiKeyEnv: { type: 'string', description: 'Environment variable holding the reference API key. Defaults to WATER_CHECK_REFERENCE_API_KEY.' },
        anthropicCache: { type: 'boolean', description: 'Attach cache_control for anthropic-messages. Default true.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'water_check_fingerprint',
    description: 'Check whether the relay actually serves the claimed model: response model/id envelope across probes, identity self-report, and tokenizer calibration against an optional reference channel (multiple samples, baseline subtraction, median ratio). Sends real billable requests; returns a text report.',
    inputSchema: {
      type: 'object',
      properties: {
        protocol: { type: 'string', enum: PROTOCOL_ENUM, description: 'Endpoint protocol. Defaults to WATER_CHECK_PROTOCOL or openai-completions.' },
        baseUrl: { type: 'string', description: 'API base URL, e.g. https://relay.example.com/v1. Defaults to WATER_CHECK_BASE_URL.' },
        model: { type: 'string', description: 'Model id. Defaults to WATER_CHECK_MODEL; when checking the current thread\'s model, pass the thread\'s model id from the system context.' },
        apiKeyEnv: { type: 'string', description: 'Environment variable holding the API key. Defaults to WATER_CHECK_API_KEY.' },
        noAuth: { type: 'boolean', description: 'Send requests without an Authorization header for keyless endpoints (e.g. local Ollama). Default false.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort id (e.g. off, low, high).' },
        timeout: { type: 'number', minimum: 10, maximum: 300, description: 'Per-request timeout in seconds. Default 120.' },
        includeIdentity: { type: 'boolean', description: 'Run identity self-report probes. Default true.' },
        includeTokenizer: { type: 'boolean', description: 'Run the tokenizer calibration probe. Default true.' },
        tokenizerSamples: { type: 'integer', minimum: 1, maximum: 5, description: 'Number of tokenizer calibration samples; the median ratio is used. Default 3.' },
        referenceBaseUrl: { type: 'string', description: 'Optional reference channel base URL (official/trusted same model).' },
        referenceModel: { type: 'string', description: 'Optional reference channel model id.' },
        referenceProtocol: { type: 'string', enum: PROTOCOL_ENUM, description: 'Reference channel protocol. Defaults to target protocol.' },
        referenceApiKeyEnv: { type: 'string', description: 'Environment variable holding the reference API key. Defaults to WATER_CHECK_REFERENCE_API_KEY.' },
        anthropicCache: { type: 'boolean', description: 'Attach cache_control for anthropic-messages. Default true.' },
      },
      additionalProperties: false,
    },
  },
]

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch {
    // stdout closed; the client went away.
  }
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function resolveKey(envName, fallbackName) {
  const name = typeof envName === 'string' && envName.length > 0 ? envName : fallbackName
  return { name, value: process.env[name] ?? '' }
}

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return 'target'
  }
}

function progressCounts(job) {
  const etaSeconds = estimateRemainingSeconds(job, Date.now())
  if (job.kind === 'ttl') {
    const items = Array.isArray(job.items) ? job.items : []
    const done = items.filter((item) => item.phase === 'done' || item.phase === 'error').length
    return { done, total: items.length, label: 'TTL', etaSeconds }
  }
  const probes = Array.isArray(job.probes) ? job.probes : []
  const done = probes.filter((probe) => probe.phase === 'done' || probe.phase === 'error').length
  return { done, total: probes.length, label: job.kind === 'fingerprint' ? '指纹' : '审计', etaSeconds }
}

function createProgressReporter(progressToken) {
  if (progressToken === undefined || progressToken === null) return null
  let lastSent = 0
  let lastDone = -1
  return (job) => {
    const counts = progressCounts(job)
    const now = Date.now()
    if (counts.done === lastDone && now - lastSent < 1000) return
    if (now - lastSent < 400 && counts.done === lastDone) return
    lastSent = now
    lastDone = counts.done
    send({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken,
        progress: counts.done,
        total: counts.total,
        message: `${counts.label} ${counts.done}/${counts.total}${counts.etaSeconds === null ? '' : ` · 预计剩余 ${formatDuration(counts.etaSeconds)}`}`,
      },
    })
  }
}

async function runJob(kind, args, { signal, onProgress }) {
  const protocol = normalizeProtocol(args.protocol ?? process.env.WATER_CHECK_PROTOCOL ?? 'openai-completions')
  const baseURL = String(args.baseUrl ?? process.env.WATER_CHECK_BASE_URL ?? '').trim()
  const model = String(args.model ?? process.env.WATER_CHECK_MODEL ?? '').trim()
  if (baseURL.length === 0) throw new Error('缺少 baseUrl（或设置 WATER_CHECK_BASE_URL）')
  if (model.length === 0) throw new Error('缺少 model（传入当前线程的模型 id 或设置 WATER_CHECK_MODEL）')
  const noAuth = args.noAuth === true
  const key = resolveKey(args.apiKeyEnv, 'WATER_CHECK_API_KEY')
  if (!noAuth && key.value.length === 0) throw new Error(`缺少 API Key：设置环境变量 ${key.name} 或通过 apiKeyEnv 指定（无鉴权端点可传 noAuth: true）`)
  const timeout = args.timeout === undefined ? 120 : Number(args.timeout)
  const reasoningEffort = typeof args.reasoningEffort === 'string' && args.reasoningEffort.length > 0 ? args.reasoningEffort : undefined

  let options
  let reference = null
  if (kind === 'ttl') {
    options = normalizeTtlOptions({
      points: args.points,
      payloadChars: args.payloadChars,
      baseline: args.baseline,
      baselineDelay: args.baselineDelay,
      renewal: args.renewal,
      renewalProbes: args.renewalProbes,
      timeout,
    })
  } else {
    const refBase = String(args.referenceBaseUrl ?? process.env.WATER_CHECK_REFERENCE_BASE_URL ?? '').trim()
    const refModel = String(args.referenceModel ?? process.env.WATER_CHECK_REFERENCE_MODEL ?? '').trim()
    if ((refBase.length > 0) !== (refModel.length > 0)) {
      throw new Error('参考渠道需要同时提供 referenceBaseUrl 与 referenceModel')
    }
    if (refBase.length > 0) {
      const refProtocol = normalizeProtocol(args.referenceProtocol ?? process.env.WATER_CHECK_REFERENCE_PROTOCOL ?? protocol)
      const refKey = resolveKey(args.referenceApiKeyEnv, 'WATER_CHECK_REFERENCE_API_KEY')
      if (refKey.value.length === 0) throw new Error(`参考渠道缺少 API Key：设置环境变量 ${refKey.name} 或通过 referenceApiKeyEnv 指定`)
      reference = { provider: 'reference', model: refModel, protocol: refProtocol, baseURL: refBase, apiKey: refKey.value }
    }
    if (kind === 'audit') {
      options = normalizeAuditOptions({
        inputTypes: args.inputTypes,
        sizes: args.sizes,
        includeOutput: args.includeOutput,
        includeCache: args.includeCache,
        maxTokens: args.maxTokens,
        outputMaxTokens: args.outputMaxTokens,
        timeout,
        claimedMultiplier: args.claimedMultiplier,
        reference: reference === null ? null : { provider: reference.provider, model: reference.model },
      })
    } else {
      options = normalizeFingerprintOptions({
        includeIdentity: args.includeIdentity,
        includeTokenizer: args.includeTokenizer,
        tokenizerSamples: args.tokenizerSamples,
        timeout,
        reference: reference === null ? null : { provider: reference.provider, model: reference.model },
      })
    }
  }

  const anthropicCache = args.anthropicCache !== false
  const targetCall = createHttpCall({ protocol, baseURL, apiKey: noAuth ? '' : key.value, model, anthropicCache })
  const referenceCall = reference === null
    ? null
    : createHttpCall({ protocol: reference.protocol, baseURL: reference.baseURL, apiKey: reference.apiKey, model: reference.model, anthropicCache })
  const call = async (request) => {
    if (request.route?.provider === 'reference' && referenceCall !== null) {
      return referenceCall({ ...request, route: undefined })
    }
    return targetCall(request)
  }

  const seed = randomToken(6)
  const now = Date.now()
  const job = {
    id: `mcp-${now.toString(36)}-${seed}`,
    kind,
    provider: hostOf(baseURL),
    model,
    providerName: baseURL,
    modelName: model,
    reasoning: reasoningEffort,
    options,
    seed,
    status: 'running',
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    error: null,
    summary: null,
    report: null,
    ...(kind === 'ttl'
      ? { items: buildTtlPlanItems(options) }
      : kind === 'audit'
        ? { probes: buildAuditProbeItems(options, seed) }
        : { probes: buildFingerprintProbeItems(options, seed) }),
  }

  const deps = {
    call,
    now: Date.now,
    sleep: defaultSleep,
    signal,
    onUpdate: async () => {
      onProgress?.(job)
    },
  }
  onProgress?.(job)
  if (kind === 'ttl') await executeTtlJob(job, deps)
  else if (kind === 'audit') await executeAuditJob(job, deps)
  else await executeFingerprintJob(job, deps)
  job.finishedAt = Date.now()
  if (signal?.aborted) {
    job.status = 'cancelled'
    job.error = { code: 'CANCELLED', message: '任务已取消' }
    return job
  }
  job.status = 'done'
  if (kind === 'ttl') {
    job.summary = inferTtlSummary(job)
    job.report = buildTtlReport(job, job.summary)
  } else if (kind === 'audit') {
    job.summary = analyzeAuditJob(job)
    job.report = buildAuditReport(job, job.summary)
  } else {
    job.summary = analyzeFingerprintJob(job)
    job.report = buildFingerprintReport(job, job.summary)
  }
  return job
}

async function handleToolCall(id, params, activeControllers) {
  const name = params?.name
  const args = params?.arguments !== null && typeof params?.arguments === 'object' ? params.arguments : {}
  const kind = name === 'water_check_ttl' ? 'ttl' : name === 'water_check_audit' ? 'audit' : name === 'water_check_fingerprint' ? 'fingerprint' : null
  if (kind === null) {
    sendError(id, -32602, `Unknown tool: ${String(name)}`)
    return
  }
  const controller = new AbortController()
  activeControllers.set(id, controller)
  const progressToken = params?._meta?.progressToken
  const onProgress = createProgressReporter(progressToken)
  try {
    const job = await runJob(kind, args, { signal: controller.signal, onProgress })
    if (job.status === 'cancelled') {
      sendResult(id, { content: [{ type: 'text', text: '任务已取消' }], isError: true })
      return
    }
    sendResult(id, { content: [{ type: 'text', text: job.report }] })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    sendResult(id, { content: [{ type: 'text', text: `错误：${message}` }], isError: true })
  } finally {
    activeControllers.delete(id)
  }
}

async function handleMessage(message, activeControllers) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return
  const { id, method, params } = message
  if (typeof method !== 'string') return
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    if (method === 'notifications/cancelled') {
      const requestId = params?.requestId
      const controller = activeControllers.get(requestId)
      if (controller) controller.abort('cancel')
    }
    return
  }
  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0]
    sendResult(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'water-check', version: pkg.version },
      instructions: INSTRUCTIONS,
    })
    return
  }
  if (method === 'ping') {
    sendResult(id, {})
    return
  }
  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    await handleToolCall(id, params, activeControllers)
    return
  }
  if (id !== undefined) sendError(id, -32601, `Method not found: ${method}`)
}

const activeControllers = new Map()
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error
})
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const text = line.trim()
  if (text.length === 0) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    sendError(null, -32700, 'Parse error')
    return
  }
  void handleMessage(message, activeControllers)
})
rl.on('close', () => {
  for (const controller of activeControllers.values()) controller.abort('shutdown')
})
process.on('SIGINT', () => {
  for (const controller of activeControllers.values()) controller.abort('cancel')
  process.exit(130)
})
