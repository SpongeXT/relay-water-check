/**
 * Prompt-cache lifetime (TTL) probe.
 *
 * Each test point uses its own fresh prefix: warm once, wait for the scheduled
 * interval, probe once, and read the provider-reported cache tokens. Because
 * every point has an independent prefix, a hit at a later point cannot be
 * explained by an earlier probe refreshing the cache — the result brackets the
 * cache lifetime between the latest hit and the earliest later miss.
 *
 * An optional baseline point verifies that caching works at all (warm, probe
 * after a few seconds). An optional renewal point reuses one prefix and probes
 * it twice to see whether a hit extends the lifetime (sliding TTL).
 *
 * @module dsh-water-check/ttl
 */

import { formatDuration, formatPercent, formatTokens } from './format.mjs'
import { buildCachePayload, buildCachePrompt } from './payload.mjs'
import { summarizeCall } from './probe-call.mjs'

/** Minimum share of prompt tokens reported as cache reads to count as a hit. */
export const HIT_RATIO_THRESHOLD = 0.2

/**
 * Build the stored plan metadata for a TTL job. Prompt text is not stored; it
 * is rebuilt deterministically from the job seed and item key.
 * @param options - normalized TTL options.
 * @returns item metadata list.
 */
export function buildTtlPlanItems(options) {
  const items = []
  const blank = (entry) => ({
    phase: 'pending',
    warmSummary: null,
    warmFinishedAt: null,
    probeAt: null,
    probes: [],
    error: null,
    ...entry,
  })
  if (options.baseline) {
    items.push(blank({
      key: 'baseline',
      kind: 'baseline',
      label: '基线校验',
      delaySeconds: options.baselineDelay,
      probeTimes: [options.baselineDelay],
    }))
  }
  for (const seconds of options.points) {
    items.push(blank({
      key: `point-${seconds}`,
      kind: 'point',
      label: formatDuration(seconds),
      delaySeconds: seconds,
      probeTimes: [seconds],
    }))
  }
  if (options.renewal) {
    items.push(blank({
      key: 'renewal',
      kind: 'renewal',
      label: '滑动续期验证',
      delaySeconds: options.renewalProbes[0],
      probeTimes: [...options.renewalProbes],
    }))
  }
  return items
}

/**
 * Rebuild one item's full prompt from the job seed.
 * @param job - job carrying `seed` and `options`.
 * @param item - plan item.
 * @returns prompt text.
 */
export function buildItemPrompt(job, item) {
  const nonce = `${job.seed}-${item.key}`
  const prefix = buildCachePayload({ chars: job.options.payloadChars, nonce })
  return buildCachePrompt(prefix)
}

/**
 * Whether a probe reported a real cache hit.
 * @param probe - summary with cacheReadTokens and promptTotal.
 * @param warm - warm-up summary providing the baseline prompt size.
 * @returns true when the cache read covers at least 20% of the prompt or half
 *   of the warm-up prompt.
 */
export function isCacheHit(probe, warm) {
  if (!probe || probe.ok !== true || !(probe.cacheReadTokens > 0)) return false
  const total = probe.promptTotal ?? 0
  const ratio = total > 0 ? probe.cacheReadTokens / total : 0
  const warmTotal = warm?.promptTotal ?? 0
  return ratio >= HIT_RATIO_THRESHOLD || (warmTotal > 0 && probe.cacheReadTokens >= warmTotal * 0.5)
}

/**
 * Wait until an absolute wall-clock instant, in bounded slices so cancellation
 * and persistence get a chance to run.
 * @param dueAt - epoch milliseconds.
 * @param deps - `{ now, sleep, signal }`.
 */
async function sleepUntil(dueAt, deps) {
  while (deps.now() < dueAt) {
    if (deps.signal?.aborted) return
    const remaining = dueAt - deps.now()
    await deps.sleep(Math.min(remaining, 15_000), deps.signal)
  }
}

