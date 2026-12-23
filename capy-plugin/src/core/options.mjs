/**
 * Option defaults, limits, and trust-boundary normalization for both tests.
 *
 * Every value that reaches a provider call passes through these normalizers:
 * defaults are filled, unknown keys are ignored, and out-of-range values throw
 * OptionError (which the HTTP layer turns into a 400).
 *
 * @module dsh-water-check/options
 */

/** Human-facing option error with a stable code. */
export class OptionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OptionError'
    this.code = code
  }
}

export const TTL_DEFAULTS = Object.freeze({
  points: [60, 300, 900],
  payloadChars: 12_000,
  baseline: true,
  baselineDelay: 5,
  renewal: false,
  renewalProbes: [180, 360],
  maxTokens: 32,
  timeout: 120,
})

export const TTL_LIMITS = Object.freeze({
  points: [1, 12],
  pointSeconds: [5, 86_400],
  payloadChars: [2_000, 100_000],
  timeout: [10, 300],
  renewalProbes: [5, 86_400],
  maxTokens: [8, 256],
})

export const AUDIT_DEFAULTS = Object.freeze({
  inputTypes: ['en', 'zh', 'code', 'json'],
  sizes: [400, 2000, 8000],
  includeOutput: true,
  includeCache: true,
  maxTokens: 16,
  outputMaxTokens: 256,
  timeout: 120,
  claimedMultiplier: 1,
  reference: null,
})

export const AUDIT_LIMITS = Object.freeze({
  inputTypeCount: [1, 4],
  size: [200, 20_000],
  sizeCount: [1, 4],
  timeout: [10, 300],
  maxTokens: [1, 64],
  outputMaxTokens: [16, 2048],
  claimedMultiplier: [0.01, 1000],
})

export const FINGERPRINT_DEFAULTS = Object.freeze({
  includeIdentity: true,
  includeTokenizer: true,
  tokenizerSamples: 3,
  timeout: 120,
  reference: null,
})

export const FINGERPRINT_LIMITS = Object.freeze({
  tokenizerSamples: [1, 5],
  timeout: [10, 300],
})

export const INPUT_TYPES = Object.freeze(['en', 'zh', 'code', 'json'])

/**
 * Parse a number list from an array or a comma/space separated string.
 * @param value - candidate list.
 * @param label - field label for diagnostics.
 * @returns integer list.
 */
function parseIntegerList(value, label) {
  const raw = typeof value === 'string'
    ? value.split(/[\s,，;；]+/u).filter((part) => part.length > 0)
    : Array.isArray(value) ? value : null
  if (raw === null) throw new OptionError('INVALID_OPTION', `${label} 必须是数字数组或逗号分隔字符串`)
  const numbers = raw.map((part) => {
    const number = typeof part === 'number' ? part : Number(String(part).trim())
    if (!Number.isFinite(number) || !Number.isInteger(number)) {
      throw new OptionError('INVALID_OPTION', `${label} 只能包含整数`)
    }
    return number
  })
  return numbers
}

/**
 * Read one integer inside an inclusive range.
 * @param value - candidate.
 * @param min - minimum.
 * @param max - maximum.
 * @param fallback - value used when absent.
 * @param label - field label.
 * @returns integer.
 */
function intInRange(value, min, max, fallback, label) {
  const candidate = value === undefined || value === null || value === '' ? fallback : Number(value)
  if (!Number.isFinite(candidate) || !Number.isInteger(candidate)) {
    throw new OptionError('INVALID_OPTION', `${label} 必须是整数`)
  }
  if (candidate < min || candidate > max) {
    throw new OptionError('INVALID_OPTION', `${label} 必须在 ${min} 到 ${max} 之间`)
  }
  return candidate
}

/**
 * Read a boolean option.
 * @param value - candidate.
 * @param fallback - value used when absent.
 * @param label - field label.
 * @returns boolean.
 */
function boolOption(value, fallback, label) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new OptionError('INVALID_OPTION', `${label} 必须是布尔值`)
  return value
}

/**
 * Normalize the cache-lifetime options.
 * @param input - raw options object.
 * @returns complete, validated options.
 */
