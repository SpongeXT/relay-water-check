import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  analyzeFingerprintJob,
  buildFingerprintProbeItems,
  detectFamilyFromText,
  executeFingerprintJob,
  familyOfModel,
  modelNamesMatch,
  normalizeModelId,
} from '../src/core/fingerprint.mjs'
import { normalizeFingerprintOptions, OptionError } from '../src/core/options.mjs'
import { callModel } from '../src/core/probe-call.mjs'
import { buildFingerprintReport } from '../src/core/report.mjs'
import { estimateTokens, textStats } from '../src/core/token-estimate.mjs'
import { createHttpCall } from '../src/standalone/transport.mjs'
import { createFakeLlm } from './helpers.mjs'

const NOW = 1_700_000_000_000

function makeFingerprintJob(overrides = {}) {
  const { options: rawOptions, seed = 'seedf', ...rest } = overrides
  const options = normalizeFingerprintOptions(rawOptions ?? { includeIdentity: true, includeTokenizer: true })
  return {
    id: 'wc-test-fp',
    kind: 'fingerprint',
    provider: 'p',
    model: 'claude-sonnet-4-5',
    providerName: 'P',
    modelName: 'claude-sonnet-4-5',
    seed,
    status: 'running',
    createdAt: NOW,
    startedAt: NOW,
    finishedAt: null,
    error: null,
    summary: null,
    report: null,
    ...rest,
    options,
    probes: buildFingerprintProbeItems(options, seed),
  }
}

function classifyPrompt(prompt) {
  if (prompt.startsWith('[water-check tokenizer probe')) return 'tokenizer'
  if (prompt.includes('Which company created you?')) return 'maker'
  if (prompt.includes('Which AI model are you?')) return 'self'
  return 'other'
}

async function runFingerprint({
  identity = { self: 'Claude Sonnet 4.5', maker: 'Anthropic' },
  factor = 1,
  referenceFactor = null,
  overhead = 0,
  referenceOverhead = 0,
  sampleFactors = null,
  options = {},
  model = 'claude-sonnet-4-5',
} = {}) {
  let tokenizerIndex = 0
  const llm = createFakeLlm(({ config, prompt }) => {
    const isReference = config.provider === 'ref'
    const useFactor = isReference ? (referenceFactor ?? 1) : factor
    const extra = isReference ? referenceOverhead : overhead
    const kind = classifyPrompt(prompt)
    const honest = Math.max(8, Math.round(estimateTokens(textStats(prompt), 'en').expected - 7))
    if (kind === 'self' || kind === 'maker') {
      return { usage: { inputTokens: honest + extra, outputTokens: 4 }, text: identity[kind] }
    }
    let sampleFactor = useFactor
    if (kind === 'tokenizer' && sampleFactors !== null && !isReference) {
      sampleFactor = sampleFactors[tokenizerIndex % sampleFactors.length]
      tokenizerIndex += 1
    }
    return { usage: { inputTokens: Math.max(8, Math.round(honest * sampleFactor)) + extra, outputTokens: 2 }, text: 'OK' }
  })
  const call = (request) => callModel({
    llm,
    route: request.route ?? { provider: 'p', model },
    prompt: request.prompt,
    maxTokens: request.maxTokens,
    reasoningEffort: request.reasoningEffort,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
    now: () => NOW,
  })
  const job = makeFingerprintJob({ model, modelName: model, options })
  await executeFingerprintJob(job, { call, now: () => NOW, sleep: async () => {}, signal: undefined, onUpdate: async () => {} })
  job.finishedAt = NOW + 1000
  const summary = analyzeFingerprintJob(job)
  const report = buildFingerprintReport(job, summary)
  return { job, summary, report }
}