/**
 * Execute (or resume) one TTL job.
 *
 * The loop skips completed items and items whose warm-up is already recorded
 * with a future `probeAt`, so a persisted job continues after a host restart.
 * @param job - job object mutated in place.
 * @param deps - `{ call, now, sleep, signal, onUpdate }`.
 */
export async function executeTtlJob(job, deps) {
  const { call, now, signal, onUpdate } = deps
  const update = async () => {
    await onUpdate?.()
  }
  const timeoutMs = job.options.timeout * 1000

  const runItem = async (item) => {
    if (item.phase === 'done' || item.phase === 'error') return
    if (signal?.aborted) {
      item.phase = 'cancelled'
      await update()
      return
    }

    if (item.warmSummary === null) {
      item.phase = 'warming'
      item.probeAt = null
      item.error = null
      await update()
      const prompt = buildItemPrompt(job, item)
      const warm = await call({
        prompt,
        maxTokens: job.options.maxTokens,
        reasoningEffort: job.reasoning,
        timeoutMs,
        signal,
      })
      if (!warm.ok) {
        if (warm.error?.code === 'ABORTED') {
          item.phase = 'cancelled'
          await update()
          return
        }
        item.phase = 'error'
        item.error = warm.error ?? { code: 'PROBE_FAILED', message: '预热请求失败' }
        await update()
        return
      }
      item.warmSummary = summarizeCall(warm)
      item.warmFinishedAt = warm.finishedAt
      item.phase = 'waiting'
      await update()
    }

    const times = item.probeTimes
    while (item.probes.length < times.length) {
      if (signal?.aborted) {
        item.phase = 'cancelled'
        await update()
        return
      }
      const index = item.probes.length
      const dueAt = item.warmFinishedAt + times[index] * 1000
      item.probeAt = dueAt
      item.phase = 'waiting'
      await update()
      await sleepUntil(dueAt, deps)
      if (signal?.aborted) {
        item.phase = 'cancelled'
        await update()
        return
      }
      item.phase = 'probing'
      await update()
      const prompt = buildItemPrompt(job, item)
      const result = await call({
        prompt,
        maxTokens: job.options.maxTokens,
        reasoningEffort: job.reasoning,
        timeoutMs,
        signal,
      })
      if (!result.ok && result.error?.code === 'ABORTED') {
        item.phase = 'cancelled'
        await update()
        return
      }
      const summary = summarizeCall(result)
      const summaryWithHit = {
        ...summary,
        plannedSeconds: times[index],
        actualElapsedSeconds: Math.max(0, (result.startedAt - item.warmFinishedAt) / 1000),
        hit: result.ok ? isCacheHit(summary, item.warmSummary) : null,
        hitRatio: result.ok && summary.promptTotal > 0 ? summary.cacheReadTokens / summary.promptTotal : null,
      }
      item.probes.push(summaryWithHit)
      await update()
      if (!result.ok) break
    }

    const anyOk = item.probes.some((probe) => probe.ok)
    if (anyOk) {
      item.phase = 'done'
      item.probeAt = null
    } else {
      item.phase = 'error'
      item.probeAt = null
      item.error = item.probes[item.probes.length - 1]?.error ?? { code: 'PROBE_FAILED', message: '探测失败' }
    }
    await update()
  }

  // Every item uses its own independent prefix, so the waits can overlap:
  // warm all prefixes up front, then probe each at its own offset. The total
  // wall time becomes the largest point instead of the sum of all points.
  await Promise.all(job.items.map((item) => runItem(item)))
}

/**
 * Infer the cache-lifetime conclusion from a finished TTL job.
 * @param job - finished TTL job.
 * @returns summary with conclusion, rows, optional renewal result, stats.
 */
