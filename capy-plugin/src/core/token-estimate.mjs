/**
 * Local token-count reference ranges.
 *
 * No single reference tokenizer matches every model family, so these ranges are
 * deliberately wide bands calibrated on common BPE tokenizers (DeepSeek,
 * OpenAI o200k/cl100k, GLM). They are used for two different verdicts:
 *
 * - `hardMax` is a physical ceiling for byte-level/subword tokenizers: content
 *   tokens cannot exceed the UTF-8 byte count, plus a small chat-template
 *   allowance. A reported count above it is impossible, not merely unlikely.
 * - `low`/`high` are plausible bands. Only counts well outside them are
 *   flagged, and the strongest comparison is always a reference channel that
 *   tokenizes the exact same text.
 *
 * @module dsh-water-check/token-estimate
 */

const CJK_RANGES = [
  [0x3400, 0x4DBF],
  [0x4E00, 0x9FFF],
  [0x3040, 0x30FF],
  [0xAC00, 0xD7AF],
  [0xF900, 0xFAFF],
]

/** Per-profile characters-per-token for CJK and non-CJK characters. */
const PROFILE_CPT = Object.freeze({
  en: { cjk: [2.2, 1.55, 1.0], other: [6.2, 4.1, 2.5] },
  zh: { cjk: [2.2, 1.55, 1.0], other: [6.2, 4.1, 2.5] },
  code: { cjk: [2.2, 1.55, 1.0], other: [5.2, 3.2, 1.45] },
  json: { cjk: [2.2, 1.55, 1.0], other: [4.8, 2.9, 1.35] },
})

/**
 * Whether a code point belongs to a CJK or kana/hangul script block.
 * @param codePoint - Unicode code point.
 * @returns true for CJK-like characters.
 */
function isCjk(codePoint) {
  for (const [start, end] of CJK_RANGES) {
    if (codePoint >= start && codePoint <= end) return true
  }
  return false
}

/**
 * Count characters and UTF-8 bytes by script class.
 * @param text - input text.
 * @returns `{ chars, bytes, cjk, nonCjk }`.
 */
export function textStats(text) {
  const value = typeof text === 'string' ? text : ''
  let chars = 0
  let cjk = 0
  let nonCjk = 0
  for (const character of value) {
    chars += 1
    if (isCjk(character.codePointAt(0))) cjk += 1
    else nonCjk += 1
  }
  return { chars, bytes: Buffer.byteLength(value, 'utf8'), cjk, nonCjk }
}

/**
 * Merge two text stat objects (visible text plus reasoning text).
 * @param a - first stats.
 * @param b - second stats.
 * @returns summed stats.
 */
export function mergeStats(a, b) {
  return {
    chars: (a?.chars ?? 0) + (b?.chars ?? 0),
    bytes: (a?.bytes ?? 0) + (b?.bytes ?? 0),
    cjk: (a?.cjk ?? 0) + (b?.cjk ?? 0),
    nonCjk: (a?.nonCjk ?? 0) + (b?.nonCjk ?? 0),
  }
}

/**
 * Estimate a plausible token range for a prompt of a given content type.
 * @param stats - `{ chars, bytes, cjk, nonCjk }`.
 * @param contentType - `en`, `zh`, `code`, or `json`.
 * @returns `{ low, expected, high, hardMax, chars, bytes, cjk, nonCjk }`.
 */
export function estimateTokens(stats, contentType = 'en') {
  const profile = PROFILE_CPT[contentType] ?? PROFILE_CPT.en
  const cjk = stats?.cjk ?? 0
  const nonCjk = stats?.nonCjk ?? 0
  const base = (index) => cjk / profile.cjk[index] + nonCjk / profile.other[index]
  return {
    ...stats,
    low: base(0) + 4,
    expected: base(1) + 7,
    high: base(2) + 12,
    hardMax: (stats?.bytes ?? 0) + 32,
  }
}

/**
 * Estimate a plausible token range for generated output.
 * @param stats - combined stats of visible text and reasoning text.
 * @returns `{ low, expected, high, hardMax, chars, bytes, cjk, nonCjk }`.
 */
export function estimateOutputFromCounts(stats) {
  const cjk = stats?.cjk ?? 0
  const nonCjk = stats?.nonCjk ?? 0
  return {
    ...stats,
    low: cjk / 2.4 + nonCjk / 6.5 + 2,
    expected: cjk / 1.55 + nonCjk / 3.6 + 4,
    high: cjk / 0.85 + nonCjk / 1.35 + 8,
    hardMax: (stats?.bytes ?? 0) + 24,
  }
}

/**
 * Classify a reported input token count against its reference range.
 * @param reported - reported prompt total.
 * @param estimate - estimate from estimateTokens.
 * @returns `{ ratio, flags, severity }`; flags are `impossible`, `above`,
 *   `below`, or empty.
 */
export function classifyInputCount(reported, estimate) {
  const flags = []
  if (reported > estimate.hardMax) flags.push('impossible')
  else if (reported > estimate.high * 1.35) flags.push('above')
  if (reported < estimate.low * 0.6) flags.push('below')
  const severity = flags.includes('impossible') ? 'critical' : flags.includes('above') ? 'warn' : flags.length > 0 ? 'info' : 'ok'
  return { ratio: reported / Math.max(1, estimate.expected), flags, severity }
}

/**
 * Classify a reported output token count against observed content bytes.
 * @param reported - reported output tokens.
 * @param estimate - estimate from estimateOutputFromCounts.
 * @returns `{ ratio, flags, severity }`; flags are `impossible`, `above`,
 *   `below`, or empty.
 */
export function classifyOutputCount(reported, estimate) {
  const flags = []
  if (reported > estimate.hardMax) flags.push('impossible')
  else if (reported > estimate.high * 1.4 && reported > 24) flags.push('above')
  if (reported < estimate.low * 0.5 && estimate.bytes > 100) flags.push('below')
  const severity = flags.includes('impossible') ? 'critical' : flags.includes('above') ? 'warn' : flags.length > 0 ? 'info' : 'ok'
  return { ratio: reported / Math.max(1, estimate.expected), flags, severity }
}

/**
 * Compute the median of a numeric list (sorted copy, empty-safe).
 * @param list - numbers.
 * @returns median or null when empty.
 */
export function median(list) {
  const values = list.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (values.length === 0) return null
  const middle = Math.floor(values.length / 2)
  return values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}