export function normalizeTtlOptions(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const points = parseIntegerList(raw.points ?? TTL_DEFAULTS.points, '测试时间点')
  const [minPoints, maxPoints] = TTL_LIMITS.points
  const [minSeconds, maxSeconds] = TTL_LIMITS.pointSeconds
  if (points.length < minPoints || points.length > maxPoints) {
    throw new OptionError('INVALID_OPTION', `测试时间点需要 ${minPoints} 到 ${maxPoints} 个`)
  }
  for (const seconds of points) {
    if (seconds < minSeconds || seconds > maxSeconds) {
      throw new OptionError('INVALID_OPTION', `测试时间点 ${seconds} 必须在 ${minSeconds} 到 ${maxSeconds} 秒之间`)
    }
  }
  const uniquePoints = [...new Set(points)].sort((a, b) => a - b)

  const payloadChars = intInRange(raw.payloadChars, ...TTL_LIMITS.payloadChars, TTL_DEFAULTS.payloadChars, '载荷字符数')
  const timeout = intInRange(raw.timeout, ...TTL_LIMITS.timeout, TTL_DEFAULTS.timeout, '单次超时秒数')
  const maxTokens = intInRange(raw.maxTokens, ...TTL_LIMITS.maxTokens, TTL_DEFAULTS.maxTokens, '输出 token 上限')
  const baseline = boolOption(raw.baseline, TTL_DEFAULTS.baseline, '基线校验')
  const baselineDelay = intInRange(raw.baselineDelay, 1, 120, TTL_DEFAULTS.baselineDelay, '基线延迟秒数')
  const renewal = boolOption(raw.renewal, TTL_DEFAULTS.renewal, '续期验证')

  const renewalRaw = parseIntegerList(raw.renewalProbes ?? TTL_DEFAULTS.renewalProbes, '续期探测时间点')
  if (renewalRaw.length !== 2) throw new OptionError('INVALID_OPTION', '续期探测时间点必须正好两个')
  const [first, second] = renewalRaw
  for (const seconds of [first, second]) {
    const [minRenew, maxRenew] = TTL_LIMITS.renewalProbes
    if (seconds < minRenew || seconds > maxRenew) {
      throw new OptionError('INVALID_OPTION', `续期探测时间点 ${seconds} 必须在 ${minRenew} 到 ${maxRenew} 秒之间`)
    }
  }
  if (second <= first) throw new OptionError('INVALID_OPTION', '续期的第 2 个探测时间必须大于第 1 个')

  return {
    points: uniquePoints,
    payloadChars,
    baseline,
    baselineDelay,
    renewal,
    renewalProbes: [first, second],
    maxTokens,
    timeout,
  }
}

/**
 * Normalize an optional reference channel descriptor.
 * @param raw - candidate `{ provider, model }` or null.
 * @returns `{ provider, model }` or null.
 */
function normalizeReference(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OptionError('INVALID_OPTION', '参考渠道必须是 { provider, model }')
  }
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (provider.length === 0 || model.length === 0) {
    throw new OptionError('INVALID_OPTION', '参考渠道的 provider 与 model 都不能为空')
  }
  return { provider, model }
}

/**
 * Normalize the billing-audit options.
 * @param input - raw options object.
 * @returns complete, validated options.
 */
