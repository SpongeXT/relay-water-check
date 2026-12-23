/**
 * Test helpers: a fake harness LLM service, a deterministic clock, and
 * synthetic job builders.
 */

import { buildTtlPlanItems } from '../src/core/ttl.mjs'
import { buildAuditProbeItems } from '../src/core/audit.mjs'
import { normalizeAuditOptions, normalizeTtlOptions } from '../src/core/options.mjs'
import { estimateTokens } from '../src/core/token-estimate.mjs'

export function createClock(start = 1_700_000_000_000) {
  let now = start
  const sleepers = []
  let scheduled = false
  const flush = () => {
    scheduled = false
    if (sleepers.length === 0) return
    sleepers.sort((a, b) => a.due - b.due)
    const next = sleepers[0]
    if (next.due > now) now = next.due
    const ready = []
    while (sleepers.length > 0 && sleepers[0].due <= now) ready.push(sleepers.shift())
    for (const sleeper of ready) sleeper.resolve()
    if (sleepers.length > 0) schedule()
  }
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    setTimeout(flush, 0)
  }
  return {
    now: () => now,
    advance: (ms) => {
      now += ms
      flush()
    },
    sleep: (ms) => new Promise((resolve) => {
      sleepers.push({ due: now + ms, resolve })
      schedule()
    }),
  }
}

/**
 * Fake `ctx.llm` whose handler returns `{ usage, text, reasoning, finish, error }`.
 * `usage` uses harness bucket names: inputTokens (uncached), cacheReadTokens,
 * cacheWriteTokens, outputTokens.
 */
export function createFakeLlm(handler, { efforts = ['off', 'low'] } = {}) {
  const calls = []
  return {
    calls,
    async prepareCall(config, signal, configure) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const controls = configure ? configure({}, { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } }) : {}
      const resolved = { ...config, ...controls }
      return {
        config: resolved,
        stream: (options) => (async function* generate() {
          const prompt = options.messages[0].content[0].text
          calls.push({ config: resolved, prompt })
          const result = await handler({ config: resolved, prompt, index: calls.length - 1 })
          if (result.error) {
            yield { type: 'finish', reason: { kind: 'error', failure: result.error } }
            return
          }
          if (result.reasoning) yield { type: 'reasoning-delta', index: 0, text: result.reasoning }
          if (result.text) yield { type: 'text-delta', index: 0, text: result.text }
          if (result.usage) yield { type: 'usage', usage: result.usage }
          yield { type: 'finish', reason: result.finish ?? { kind: 'stop' } }
        })(),
      }
    },
  }
}

export function makeTtlJob(overrides = {}) {
  const { options: rawOptions, ...rest } = overrides
  const options = normalizeTtlOptions(rawOptions ?? { points: [5, 10], baseline: true, baselineDelay: 1, payloadChars: 2000, renewal: false })
  return {
    id: 'wc-test-ttl',
    kind: 'ttl',
    provider: 'p',
    model: 'm',
    providerName: 'P',
    modelName: 'm',
    seed: 'seedttl',
    status: 'running',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    error: null,
    summary: null,
    report: null,
    ...rest,
    options,
    items: buildTtlPlanItems(options),
  }
}

export function makeAuditJob(overrides = {}) {
  const { options: rawOptions, seed = 'seeda', ...rest } = overrides
  const options = normalizeAuditOptions(rawOptions ?? {
    inputTypes: ['en', 'zh'],
    sizes: [400, 2000],
    includeOutput: true,
    includeCache: true,
  })
  return {
    id: 'wc-test-audit',
    kind: 'audit',
    provider: 'p',
    model: 'm',
    providerName: 'P',
    modelName: 'm',
    status: 'running',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    error: null,
    summary: null,
    report: null,
    ...rest,
    seed,
    options,
    probes: buildAuditProbeItems(options, seed),
  }
}

/**
 * Teach the audit probe metadata about its prompt (for synthetic analysis).
 */
export function attachEstimate(probe, stats) {
  probe.estimate = estimateTokens({ ...stats }, probe.contentType)
  probe.chars = stats.chars
  probe.bytes = stats.bytes
  return probe
}