export function inferTtlSummary(job) {
  const rows = job.items.map((item) => {
    const probes = Array.isArray(item.probes) ? item.probes : []
    const last = probes[probes.length - 1] ?? null
    const status = last === null
      ? item.phase === 'error' ? 'error' : 'pending'
      : last.ok ? (last.hit ? 'hit' : 'miss') : 'error'
    return {
      key: item.key,
      kind: item.kind,
      label: item.label,
      delaySeconds: item.delaySeconds,
      probeTimes: item.probeTimes,
      phase: item.phase,
      error: item.error ?? null,
      warm: item.warmSummary,
      probeAt: item.probeAt ?? null,
      probes,
      status,
    }
  })

  const baseline = rows.find((row) => row.kind === 'baseline') ?? null
  const baselineProbe = baseline?.probes?.[0] ?? null
  const baselineHit = baselineProbe?.ok ? baselineProbe.hit : null
  const baselineDelay = baseline?.delaySeconds ?? job.options.baselineDelay

  const pointRows = rows
    .filter((row) => row.kind === 'point')
    .map((row) => {
      const probe = row.probes[0] ?? null
      return {
        key: row.key,
        delaySeconds: row.delaySeconds,
        label: row.label,
        status: row.status,
        hit: probe?.ok ? probe.hit : null,
        warm: row.warm,
        probe,
        error: row.error ?? probe?.error ?? null,
      }
    })

  const usable = pointRows.filter((row) => row.hit === true || row.hit === false)
  let conclusion

  if (baseline !== null && baselineHit === false) {
    conclusion = {
      code: 'unobservable',
      headline: '未观察到缓存命中，无法推断缓存寿命',
      detail: `基线复测（预热后 ${formatDuration(baselineDelay)}）没有命中缓存。可能该渠道/模型不支持前缀缓存、载荷太短，或站点剥离了缓存计费字段。`,
    }
  } else if (usable.length === 0) {
    conclusion = {
      code: 'inconclusive',
      headline: '没有可用的时间点结果',
      detail: '所有时间点探测都失败了，请检查渠道状态、超时设置或查看逐项错误。',
    }
  } else {
    const hits = usable.filter((row) => row.hit === true)
    const misses = usable.filter((row) => row.hit === false)
    const maxHit = hits.length > 0 ? Math.max(...hits.map((row) => row.delaySeconds)) : null
    const minMiss = misses.length > 0 ? Math.min(...misses.map((row) => row.delaySeconds)) : null
    if (misses.length === 0) {
      conclusion = {
        code: 'at-least',
        headline: `缓存至少存活 ≥ ${formatDuration(maxHit)}`,
        detail: `测试范围内的 ${usable.length} 个时间点全部命中（最大测试点 ${formatDuration(maxHit)}），尚未观察到失效点。`,
        aliveSeconds: maxHit,
        deadSeconds: null,
      }
    } else if (hits.length === 0) {
      conclusion = {
        code: 'short-lived',
        headline: `缓存存活时间 < ${formatDuration(minMiss)}`,
        detail: `最早测试点 ${formatDuration(minMiss)} 已失效${baselineHit === true ? `；但基线（${formatDuration(baselineDelay)}）仍命中，说明缓存存在但寿命很短，或请求被路由到了不同缓存节点` : ''}。`,
        aliveSeconds: baselineHit === true ? baselineDelay : null,
        deadSeconds: minMiss,
      }
    } else {
      const missesAfterHit = misses.filter((row) => row.delaySeconds > maxHit)
      if (missesAfterHit.length > 0) {
        const deadSeconds = Math.min(...missesAfterHit.map((row) => row.delaySeconds))
        conclusion = {
          code: 'bracket',
          headline: `缓存存活时间在 ${formatDuration(maxHit)} ～ ${formatDuration(deadSeconds)} 之间`,
          detail: `${formatDuration(maxHit)} 时仍命中，${formatDuration(deadSeconds)} 时已失效。`,
          aliveSeconds: maxHit,
          deadSeconds,
        }
      } else {
        conclusion = {
          code: 'jitter',
          headline: `结果非单调：${formatDuration(minMiss)} 未命中，但更晚的 ${formatDuration(maxHit)} 仍命中`,
          detail: '可能是缓存节点轮换、部分命中或并发淘汰；建议错开时间重测一次。',
          aliveSeconds: maxHit,
          deadSeconds: null,
        }
      }
    }
  }

  let renewal = null
  const renewalRow = rows.find((row) => row.kind === 'renewal')
  if (renewalRow !== undefined) {
    const [t0, t1] = renewalRow.probeTimes
    const p0 = renewalRow.probes[0] ?? null
    const p1 = renewalRow.probes[1] ?? null
    const h0 = p0?.ok ? p0.hit : null
    const h1 = p1?.ok ? p1.hit : null
    let code
    let headline
    let detail
    if (h0 === true && h1 === true) {
      code = 'sliding'
      headline = `续期有效：第 2 次探测（${formatDuration(t1)}）仍命中，观察到滑动窗口 ≥ ${formatDuration(t1 - t0)}`
      detail = `第 1 次探测在 ${formatDuration(t0)} 命中，第 2 次在 ${formatDuration(t1)} 仍命中；说明命中会重新计时，或固定寿命本身就超过 ${formatDuration(t1)}。`
    } else if (h0 === true && h1 === false) {
      code = 'fixed'
      headline = `命中后未能延续：第 2 次探测（${formatDuration(t1)}）已失效`
      detail = `第 1 次探测在 ${formatDuration(t0)} 命中，第 2 次在 ${formatDuration(t1)} 未命中（间隔 ${formatDuration(t1 - t0)}）；更像固定 TTL，命中不续期。`
    } else if (h0 === false) {
      code = 'no-hit'
      headline = `第 1 次探测（${formatDuration(t0)}）未命中，无法判断续期`
      detail = '首个探测点已不命中，请缩短续期探测时间，或先确认基线校验命中。'
    } else {
      code = 'error'
      headline = '续期验证未取得完整结果'
      detail = p0?.error?.message ?? p1?.error?.message ?? '探测失败或未执行'
    }
    renewal = { code, headline, detail, probeTimes: [t0, t1], probes: renewalRow.probes }
  }

  let requests = 0
  let promptTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  for (const row of rows) {
    if (row.warm !== null) {
      requests += 1
      promptTokens += row.warm.promptTotal ?? 0
      outputTokens += row.warm.outputTokens ?? 0
      cacheReadTokens += row.warm.cacheReadTokens ?? 0
      cacheWriteTokens += row.warm.cacheWriteTokens ?? 0
    }
    for (const probe of row.probes) {
      requests += 1
      promptTokens += probe.promptTotal ?? 0
      outputTokens += probe.outputTokens ?? 0
      cacheReadTokens += probe.cacheReadTokens ?? 0
      cacheWriteTokens += probe.cacheWriteTokens ?? 0
    }
  }
  const stats = {
    requests,
    promptTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    baselineHit,
    baselineDelay,
    maxPointSeconds: pointRows.length > 0 ? Math.max(...pointRows.map((row) => row.delaySeconds)) : null,
    durationSeconds: Math.max(0, Math.round(((job.finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt ?? Date.now())) / 1000)),
  }

  return {
    conclusion,
    baseline: baseline === null ? null : {
      hit: baselineHit,
      status: baseline.status,
      delaySeconds: baselineDelay,
      probe: baselineProbe,
      warm: baseline.warm,
    },
    points: pointRows,
    renewal,
    rows,
    stats,
    generatedAt: job.finishedAt ?? Date.now(),
  }
}

/**
 * Compact human line for one point row (used in reports).
 * @param row - point row.
 * @returns one-line summary.
 */
export function describePointRow(row) {
  if (row.status === 'hit' || row.status === 'miss') {
    const probe = row.probe
    const cacheRead = formatTokens(probe.cacheReadTokens)
    const total = formatTokens(probe.promptTotal)
    const hitText = row.status === 'hit' ? '命中' : '未命中'
    return `${row.label}：${hitText}（cacheRead ${cacheRead} / prompt ${total}，${formatPercent(probe.hitRatio)}，实际等待 ${formatDuration(probe.actualElapsedSeconds)}）`
  }
  if (row.status === 'error') return `${row.label}：失败（${row.error?.message ?? '未知错误'}）`
  return `${row.label}：未执行`
}