export function normalizeAuditOptions(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}

  const typesRaw = raw.inputTypes ?? AUDIT_DEFAULTS.inputTypes
  if (!Array.isArray(typesRaw)) throw new OptionError('INVALID_OPTION', '内容类型必须是数组')
  const inputTypes = [...new Set(typesRaw.filter((type) => INPUT_TYPES.includes(type)))]
  const [minTypes, maxTypes] = AUDIT_LIMITS.inputTypeCount
  if (inputTypes.length < minTypes || inputTypes.length > maxTypes) {
    throw new OptionError('INVALID_OPTION', `内容类型需要 ${minTypes} 到 ${maxTypes} 种，可选 ${INPUT_TYPES.join(' / ')}`)
  }

  const sizes = parseIntegerList(raw.sizes ?? AUDIT_DEFAULTS.sizes, '文本长度')
  const [minSize, maxSize] = AUDIT_LIMITS.size
  const [minCount, maxCount] = AUDIT_LIMITS.sizeCount
  if (sizes.length < minCount || sizes.length > maxCount) {
    throw new OptionError('INVALID_OPTION', `文本长度需要 ${minCount} 到 ${maxCount} 档`)
  }
  for (const size of sizes) {
    if (size < minSize || size > maxSize) {
      throw new OptionError('INVALID_OPTION', `文本长度 ${size} 必须在 ${minSize} 到 ${maxSize} 字符之间`)
    }
  }
  const uniqueSizes = [...new Set(sizes)].sort((a, b) => a - b)

  const includeOutput = boolOption(raw.includeOutput, AUDIT_DEFAULTS.includeOutput, '输出核对')
  const includeCache = boolOption(raw.includeCache, AUDIT_DEFAULTS.includeCache, '缓存计费核对')
  const maxTokens = intInRange(raw.maxTokens, ...AUDIT_LIMITS.maxTokens, AUDIT_DEFAULTS.maxTokens, '输入探针输出上限')
  const outputMaxTokens = intInRange(raw.outputMaxTokens, ...AUDIT_LIMITS.outputMaxTokens, AUDIT_DEFAULTS.outputMaxTokens, '输出探针输出上限')
  const timeout = intInRange(raw.timeout, ...AUDIT_LIMITS.timeout, AUDIT_DEFAULTS.timeout, '单次超时秒数')

  const claimedRaw = raw.claimedMultiplier === undefined || raw.claimedMultiplier === null || raw.claimedMultiplier === ''
    ? AUDIT_DEFAULTS.claimedMultiplier
    : Number(raw.claimedMultiplier)
  const [minMultiplier, maxMultiplier] = AUDIT_LIMITS.claimedMultiplier
  if (!Number.isFinite(claimedRaw) || claimedRaw < minMultiplier || claimedRaw > maxMultiplier) {
    throw new OptionError('INVALID_OPTION', `标称倍率必须在 ${minMultiplier} 到 ${maxMultiplier} 之间`)
  }

  const reference = normalizeReference(raw.reference)

  return {
    inputTypes,
    sizes: uniqueSizes,
    includeOutput,
    includeCache,
    maxTokens,
    outputMaxTokens,
    timeout,
    claimedMultiplier: claimedRaw,
    reference,
  }
}

/**
 * Normalize the model-fingerprint options.
 * @param input - raw options object.
 * @returns complete, validated options.
 */
export function normalizeFingerprintOptions(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const includeIdentity = boolOption(raw.includeIdentity, FINGERPRINT_DEFAULTS.includeIdentity, '身份自述探针')
  const includeTokenizer = boolOption(raw.includeTokenizer, FINGERPRINT_DEFAULTS.includeTokenizer, '分词器校准探针')
  if (!includeIdentity && !includeTokenizer) {
    throw new OptionError('INVALID_OPTION', '至少需要启用身份自述或分词器校准之一')
  }
  const timeout = intInRange(raw.timeout, ...FINGERPRINT_LIMITS.timeout, FINGERPRINT_DEFAULTS.timeout, '单次超时秒数')
  const tokenizerSamples = intInRange(raw.tokenizerSamples, ...FINGERPRINT_LIMITS.tokenizerSamples, FINGERPRINT_DEFAULTS.tokenizerSamples, '分词器校准样本数')
  const reference = normalizeReference(raw.reference)
  return {
    includeIdentity,
    includeTokenizer,
    tokenizerSamples,
    timeout,
    reference,
  }
}

/**
 * Pick the reasoning effort a probe should request.
 *
 * Explicit selections win when the model declares them; otherwise an explicit
 * `off` / `none` is preferred (cheapest, and keeps hidden thinking out of the
 * output audit), then the lowest declared effort.
 * @param efforts - declared effort ids, in model order.
 * @param requested - caller selection, or empty for automatic.
 * @returns effort id, or undefined when the model has no reasoning control.
 */
export function pickReasoningEffort(efforts, requested) {
  const list = Array.isArray(efforts) ? efforts.filter((id) => typeof id === 'string' && id.length > 0) : []
  if (list.length === 0) return undefined
  if (typeof requested === 'string' && requested.length > 0) {
    if (list.includes(requested)) return requested
    // A stale selection falls back to the same rule as automatic.
  }
  if (list.includes('off')) return 'off'
  if (list.includes('none')) return 'none'
  return list.find((id) => id !== 'off') ?? list[0]
}