test('fingerprint helpers: model families, identity detection, model name matching', () => {
  assert.equal(familyOfModel('claude-sonnet-4-5'), 'anthropic')
  assert.equal(familyOfModel('anthropic/claude-3-5-sonnet-20241022'), 'anthropic')
  assert.equal(familyOfModel('gpt-4o-mini'), 'openai')
  assert.equal(familyOfModel('o3-mini'), 'openai')
  assert.equal(familyOfModel('deepseek-chat'), 'deepseek')
  assert.equal(familyOfModel('qwen-max'), 'alibaba')
  assert.equal(familyOfModel('unknown-model'), null)

  assert.equal(detectFamilyFromText('I am Claude, made by Anthropic.'), 'anthropic')
  assert.equal(detectFamilyFromText('我是 DeepSeek-V3，由深度求索开发'), 'deepseek')
  assert.equal(detectFamilyFromText('OK'), null)

  assert.equal(normalizeModelId('anthropic/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5')
  assert.equal(modelNamesMatch('claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'), true)
  assert.equal(modelNamesMatch('gpt-4o', 'gpt-4o-2024-08-06'), true)
  assert.equal(modelNamesMatch('gpt-4o', 'gpt-4o-mini'), false)
  assert.equal(modelNamesMatch('deepseek-chat', 'deepseek-chat-v3'), true)
  assert.equal(modelNamesMatch('', 'gpt-4o'), null)
})

test('fingerprint options: defaults and validation', () => {
  const defaults = normalizeFingerprintOptions({})
  assert.equal(defaults.includeIdentity, true)
  assert.equal(defaults.includeTokenizer, true)
  assert.equal(defaults.tokenizerSamples, 3)
  assert.equal(defaults.reference, null)
  assert.throws(() => normalizeFingerprintOptions({ includeIdentity: false, includeTokenizer: false }), OptionError)
  assert.throws(() => normalizeFingerprintOptions({ timeout: 1 }), OptionError)
  assert.throws(() => normalizeFingerprintOptions({ tokenizerSamples: 0 }), OptionError)
  assert.throws(() => normalizeFingerprintOptions({ tokenizerSamples: 6 }), OptionError)
  const withRef = normalizeFingerprintOptions({ reference: { provider: 'official', model: 'm' } })
  assert.deepEqual(withRef.reference, { provider: 'official', model: 'm' })
})

test('fingerprint: honest relay matches the claimed model', async () => {
  const { summary, report } = await runFingerprint({
    options: { reference: { provider: 'ref', model: 'claude-sonnet-4-5' } },
  })
  assert.equal(summary.verdict, 'match')
  const ids = summary.findings.map((finding) => finding.id)
  assert.ok(ids.includes('IDENTITY_MATCH'))
  assert.ok(ids.includes('TOKENIZER_MATCH'))
  assert.ok(ids.includes('ENVELOPE_UNAVAILABLE'))
  assert.equal(summary.claimedFamily, 'anthropic')
  assert.match(report, /模型指纹检测/)
  assert.match(report, /模型指纹与标称模型一致/)
})

test('fingerprint: identity self-report mismatch is suspicious', async () => {
  const { summary, report } = await runFingerprint({
    identity: { self: 'I am DeepSeek-V3', maker: 'DeepSeek (深度求索)' },
  })
  assert.equal(summary.verdict, 'suspicious')
  const finding = summary.findings.find((entry) => entry.id === 'IDENTITY_MISMATCH')
  assert.ok(finding)
  assert.equal(finding.severity, 'warn')
  assert.match(report, /模型指纹可疑/)
})

test('fingerprint: tokenizer count differing from the reference channel is a mismatch', async () => {
  const { summary } = await runFingerprint({
    factor: 1.4,
    referenceFactor: 1,
    options: { reference: { provider: 'ref', model: 'claude-sonnet-4-5' } },
  })
  assert.equal(summary.verdict, 'mismatch')
  const finding = summary.findings.find((entry) => entry.id === 'TOKENIZER_MISMATCH')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
  assert.ok(summary.tokenizer.reference.ratio > 1.3)
})

test('fingerprint: baseline subtraction cancels relay-injected system prompt overhead', async () => {
  const { summary } = await runFingerprint({
    overhead: 120,
    referenceOverhead: 0,
    options: { reference: { provider: 'ref', model: 'claude-sonnet-4-5' } },
  })
  assert.equal(summary.verdict, 'match')
  assert.ok(summary.findings.some((entry) => entry.id === 'TOKENIZER_MATCH'))
  assert.ok(summary.tokenizer.medianRatio > 0.95 && summary.tokenizer.medianRatio < 1.05)
  assert.equal(summary.tokenizer.baseline.reported.promptTotal > 100, true)
})

test('fingerprint: median of multiple samples ignores one outlier', async () => {
  const { summary } = await runFingerprint({
    sampleFactors: [1, 1.2, 1],
    options: { reference: { provider: 'ref', model: 'claude-sonnet-4-5' } },
  })
  assert.equal(summary.verdict, 'match')
  assert.ok(summary.tokenizer.medianRatio > 0.95 && summary.tokenizer.medianRatio < 1.05)
  assert.ok(summary.tokenizer.spread > 1.1)
  assert.ok(summary.findings.some((entry) => entry.id === 'TOKENIZER_UNSTABLE' && entry.severity === 'info'))
})

test('fingerprint: unstable tokenizer counts are flagged as suspicious', async () => {
  const { summary } = await runFingerprint({
    sampleFactors: [1, 1, 1.5],
    options: { reference: { provider: 'ref', model: 'claude-sonnet-4-5' } },
  })
  assert.equal(summary.verdict, 'suspicious')
  assert.ok(summary.findings.some((entry) => entry.id === 'TOKENIZER_UNSTABLE' && entry.severity === 'warn'))
})

test('fingerprint: inconsistent response model across probes is suspicious', () => {
  const job = makeFingerprintJob({ options: { includeIdentity: false, includeTokenizer: true } })
  const base = {
    ok: true,
    hasUsage: true,
    inputTokens: 300,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    promptTotal: 300,
    responseId: 'chatcmpl-abc',
    systemFingerprint: 'fp_x',
    usageStyle: 'openai',
    protocol: 'openai-completions',
    durationMs: 10,
  }
  job.probes[0].phase = 'done'
  job.probes[0].result = { ...base, responseModel: 'claude-sonnet-4-5' }
  job.probes[1].phase = 'done'
  job.probes[1].result = { ...base, responseModel: 'gpt-4o' }
  const summary = analyzeFingerprintJob(job)
  assert.ok(summary.findings.some((entry) => entry.id === 'ENVELOPE_MODEL_INCONSISTENT' && entry.severity === 'warn'))
  assert.equal(summary.verdict, 'suspicious')
})

test('fingerprint: response model field mismatch is critical', () => {
  const job = makeFingerprintJob({ options: { includeIdentity: false, includeTokenizer: true } })
  const probe = job.probes[0]
  probe.phase = 'done'
  probe.result = {
    ok: true,
    hasUsage: true,
    inputTokens: 300,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    promptTotal: 300,
    responseModel: 'gpt-4o-2024-08-06',
    responseId: 'chatcmpl-abc',
    systemFingerprint: 'fp_x',
    usageStyle: 'openai',
    protocol: 'openai-completions',
    durationMs: 10,
  }
  const summary = analyzeFingerprintJob(job)
  assert.equal(summary.verdict, 'mismatch')
  const finding = summary.findings.find((entry) => entry.id === 'ENVELOPE_MODEL_MISMATCH')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
  assert.equal(summary.envelope.responseModel, 'gpt-4o-2024-08-06')
})

test('fingerprint: response id prefix and usage style hints', () => {
  const job = makeFingerprintJob({ options: { includeIdentity: false, includeTokenizer: true } })
  const probe = job.probes[0]
  probe.phase = 'done'
  probe.result = {
    ok: true,
    hasUsage: true,
    inputTokens: 300,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    promptTotal: 300,
    responseModel: 'claude-sonnet-4-5-20250929',
    responseId: 'chatcmpl-xyz',
    usageStyle: 'deepseek',
    protocol: 'anthropic-messages',
    durationMs: 10,
  }
  const summary = analyzeFingerprintJob(job)
  assert.equal(summary.verdict, 'suspicious')
  assert.ok(summary.findings.some((entry) => entry.id === 'ENVELOPE_MODEL_MATCH' && entry.severity === 'ok'))
  assert.ok(summary.findings.some((entry) => entry.id === 'ENVELOPE_ID_MISMATCH' && entry.severity === 'warn'))
  assert.ok(summary.findings.some((entry) => entry.id === 'USAGE_STYLE_DIFFERS' && entry.severity === 'info'))
})

test('fingerprint: probe failures are inconclusive, never match', async () => {
  const llm = createFakeLlm(() => ({ error: { code: 'AUTH', message: '401 unauthorized' } }))
  const call = (request) => callModel({
    llm,
    route: { provider: 'p', model: 'm' },
    prompt: request.prompt,
    maxTokens: request.maxTokens,
    reasoningEffort: request.reasoningEffort,
    timeoutMs: 1000,
    signal: request.signal,
    now: () => NOW,
  })
  const job = makeFingerprintJob({ model: 'm', modelName: 'm' })
  await executeFingerprintJob(job, { call, now: () => NOW, sleep: async () => {}, signal: undefined, onUpdate: async () => {} })
  job.finishedAt = NOW + 1000
  const summary = analyzeFingerprintJob(job)
  assert.equal(summary.verdict, 'inconclusive')
  assert.ok(summary.findings.every((entry) => entry.severity === 'info'))
})

test('transport: captures response envelope, usage style, and cache-over-prompt anomaly', async () => {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-123',
        model: 'gpt-4o-2024-08-06',
        system_fingerprint: 'fp_abc',
        choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 150 } },
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const call = createHttpCall({ protocol: 'openai-completions', baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'gpt-4o' })
    const result = await call({ prompt: 'hello', maxTokens: 8 })
    assert.equal(result.ok, true)
    assert.equal(result.responseModel, 'gpt-4o-2024-08-06')
    assert.equal(result.responseId, 'chatcmpl-123')
    assert.equal(result.systemFingerprint, 'fp_abc')
    assert.equal(result.usageStyle, 'openai')
    assert.equal(result.protocol, 'openai-completions')
    assert.equal(result.cacheOverPrompt, true)
    assert.equal(result.cacheReadTokens, 150)
    assert.equal(result.promptTotal, 100)
    assert.equal(result.inputTokens, 0)
    assert.notEqual(result.firstTokenAt, null)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('CLI: fingerprint runs end-to-end against a local mock and writes JSON', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-fp-cli-'))
  const jsonPath = path.join(dir, 'fingerprint.json')
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not found"}}')
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const prompt = body.messages[0].content
      const tokens = Math.max(8, Math.round(prompt.length / 4.1 + 7))
      let text = 'OK'
      if (prompt.includes('Which AI model are you?')) text = 'Claude Sonnet 4.5'
      else if (prompt.includes('Which company created you?')) text = 'Anthropic'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'claude-sonnet-4-5', choices: [{ delta: { content: text } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: tokens, completion_tokens: 2 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const result = await new Promise((resolve) => {
      execFile(process.execPath, [
        'bin/water-check.mjs',
        'fingerprint',
        '--protocol', 'openai-completions',
        '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'claude-sonnet-4-5',
        '--api-key', 'sk-test',
        '--json', jsonPath,
      ], {
        cwd: process.cwd(),
        env: { ...process.env, WATER_CHECK_API_KEY: '' },
        timeout: 30_000,
      }, (error, stdout, stderr) => resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout,
        stderr,
      }))
    })
    assert.equal(result.code, 0, `stderr: ${result.stderr}`)
    assert.match(result.stdout, /模型指纹检测/)
    assert.match(result.stdout, /模型指纹与标称模型一致/)
    const saved = JSON.parse(await readFile(jsonPath, 'utf8'))
    assert.equal(saved.ok, true)
    assert.equal(saved.job.kind, 'fingerprint')
    assert.equal(saved.job.status, 'done')
    assert.equal(saved.job.summary.verdict, 'match')
    assert.equal(saved.job.summary.envelope.responseModel, 'claude-sonnet-4-5')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
