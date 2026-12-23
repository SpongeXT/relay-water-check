import test from 'node:test'
import assert from 'node:assert/strict'

import { analyzeAuditJob, executeAuditJob } from '../src/core/audit.mjs'
import { buildAuditReport } from '../src/core/report.mjs'
import { callModel } from '../src/core/probe-call.mjs'
import { estimateOutputFromCounts, estimateTokens, textStats } from '../src/core/token-estimate.mjs'
import { createFakeLlm, makeAuditJob } from './helpers.mjs'

const NOW = 1_700_000_000_000

function classifyPrompt(prompt) {
  if (prompt.startsWith('[water-check cache prefix')) return 'cache'
  if (prompt.includes('integers from 1 to 120')) return 'list'
  if (prompt.includes('reply with exactly "OK"')) return 'short'
  return 'input'
}

function honestPromptTokens(prompt) {
  const est = estimateTokens(textStats(prompt), 'en')
  return Math.max(8, Math.round(est.expected - 7))
}

function listText() {
  return Array.from({ length: 120 }, (_, index) => String(index + 1)).join(', ')
}

async function runAudit({
  factor = 1,
  fixed = null,
  cacheMode = 'ok',
  outputInflate = false,
  referenceFactor = null,
  options = {},
  claimedMultiplier = 1,
  reasoning = 'off',
} = {}) {
  const seenPrompts = new Map()
  const llm = createFakeLlm(({ config, prompt }) => {
    const isReference = config.provider === 'ref'
    const useFactor = isReference ? (referenceFactor ?? 1) : factor
    const kind = classifyPrompt(prompt)
    const honest = honestPromptTokens(prompt)

    if (kind === 'input') {
      if (!isReference && fixed !== null) return { usage: { inputTokens: fixed, outputTokens: 2 }, text: 'OK' }
      const contentTokens = Math.max(8, Math.round((honest) * useFactor))
      return { usage: { inputTokens: contentTokens, outputTokens: 2 }, text: 'OK' }
    }
    if (kind === 'short') {
      return { usage: { inputTokens: honest, outputTokens: outputInflate ? 200 : 1 }, text: 'OK' }
    }
    if (kind === 'list') {
      const text = listText()
      const honestOutput = Math.max(1, Math.round(estimateOutputFromCounts(textStats(text)).expected))
      return { usage: { inputTokens: honest, outputTokens: outputInflate ? honestOutput * 3 : honestOutput }, text }
    }
    if (kind === 'cache') {
      const first = seenPrompts.get(prompt)
      if (first === undefined) {
        seenPrompts.set(prompt, { total: honest })
        return { usage: { inputTokens: honest, outputTokens: 2 }, text: 'OK' }
      }
      if (cacheMode === 'ok') {
        const cacheRead = Math.round(first.total * 0.95)
        return { usage: { inputTokens: first.total - cacheRead, cacheReadTokens: cacheRead, outputTokens: 2 }, text: 'OK' }
      }
      if (cacheMode === 'double') {
        const cacheRead = Math.round(first.total * 0.95)
        return { usage: { inputTokens: first.total, cacheReadTokens: cacheRead, outputTokens: 2 }, text: 'OK' }
      }
      return { usage: { inputTokens: first.total, outputTokens: 2 }, text: 'OK' }
    }
    return { usage: { inputTokens: honest, outputTokens: 1 }, text: 'OK' }
  })
  const call = (request) => callModel({
    llm,
    route: request.route ?? { provider: 'p', model: 'm' },
    prompt: request.prompt,
    maxTokens: request.maxTokens,
    reasoningEffort: request.reasoningEffort,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
    now: () => NOW,
  })
  const job = makeAuditJob({
    reasoning,
    options: {
      inputTypes: ['en', 'zh'],
      sizes: [400, 2000],
      includeOutput: true,
      includeCache: true,
      claimedMultiplier,
      ...options,
    },
  })
  await executeAuditJob(job, { call, now: () => NOW, sleep: async () => {}, signal: undefined, onUpdate: async () => {} })
  job.finishedAt = NOW + 2000
  const summary = analyzeAuditJob(job)
  const report = buildAuditReport(job, summary)
  return { job, summary, report }
}

