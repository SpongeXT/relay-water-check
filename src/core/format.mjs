/**
 * Human-facing number and duration formatting shared by host summaries and
 * reports. Kept dependency-free and deterministic.
 *
 * @module dsh-water-check/format
 */

/**
 * Round to one decimal and drop a trailing `.0`.
 * @param value - finite number.
 * @returns compact text.
 */
function trim(value) {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/**
 * Format a number of seconds as Chinese duration text.
 * @param seconds - duration in seconds.
 * @returns text such as `5 秒`, `2.5 分钟`, `1.5 小时`.
 */
export function formatDuration(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 60) return `${trim(value)} 秒`
  if (value < 3600) return `${trim(value / 60)} 分钟`
  if (value < 86_400) return `${trim(value / 3600)} 小时`
  return `${trim(value / 86_400)} 天`
}

/**
 * Format an integer with thousands separators.
 * @param value - number.
 * @returns grouped text.
 */
export function formatTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '0'
  const rounded = Math.round(number)
  const sign = rounded < 0 ? '-' : ''
  const digits = String(Math.abs(rounded))
  let out = ''
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) out += ','
    out += digits[index]
  }
  return sign + out
}

/**
 * Format a ratio as a percentage.
 * @param ratio - fraction (0.95 -> 95.0%).
 * @param digits - decimal digits.
 * @returns percentage text, or `—` when missing.
 */
export function formatPercent(ratio, digits = 1) {
  const value = Number(ratio)
  if (!Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

/**
 * Format a multiplier ratio.
 * @param ratio - multiplier.
 * @param digits - decimal digits.
 * @returns text such as `1.42×`.
 */
export function formatRatio(ratio, digits = 2) {
  const value = Number(ratio)
  if (!Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}×`
}

/**
 * Format a millisecond duration for tables.
 * @param ms - milliseconds.
 * @returns text such as `402 ms` or `3.2 s`.
 */
export function formatLatency(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1000) return `${Math.round(value)} ms`
  return `${trim(value / 1000)} s`
}

/**
 * Format an epoch timestamp as local `YYYY-MM-DD HH:mm:ss`.
 * @param epochMs - epoch milliseconds.
 * @returns formatted local time.
 */
export function formatTime(epochMs) {
  const value = Number(epochMs)
  if (!Number.isFinite(value)) return '—'
  const date = new Date(value)
  const pad = (part) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Estimate the remaining wall time of a running job.
 *
 * TTL jobs wait in parallel, so the remaining time is the latest pending
 * probe time. Audit and fingerprint probes run sequentially, so the remaining
 * time is the average completed probe duration times the probes still left.
 * @param job - job record.
 * @param now - current epoch milliseconds.
 * @returns remaining seconds, or null when it cannot be estimated yet.
 */
export function estimateRemainingSeconds(job, now = Date.now()) {
  if (job === null || typeof job !== 'object') return null
  if (job.status !== 'running') return 0
  if (job.kind === 'ttl') {
    const items = Array.isArray(job.items) ? job.items : []
    let maxRemaining = 0
    let unknown = false
    for (const item of items) {
      if (item.phase === 'done' || item.phase === 'error' || item.phase === 'cancelled') continue
      if (item.phase === 'waiting' && typeof item.probeAt === 'number') {
        maxRemaining = Math.max(maxRemaining, Math.max(0, (item.probeAt - now) / 1000))
      } else if (item.phase === 'probing') {
        // Request in flight; its remaining time is negligible next to the waits.
      } else {
        unknown = true
      }
    }
    return unknown ? null : Math.round(maxRemaining)
  }
  const probes = Array.isArray(job.probes) ? job.probes : []
  if (probes.length === 0) return null
  const finished = probes.filter((probe) => probe.phase === 'done' || probe.phase === 'error')
  const remaining = probes.length - finished.length
  if (remaining === 0) return 0
  const durations = finished
    .map((probe) => probe.result?.durationMs)
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
  if (durations.length === 0) return null
  const averageMs = durations.reduce((sum, value) => sum + value, 0) / durations.length
  return Math.round((averageMs * remaining) / 1000)
}
