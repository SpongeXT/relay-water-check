/**
 * Deterministic probe payload builders.
 *
 * Every prompt carries a unique nonce derived from the job seed so that a
 * relay's prefix cache never mixes independent probes. The builders are pure:
 * the same seed and parameters reproduce the exact same bytes, which lets a
 * persisted TTL job resume after a host restart without storing prompt text.
 *
 * @module dsh-water-check/payload
 */

import { randomBytes } from 'node:crypto'

const CACHE_FILLER = [
  'The quick brown fox jumps over the lazy dog while the relay keeps a stable prefix in its prompt cache.',
  'A careful operator records every request so the measured cache lifetime can be reproduced later.',
  'Prompt caching rewards a stable beginning and punishes a changing timestamp in the first paragraph.',
  'Each block below is ordinary prose with no secrets so the only variable is how long the cache survives.',
  'When the prefix matches exactly the gateway should report cached input tokens instead of fresh input.',
  'The probe counts what the provider reports and compares it with the bytes that were actually sent.',
  'A long shared prefix makes the cache signal large enough to stand above template overhead noise.',
  'Keep your seatbelt fastened while the cache is expected to be warm and the response is short.',
]

const EN_WORDS = [
  'harbor', 'lantern', 'meadow', 'signal', 'compass', 'willow', 'granite', 'breeze', 'orbit', 'canvas',
  'timber', 'echo', 'pebble', 'cobalt', 'ripple', 'summit', 'velvet', 'anchor', 'quartz', 'harvest',
  'wander', 'shelter', 'candle', 'silver', 'thistle', 'current', 'marble', 'feather', 'orchard', 'beacon',
  'tunnel', 'glimmer', 'copper', 'valley', 'drift', 'junction', 'prairie', 'clover', 'mantle', 'fabric',
  'distant', 'careful', 'steady', 'modest', 'hidden', 'bright', 'narrow', 'gentle', 'frozen', 'golden',
]

const ZH_PHRASES = [
  '清晨的港口起了薄雾，远处的灯塔仍然按固定的节奏闪着光。',
  '检测脚本会在每个时间点发送同一段长前缀，用来观察缓存是否仍然命中。',
  '如果服务端没有返回缓存读取字段，就无法判断缓存究竟保存了多久。',
  '实际输入与输出词元需要和本地参考区间对照，才能发现计费是否有水分。',
  '铁轨旁的梧桐落下一片叶子，风把它推过站台边缘，落在潮湿的石板上。',
  '稳定、可复现的前缀比随机文本更适合作为缓存寿命测试的载荷。',
  '中转站可能把上游的缓存命中折算成未缓存输入，也可能完整透传。',
  '记录每一次请求的字节数、词元数和耗时，才能把结论建立在证据上。',
  '午后的阳光穿过图书馆的玻璃窗，在旧木桌上留下整齐的格子。',
  '当一个时间点仍然命中而下一个时间点已经失效，寿命就落在两者之间。',
  '河流绕过村庄向东流去，岸边的芦苇在傍晚的风里轻轻摇晃。',
  '结论只说测量到的事实：哪些时间点命中，哪些时间点没有命中。',
]

const CODE_NOUNS = [
  'alpha', 'bravo', 'cedar', 'delta', 'ember', 'frost', 'grove', 'haven',
  'ivory', 'juniper', 'kestrel', 'larch', 'maple', 'nectar', 'olive', 'pine',
]

/**
 * Random hex token suitable for a job seed or nonce.
 * @param bytes - random bytes.
 * @returns lowercase hex string.
 */
export function randomToken(bytes = 6) {
  return randomBytes(bytes).toString('hex')
}

/**
 * FNV-1a hash of a string.
 * @param text - input.
 * @returns unsigned 32-bit hash.
 */