test('audit: honest relay is clean', async () => {
  const { summary, report } = await runAudit()
  assert.equal(summary.verdict, 'clean')
  const ids = summary.findings.map((finding) => finding.id)
  assert.ok(ids.includes('INPUT_OK'))
  assert.ok(ids.includes('OUTPUT_OK'))
  assert.ok(ids.includes('CACHE_BILLING_OK'))
  assert.equal(summary.cacheCheck.status, 'ok')
  assert.equal(summary.inputInflation.source, 'heuristic')
  assert.ok(summary.inputInflation.value > 0.8 && summary.inputInflation.value < 1.2)
  assert.match(report, /计费水分审计/)
  assert.match(report, /未见异常|未发现注水/)
})

test('audit: moderate input inflation is suspect and drives effective multiplier', async () => {
  const { summary } = await runAudit({ factor: 2.5, claimedMultiplier: 1.5 })
  assert.equal(summary.verdict, 'suspect')
  const finding = summary.findings.find((entry) => entry.id === 'INPUT_INFLATED')
  assert.ok(finding)
  assert.equal(finding.severity, 'warn')
  assert.ok(summary.inputInflation.value > 2.0 && summary.inputInflation.value < 3.0)
  assert.equal(summary.effectiveMultiplier.claimed, 1.5)
  assert.ok(summary.effectiveMultiplier.effective > 3.0)
})

test('audit: extreme input inflation exceeds the byte ceiling and is critical', async () => {
  const { summary } = await runAudit({ factor: 6 })
  assert.equal(summary.verdict, 'inflated')
  const finding = summary.findings.find((entry) => entry.id === 'INPUT_IMPOSSIBLE')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
  const flagged = summary.rows.filter((row) => row.kind === 'input' && row.flags.includes('impossible'))
  assert.ok(flagged.length >= 2)
})

test('audit: fixed usage independent of length is flat counting', async () => {
  const { summary } = await runAudit({ fixed: 24 })
  assert.equal(summary.verdict, 'inflated')
  const finding = summary.findings.find((entry) => entry.id === 'INPUT_FLAT_COUNTING')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
})

test('audit: cache hit double charging is critical', async () => {
  const { summary } = await runAudit({ cacheMode: 'double' })
  assert.equal(summary.verdict, 'inflated')
  assert.equal(summary.cacheCheck.status, 'double-charge')
  const finding = summary.findings.find((entry) => entry.id === 'CACHE_DOUBLE_CHARGE')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
  assert.ok(summary.cacheCheck.inflation > 1.8)
})

test('audit: cache miss is informational, not an accusation', async () => {
  const { summary } = await runAudit({ cacheMode: 'no-hit' })
  assert.equal(summary.cacheCheck.status, 'no-hit')
  assert.equal(summary.verdict, 'clean')
  assert.ok(summary.findings.some((entry) => entry.id === 'CACHE_NO_HIT' && entry.severity === 'info'))
})

test('audit: inflated output is flagged with max_tokens and hidden-reasoning warnings', async () => {
  const { summary } = await runAudit({ outputInflate: true })
  assert.equal(summary.verdict, 'suspect')
  const ids = summary.findings.map((entry) => entry.id)
  assert.ok(ids.includes('OUTPUT_MAX_IGNORED'))
  assert.ok(ids.includes('OUTPUT_IMPOSSIBLE'))
  const outputRow = summary.rows.find((row) => row.kind === 'output' && row.subtype === 'short')
  assert.ok(outputRow.flags.includes('over_max'))
  assert.ok(outputRow.flags.includes('hidden_reasoning') || outputRow.flags.includes('impossible'))
})

