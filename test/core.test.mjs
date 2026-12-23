import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizeAuditOptions, normalizeTtlOptions, pickReasoningEffort, OptionError } from '../src/core/options.mjs'
import { buildCachePayload, buildInputSample, randomToken } from '../src/core/payload.mjs'
import { classifyInputCount, estimateTokens, textStats } from '../src/core/token-estimate.mjs'
import { buildTtlReport } from '../src/core/report.mjs'
import { estimateRemainingSeconds } from '../src/core/format.mjs'
import { callModel } from '../src/core/probe-call.mjs'
import { executeTtlJob, inferTtlSummary, isCacheHit } from '../src/core/ttl.mjs'
import { JobManager } from '../src/core/jobs.mjs'
import { guard, isLoopbackRequest } from '../src/core/http.mjs'
import { createClock, createFakeLlm, makeTtlJob } from './helpers.mjs'

test('options: defaults and validation', () => {
  const ttl = normalizeTtlOptions({})
  assert.deepEqual(ttl.points, [60, 300, 900])
  assert.equal(ttl.payloadChars, 12000)
  assert.equal(ttl.baseline, true)

  const parsed = normalizeTtlOptions({ points: '900, 60,300,60', renewal: true, renewalProbes: [120, 300] })
  assert.deepEqual(parsed.points, [60, 300, 900])
  assert.deepEqual(parsed.renewalProbes, [120, 300])

  assert.throws(() => normalizeTtlOptions({ points: [1] }), OptionError)
  assert.throws(() => normalizeTtlOptions({ points: [60], renewal: true, renewalProbes: [300, 120] }), OptionError)
  assert.throws(() => normalizeTtlOptions({ payloadChars: 10 }), OptionError)

  const audit = normalizeAuditOptions({})
  assert.deepEqual(audit.inputTypes, ['en', 'zh', 'code', 'json'])
  assert.deepEqual(audit.sizes, [400, 2000, 8000])
  assert.equal(audit.reference, null)
  assert.throws(() => normalizeAuditOptions({ sizes: [100] }), OptionError)
  assert.throws(() => normalizeAuditOptions({ inputTypes: ['nope'] }), OptionError)
  const withRef = normalizeAuditOptions({ reference: { provider: 'official', model: 'm' }, claimedMultiplier: '1.5' })
  assert.deepEqual(withRef.reference, { provider: 'official', model: 'm' })
  assert.equal(withRef.claimedMultiplier, 1.5)
})

test('options: reasoning effort selection prefers off then lowest', () => {
  assert.equal(pickReasoningEffort([], 'low'), undefined)
  assert.equal(pickReasoningEffort(['off', 'low', 'high'], ''), 'off')
  assert.equal(pickReasoningEffort(['low', 'high'], ''), 'low')
  assert.equal(pickReasoningEffort(['off', 'low', 'high'], 'high'), 'high')
  assert.equal(pickReasoningEffort(['off', 'low'], 'max'), 'off')
})