function hashString(text) {
  let hash = 2166136261 >>> 0
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/**
 * Seeded PRNG returning floats in [0, 1).
 * @param seed - unsigned integer seed.
 * @returns generator function.
 */
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

/**
 * Build the long shared prefix used for cache-lifetime probes.
 * @param input - `{ chars, nonce }`.
 * @returns prefix text of about `chars` characters.
 */
export function buildCachePayload({ chars = 12_000, nonce = '0' } = {}) {
  const target = Math.max(64, Math.floor(Number(chars) || 0))
  const parts = [`[water-check cache prefix nonce=${nonce}]\n`]
  let length = parts[0].length
  let index = 0
  while (length < target) {
    const sentence = `${CACHE_FILLER[index % CACHE_FILLER.length]} (block ${index + 1})\n`
    parts.push(sentence)
    length += sentence.length
    index += 1
  }
  const text = parts.join('')
  return text.length <= target ? text : text.slice(0, target)
}

/**
 * Wrap a cache prefix with the same short instruction on every request.
 * @param prefix - shared prefix text.
 * @returns full user prompt.
 */
export function buildCachePrompt(prefix) {
  return `${prefix}\nReply with OK only.`
}

/**
 * Generate one input sample of the requested content type.
 * @param input - `{ type, chars, nonce }`.
 * @returns sample text.
 */
export function buildInputSample({ type = 'en', chars = 2_000, nonce = '0' } = {}) {
  const target = Math.max(64, Math.floor(Number(chars) || 0))
  const random = mulberry32(hashString(`${type}:${nonce}`))

  if (type === 'zh') {
    let out = `【检测 ${nonce}】`
    let index = 0
    while (out.length < target) {
      out += ZH_PHRASES[Math.floor(random() * ZH_PHRASES.length)]
      if (index % 3 === 2) out += '\n'
      index += 1
    }
    return out.length <= target ? out : out.slice(0, target)
  }

  if (type === 'code') {
    let out = `// water-check input probe ${nonce}\n`
    let index = 0
    while (out.length < target) {
      const noun = CODE_NOUNS[Math.floor(random() * CODE_NOUNS.length)]
      const a = 10 + Math.floor(random() * 890)
      const b = 10 + Math.floor(random() * 890)
      const variant = index % 5
      let line
      if (variant === 0) line = `const ${noun}_${index} = computeValue(${a}, "${noun}");\n`
      else if (variant === 1) line = `function ${noun}Step_${index}(value) { return value + ${b}; }\n`
      else if (variant === 2) line = `if (${noun}_${index} > ${b}) { total += ${a}; }\n`
      else if (variant === 3) line = `const ${noun}List_${index} = [${a}, ${b}, ${a + b}, ${index}];\n`
      else line = `for (let i = 0; i < ${a % 17 + 3}; i += 1) { sum += ${noun}Step_${index}(i); }\n`
      out += line
      index += 1
    }
    return out.length <= target ? out : out.slice(0, target)
  }

  if (type === 'json') {
    const records = []
    const pushRecord = (index) => {
      records.push({
        id: index,
        label: `${CODE_NOUNS[Math.floor(random() * CODE_NOUNS.length)]}-${index}`,
        score: Math.floor(random() * 1000),
        active: random() > 0.5,
        tags: [CODE_NOUNS[Math.floor(random() * CODE_NOUNS.length)], CODE_NOUNS[Math.floor(random() * CODE_NOUNS.length)]],
      })
    }
    let index = 0
    let text = JSON.stringify({ nonce, records }, null, 1)
    while (text.length < target) {
      pushRecord(index)
      index += 1
      text = JSON.stringify({ nonce, records }, null, 1)
      if (index > 4000) break
    }
    return text
  }

  let out = `Probe ${nonce}. `
  let sentenceWords = 0
  let index = 0
  while (out.length < target) {
    const word = EN_WORDS[Math.floor(random() * EN_WORDS.length)]
    out += word
    sentenceWords += 1
    if (sentenceWords >= 14 + Math.floor(random() * 8)) {
      out += '. '
      sentenceWords = 0
    } else {
      out += ' '
    }
    index += 1
    if (index > 100_000) break
  }
  return out.length <= target ? out : out.slice(0, target)
}

/**
 * Prompt for the short-output probe.
 * @param nonce - unique nonce.
 * @returns prompt text.
 */
export function buildShortOutputPrompt(nonce) {
  return `Task ${nonce}: reply with exactly "OK" and nothing else.`
}

/**
 * Prompt for the list-output probe.
 * @param nonce - unique nonce.
 * @returns prompt text.
 */
export function buildListOutputPrompt(nonce) {
  return `Task ${nonce}: output the integers from 1 to 120 in order, separated by commas and spaces. Output only the list and nothing else.`
}

/**
 * Prompt for a model identity self-report probe.
 * @param nonce - unique nonce.
 * @param subtype - `self` asks for the model name, `maker` for the company.
 * @returns prompt text.
 */
export function buildIdentityPrompt(nonce, subtype = 'self') {
  if (subtype === 'maker') {
    return `Task ${nonce}: Which company created you? Reply with only the company name and nothing else.`
  }
  return `Task ${nonce}: Which AI model are you? Reply with only your model name and version, nothing else.`
}

/**
 * Deterministic mixed-script calibration text for tokenizer fingerprinting.
 * Combines Chinese prose, English words, code and numbers so different
 * tokenizers diverge on the same input.
 * @param input - `{ chars, nonce }`.
 * @returns sample text of about `chars` characters.
 */
export function buildTokenizerSample({ chars = 1_200, nonce = '0' } = {}) {
  const target = Math.max(200, Math.floor(Number(chars) || 0))
  const random = mulberry32(hashString(`tokenizer:${nonce}`))
  const parts = [`[water-check tokenizer probe nonce=${nonce}]\n`]
  let length = parts[0].length
  let index = 0
  while (length < target) {
    const mode = index % 4
    let piece
    if (mode === 0) {
      piece = `${ZH_PHRASES[Math.floor(random() * ZH_PHRASES.length)]}\n`
    } else if (mode === 1) {
      const words = []
      for (let count = 0; count < 8; count += 1) words.push(EN_WORDS[Math.floor(random() * EN_WORDS.length)])
      piece = `${words.join(' ')}.\n`
    } else if (mode === 2) {
      const noun = CODE_NOUNS[Math.floor(random() * CODE_NOUNS.length)]
      const a = 10 + Math.floor(random() * 890)
      const b = 10 + Math.floor(random() * 890)
      piece = `const ${noun}_${index} = computeValue(${a}, "${noun}"); // ${b}\n`
    } else {
      const numbers = []
      for (let count = 0; count < 6; count += 1) numbers.push(Math.floor(random() * 1_000_000))
      piece = `${numbers.join(', ')}\n`
    }
    parts.push(piece)
    length += piece.length
    index += 1
  }
  const text = parts.join('')
  return text.length <= target ? text : text.slice(0, target)
}