test('audit: reference channel comparison pinpoints inflation', async () => {
  const { summary, report } = await runAudit({
    factor: 1.8,
    referenceFactor: 1,
    options: { reference: { provider: 'ref', model: 'official-m' } },
    claimedMultiplier: 1,
  })
  assert.equal(summary.verdict, 'inflated')
  assert.equal(summary.reference.count, 4)
  const finding = summary.findings.find((entry) => entry.id === 'INPUT_REFERENCE_INFLATED')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
  assert.equal(summary.inputInflation.source, 'reference')
  assert.ok(summary.inputInflation.value > 1.6 && summary.inputInflation.value < 2.0)
  assert.ok(summary.effectiveMultiplier.effective > 1.6)
  assert.match(report, /参考渠道：ref \/ official-m/)
})

test('audit: matching reference channel confirms clean input', async () => {
  const { summary } = await runAudit({
    factor: 1.1,
    referenceFactor: 1,
    options: { reference: { provider: 'ref', model: 'official-m' } },
  })
  assert.equal(summary.verdict, 'clean')
  assert.ok(summary.findings.some((entry) => entry.id === 'INPUT_REFERENCE_MATCH' && entry.severity === 'ok'))
  assert.equal(summary.inputInflation.source, 'reference')
})

test('audit: probe failures become inconclusive, never clean', async () => {
  const llm = createFakeLlm(() => ({ error: { code: 'AUTH', message: '401 unauthorized' } }))
  const call = (request) => callModel({
    llm,
    route: request.route ?? { provider: 'p', model: 'm' },
    prompt: request.prompt,
    maxTokens: request.maxTokens,
    reasoningEffort: request.reasoningEffort,
    timeoutMs: 1000,
    signal: request.signal,
    now: () => NOW,
  })
  const job = makeAuditJob({
    options: { inputTypes: ['en'], sizes: [400], includeOutput: false, includeCache: false },
  })
  await executeAuditJob(job, { call, now: () => NOW, sleep: async () => {}, signal: undefined, onUpdate: async () => {} })
  job.finishedAt = NOW + 1000
  const summary = analyzeAuditJob(job)
  assert.equal(summary.verdict, 'inconclusive')
  assert.ok(summary.findings.every((entry) => entry.severity === 'info'))
  assert.equal(summary.rows[0].status, 'error')
})

test('audit: cache read exceeding total prompt is critical, not clamped away', () => {
  const job = makeAuditJob({ options: { inputTypes: ['en'], sizes: [400], includeOutput: false, includeCache: false } })
  const probe = job.probes[0]
  probe.phase = 'done'
  probe.result = {
    ok: true,
    hasUsage: true,
    inputTokens: 0,
    outputTokens: 1,
    cacheReadTokens: 600,
    cacheWriteTokens: 0,
    promptTotal: 400,
    cacheOverPrompt: true,
    durationMs: 10,
  }
  const summary = analyzeAuditJob(job)
  assert.equal(summary.verdict, 'inflated')
  const finding = summary.findings.find((entry) => entry.id === 'CACHE_OVER_PROMPT')
  assert.ok(finding)
  assert.equal(finding.severity, 'critical')
  assert.ok(summary.rows[0].flags.includes('cache_over_prompt'))
})

test('audit: cache check flags cache read above total prompt as double charge', () => {
  const job = makeAuditJob({ options: { inputTypes: ['en'], sizes: [400], includeOutput: false, includeCache: true } })
  const warm = job.probes.find((probe) => probe.key === 'cache-warm')
  const hit = job.probes.find((probe) => probe.key === 'cache-hit')
  warm.phase = 'done'
  warm.result = { ok: true, hasUsage: true, inputTokens: 1000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, promptTotal: 1000, durationMs: 10 }
  hit.phase = 'done'
  hit.result = { ok: true, hasUsage: true, inputTokens: 0, outputTokens: 1, cacheReadTokens: 1200, cacheWriteTokens: 0, promptTotal: 1000, cacheOverPrompt: true, durationMs: 10 }
  const summary = analyzeAuditJob(job)
  assert.equal(summary.cacheCheck.status, 'double-charge')
  assert.ok(summary.cacheCheck.flags.includes('cache_over_prompt'))
  assert.equal(summary.verdict, 'inflated')
})