test('payload: cache prefix is deterministic and nonce-scoped', () => {
  const a = buildCachePayload({ chars: 2000, nonce: 'abc' })
  const b = buildCachePayload({ chars: 2000, nonce: 'abc' })
  const c = buildCachePayload({ chars: 2000, nonce: 'abd' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(a.length, 2000)
  assert.ok(a.includes('nonce=abc'))
  assert.notEqual(randomToken(4), randomToken(4))
})

test('payload: input samples scale and keep content type character', () => {
  for (const type of ['en', 'zh', 'code', 'json']) {
    const small = buildInputSample({ type, chars: 400, nonce: 'n1' })
    const large = buildInputSample({ type, chars: 2000, nonce: 'n1' })
    assert.ok(small.length >= 350, `${type} small length`)
    assert.ok(large.length >= 1800, `${type} large length`)
    assert.notEqual(buildInputSample({ type, chars: 400, nonce: 'n1' }), buildInputSample({ type, chars: 400, nonce: 'n2' }))
  }
  const zh = buildInputSample({ type: 'zh', chars: 800, nonce: 'z' })
  assert.ok(textStats(zh).cjk > 400)
  const json = JSON.parse(buildInputSample({ type: 'json', chars: 800, nonce: 'j' }))
  assert.equal(json.nonce, 'j')
})

test('token estimate: plausible bands and hard ceiling', () => {
  const en = 'The quick brown fox jumps over the lazy dog. '.repeat(20)
  const enStats = textStats(en)
  const enEst = estimateTokens(enStats, 'en')
  assert.ok(enEst.low < enEst.expected && enEst.expected < enEst.high)
  assert.ok(enEst.hardMax > enEst.high)
  // Real English prose is roughly 4 chars/token; the band must contain it.
  assert.ok(en.length / 4 >= enEst.low && en.length / 4 <= enEst.high)

  const zh = '清晨的港口起了薄雾，远处的灯塔仍然按固定的节奏闪着光。'.repeat(10)
  const zhEst = estimateTokens(textStats(zh), 'zh')
  assert.ok(zhEst.expected > 50 && zhEst.expected < textStats(zh).cjk)
  assert.equal(classifyInputCount(enEst.hardMax + 1, enEst).flags.includes('impossible'), true)
  assert.equal(classifyInputCount(Math.round(enEst.expected), enEst).severity, 'ok')
})

test('ttl: bracket inference from a simulated relay with 7s lifetime', async () => {
  const clock = createClock()
  const ttlSeconds = 7
  const seen = new Map()
  const llm = createFakeLlm(({ prompt }) => {
    const t = clock.now()
    const first = seen.get(prompt)
    if (first === undefined) {
      seen.set(prompt, { at: t })
      return { usage: { inputTokens: 500, outputTokens: 3 }, text: 'OK' }
    }
    const elapsed = (t - first.at) / 1000
    if (elapsed <= ttlSeconds) return { usage: { inputTokens: 5, cacheReadTokens: 495, outputTokens: 2 }, text: 'OK' }
    return { usage: { inputTokens: 500, outputTokens: 2 }, text: 'OK' }
  })
  const job = makeTtlJob({ options: { points: [5, 10], baseline: true, baselineDelay: 1, payloadChars: 2000 } })
  const call = (request) => callModel({
    llm,
    route: { provider: 'p', model: 'm' },
    prompt: request.prompt,
    maxTokens: request.maxTokens,
    reasoningEffort: request.reasoningEffort,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
    now: clock.now,
  })
  await executeTtlJob(job, { call, now: clock.now, sleep: clock.sleep, signal: undefined, onUpdate: async () => {} })
  job.finishedAt = clock.now()
  assert.equal(clock.now() - 1_700_000_000_000, 10_000)
  const summary = inferTtlSummary(job)
  assert.equal(summary.conclusion.code, 'bracket')
  assert.equal(summary.conclusion.aliveSeconds, 5)
  assert.equal(summary.conclusion.deadSeconds, 10)
  assert.equal(summary.baseline.hit, true)
  assert.equal(summary.stats.requests, 6)
  assert.match(summary.conclusion.headline, /5 秒/)
  assert.match(summary.conclusion.headline, /10 秒/)
  const report = buildTtlReport(job, summary)
  assert.match(report, /缓存存活时间在/)
  assert.match(report, /基线校验/)
})

test('ttl: at-least and unobservable conclusions', async () => {
  const clock = createClock()
  const alwaysHit = createFakeLlm(({ prompt }) => {
    const seen = alwaysHit.calls.filter((entry) => entry.prompt === prompt).length
    return seen <= 1
      ? { usage: { inputTokens: 500, outputTokens: 2 }, text: 'OK' }
      : { usage: { inputTokens: 10, cacheReadTokens: 490, outputTokens: 2 }, text: 'OK' }
  })
  const callHit = (request) => callModel({ llm: alwaysHit, route: { provider: 'p', model: 'm' }, prompt: request.prompt, maxTokens: request.maxTokens, reasoningEffort: 'off', signal: request.signal, timeoutMs: request.timeoutMs, now: clock.now })
  const job1 = makeTtlJob({ options: { points: [5, 6], baseline: true, baselineDelay: 1, payloadChars: 2000 } })
  await executeTtlJob(job1, { call: callHit, now: clock.now, sleep: clock.sleep, signal: undefined, onUpdate: async () => {} })
  const sum1 = inferTtlSummary(job1)
  assert.equal(sum1.conclusion.code, 'at-least')
  assert.equal(sum1.conclusion.aliveSeconds, 6)

  const neverHit = createFakeLlm(() => ({ usage: { inputTokens: 500, outputTokens: 2 }, text: 'OK' }))
  const callMiss = (request) => callModel({ llm: neverHit, route: { provider: 'p', model: 'm' }, prompt: request.prompt, maxTokens: request.maxTokens, reasoningEffort: 'off', signal: request.signal, timeoutMs: request.timeoutMs, now: clock.now })
  const job2 = makeTtlJob({ options: { points: [5, 6], baseline: true, baselineDelay: 1, payloadChars: 2000 } })
  await executeTtlJob(job2, { call: callMiss, now: clock.now, sleep: clock.sleep, signal: undefined, onUpdate: async () => {} })
  const sum2 = inferTtlSummary(job2)
  assert.equal(sum2.conclusion.code, 'unobservable')
  assert.equal(sum2.baseline.hit, false)
})

test('ttl: renewal detects sliding vs fixed lifetime', async () => {
  const runRenewal = async (refreshOnHit) => {
    const clock = createClock()
    const ttlSeconds = 5
    const seen = new Map()
    const llm = createFakeLlm(({ prompt }) => {
      const t = clock.now()
      const first = seen.get(prompt)
      if (first === undefined) {
        seen.set(prompt, { at: t })
        return { usage: { inputTokens: 500, outputTokens: 2 }, text: 'OK' }
      }
      if ((t - first.at) / 1000 <= ttlSeconds) {
        if (refreshOnHit) first.at = t
        return { usage: { inputTokens: 5, cacheReadTokens: 495, outputTokens: 2 }, text: 'OK' }
      }
      return { usage: { inputTokens: 500, outputTokens: 2 }, text: 'OK' }
    })
    const job = makeTtlJob({ options: { points: [5], baseline: false, renewal: true, renewalProbes: [5, 8], payloadChars: 2000 } })
    const call = (request) => callModel({ llm, route: { provider: 'p', model: 'm' }, prompt: request.prompt, maxTokens: request.maxTokens, reasoningEffort: 'off', timeoutMs: request.timeoutMs, now: clock.now })
    await executeTtlJob(job, { call, now: clock.now, sleep: clock.sleep, signal: undefined, onUpdate: async () => {} })
    return inferTtlSummary(job).renewal
  }
  const sliding = await runRenewal(true)
  assert.equal(sliding.code, 'sliding')
  const fixed = await runRenewal(false)
  assert.equal(fixed.code, 'fixed')
})

test('ttl: cache hit predicate', () => {
  assert.equal(isCacheHit({ ok: true, cacheReadTokens: 100, promptTotal: 1000 }, { promptTotal: 1000 }), false)
  assert.equal(isCacheHit({ ok: true, cacheReadTokens: 200, promptTotal: 1000 }, { promptTotal: 1000 }), true)
  assert.equal(isCacheHit({ ok: true, cacheReadTokens: 600, promptTotal: 3000 }, { promptTotal: 1000 }), true)
  assert.equal(isCacheHit({ ok: false, cacheReadTokens: 900, promptTotal: 1000 }, { promptTotal: 1000 }), false)
})

test('jobs: runs, persists, disposes and resumes a TTL job', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-jobs-'))
  const storePath = path.join(dir, 'jobs.json')
  const clock = createClock()
  const seen = new Map()
  const makeLlm = (blocking) => ({
    prepareCall: async (config, signal, configure) => {
      const resolved = { ...config, ...(configure ? configure({}, { reasoning: { efforts: [{ id: 'off' }] } }) : {}) }
      return {
        config: resolved,
        stream: (options) => (async function* generate() {
          const prompt = options.messages[0].content[0].text
          const t = clock.now()
          const first = seen.get(prompt)
          let usage
          if (first === undefined) {
            seen.set(prompt, { at: t })
            usage = { inputTokens: 500, outputTokens: 2 }
          } else if ((t - first.at) / 1000 <= 10) {
            usage = { inputTokens: 5, cacheReadTokens: 495, outputTokens: 2 }
          } else {
            usage = { inputTokens: 500, outputTokens: 2 }
          }
          yield { type: 'text-delta', index: 0, text: 'OK' }
          yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  })
  const blockingSleep = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    signal?.addEventListener('abort', () => resolve(), { once: true })
  })

  const manager = new JobManager({ llm: makeLlm(true), storePath, now: clock.now, sleep: blockingSleep })
  await manager.load()
  const started = await manager.start({
    kind: 'ttl',
    provider: 'p',
    model: 'm',
    reasoning: 'off',
    options: { points: [5], baseline: false, payloadChars: 2000, renewal: false },
  })
  const run = manager.runs.get(started.id)
  let waiting = manager.get(started.id)
  for (let attempt = 0; attempt < 100 && waiting.items[0].phase !== 'waiting'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    waiting = manager.get(started.id)
  }
  assert.equal(waiting.status, 'running')
  assert.equal(waiting.items[0].phase, 'waiting')

  await manager.dispose()
  await run
  const persisted = JSON.parse(await readFile(storePath, 'utf8'))
  assert.equal(persisted.jobs[0].status, 'running')
  assert.equal(persisted.jobs[0].items[0].phase, 'waiting')

  const resumed = new JobManager({ llm: makeLlm(false), storePath, now: clock.now, sleep: clock.sleep })
  await resumed.load()
  assert.equal(resumed.activeId, started.id)
  const resumedRun = resumed.runs.get(started.id)
  assert.ok(resumedRun)
  await resumedRun
  const finished = resumed.get(started.id)
  assert.equal(finished.status, 'done')
  assert.equal(finished.summary.conclusion.code, 'at-least')
  assert.equal(finished.summary.points[0].hit, true)
  assert.match(finished.report, /缓存至少存活/)
  await resumed.dispose()
})

test('jobs: ignores a job store with an unsupported version', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-jobs-version-'))
  const storePath = path.join(dir, 'jobs.json')
  await writeFile(storePath, JSON.stringify({ version: 99, jobs: [{ id: 'old', kind: 'ttl', status: 'done' }] }), 'utf8')
  const warnings = []
  const manager = new JobManager({ llm: {}, storePath, logger: { warn: (...args) => warnings.push(args.join(' ')) } })
  await manager.load()
  assert.deepEqual(manager.list(), [])
  assert.ok(warnings.some((line) => line.includes('unsupported version')))
})

test('http: guard rejects unauthorized requests before method checks and detects proxy headers', () => {
  const makeReq = (overrides = {}) => ({
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:1234' },
    ...overrides,
  })
  const makeRes = () => {
    const res = { statusCode: 0, body: null }
    res.writeHead = (status) => { res.statusCode = status }
    res.end = (text) => { res.body = text }
    return res
  }
  assert.equal(isLoopbackRequest(makeReq()), true)
  for (const header of ['forwarded', 'x-real-ip', 'x-forwarded-for', 'cf-connecting-ip']) {
    assert.equal(isLoopbackRequest(makeReq({ headers: { host: '127.0.0.1:1234', [header]: '1.2.3.4' } })), false)
  }
  const wrongMethod = makeRes()
  assert.equal(guard({}, makeReq({ method: 'GET', headers: { host: '127.0.0.1:1234', 'x-forwarded-for': '1.2.3.4' } }), wrongMethod, 'POST'), false)
  assert.equal(wrongMethod.statusCode, 403)
  const allowed = makeRes()
  assert.equal(guard({}, makeReq({ headers: { host: '127.0.0.1:1234', 'x-dsh-water-check': '1' } }), allowed, 'POST', { requireHeader: true }), true)
})

test('eta: estimates remaining time for TTL and sequential probe jobs', () => {
  const now = 1_700_000_000_000
  const ttl = {
    kind: 'ttl',
    status: 'running',
    items: [
      { phase: 'done', probeAt: null },
      { phase: 'waiting', probeAt: now + 60_000 },
      { phase: 'waiting', probeAt: now + 15_000 },
    ],
  }
  assert.equal(estimateRemainingSeconds(ttl, now), 60)
  assert.equal(estimateRemainingSeconds({ ...ttl, items: [{ phase: 'warming', probeAt: null }, { phase: 'waiting', probeAt: now + 5000 }] }, now), null)
  assert.equal(estimateRemainingSeconds({ ...ttl, status: 'done' }, now), 0)

  const audit = {
    kind: 'audit',
    status: 'running',
    probes: [
      { phase: 'done', result: { durationMs: 1000 } },
      { phase: 'done', result: { durationMs: 3000 } },
      { phase: 'pending', result: null },
      { phase: 'pending', result: null },
    ],
  }
  assert.equal(estimateRemainingSeconds(audit, now), 4)
  assert.equal(estimateRemainingSeconds({ ...audit, probes: [{ phase: 'pending', result: null }] }, now), null)
})
