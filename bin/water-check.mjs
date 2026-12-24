#!/usr/bin/env node
/**
 * Standalone CLI for dsh-water-check (no DSH dependency).
 *
 * Works against any relay exposing an OpenAI Chat Completions, OpenAI Responses
 * (Codex), or Anthropic Messages (Claude Code) endpoint.
 */

import { writeFile } from 'node:fs/promises'
import { analyzeAuditJob, buildAuditProbeItems, executeAuditJob } from '../src/core/audit.mjs'
import { analyzeFingerprintJob, buildFingerprintProbeItems, executeFingerprintJob } from '../src/core/fingerprint.mjs'
import { estimateRemainingSeconds, formatDuration, formatTime, formatTokens } from '../src/core/format.mjs'
import { defaultSleep } from '../src/core/jobs.mjs'
import { normalizeAuditOptions, normalizeFingerprintOptions, normalizeTtlOptions } from '../src/core/options.mjs'
import { randomToken } from '../src/core/payload.mjs'
import { buildAuditReport, buildFingerprintReport, buildTtlReport } from '../src/core/report.mjs'
import { buildTtlPlanItems, executeTtlJob, inferTtlSummary } from '../src/core/ttl.mjs'
import { createHttpCall, normalizeProtocol } from '../src/standalone/transport.mjs'

const HELP = `water-check — 中转站水分检测（缓存寿命 + 计费水分 + 模型指纹）

用法：
  node bin/water-check.mjs ttl          --protocol <p> --base-url <url> --model <m> [选项]
  node bin/water-check.mjs audit        --protocol <p> --base-url <url> --model <m> [选项]
  node bin/water-check.mjs fingerprint  --protocol <p> --base-url <url> --model <m> [选项]

协议（--protocol）：
  openai-completions   多数中转站 / OpenAI 兼容 /chat/completions（默认）
  openai-responses     OpenAI Responses API /responses（Codex 及兼容中转）
  anthropic-messages   Anthropic Messages /v1/messages（Claude Code 及兼容中转）

通用选项：
  --base-url <url>           接口根地址（如 https://relay.example.com/v1）
  --api-key <key>            密钥（不建议写在命令历史里）
  --api-key-env <NAME>       从环境变量读取密钥（默认 WATER_CHECK_API_KEY）
  --no-auth                  不发送 Authorization 头（本地 Ollama 等无鉴权端点）
  --model <name>             模型名
  --reasoning-effort <id>    思考档位（off/low/medium/high/...；默认由中转/模型决定）
  --timeout <seconds>        单次请求超时（默认 120）
  --json <path>              把完整任务与结论写入 JSON 文件
  --help                     显示帮助

TTL 选项（ttl）：
  --points <s1,s2,...>       复测时间点（秒），默认 60,300,900
  --payload-chars <n>        缓存前缀字符数，默认 12000
  --no-baseline              跳过基线命中校验（预热后 5 秒复测）
  --baseline-delay <s>       基线延迟秒数，默认 5
  --renewal                  开启滑动续期验证（同一前缀探测两次）
  --renewal-probes <a,b>     续期探测时间点（相对预热的秒数），默认 180,360

Audit 选项（audit）：
  --types <en,zh,code,json>  输入内容类型，默认 en,zh,code,json
  --sizes <c1,c2,...>        输入长度（字符），默认 400,2000,8000
  --no-output                跳过输出计数探针
  --no-cache                 跳过缓存计费核对
  --max-tokens <n>           输入探针输出上限，默认 16
  --output-max-tokens <n>    数字列表探针输出上限，默认 256
  --claimed-multiplier <x>   站点标称倍率，默认 1（用于换算等效倍率）
  --reference-base-url <url> 参考渠道（官方/可信同模型）根地址，逐条对比输入 token
  --reference-protocol <p>   参考渠道协议（默认与目标相同）
  --reference-model <m>      参考渠道模型名
  --reference-api-key <key> / --reference-api-key-env <NAME>（默认 WATER_CHECK_REFERENCE_API_KEY）

Fingerprint 选项（fingerprint）：
  --no-identity              跳过身份自述探针（模型名 / 开发方）
  --no-tokenizer             跳过分词器校准探针
  --tokenizer-samples <n>    分词器校准样本数，默认 3（1–5），取比值中位数
  --reference-base-url <url> 参考渠道（官方/可信同模型）根地址，逐条对比身份自述与分词器计数
  --reference-protocol <p>   参考渠道协议（默认与目标相同）
  --reference-model <m>      参考渠道模型名
  --reference-api-key <key> / --reference-api-key-env <NAME>（默认 WATER_CHECK_REFERENCE_API_KEY）

退出码：audit 0=未见异常 1=可疑 2=检测到水分 3=无法判定 4=运行失败；
        fingerprint 0=指纹一致 1=可疑 2=指纹不符 3=无法判定 4=运行失败；ttl 0=完成。

示例：
  WATER_CHECK_API_KEY=sk-xxx node bin/water-check.mjs ttl \\
    --protocol openai-completions --base-url https://relay.example.com/v1 \\
    --model deepseek-v4.1-flash --points 60,300,900 --renewal

  WATER_CHECK_API_KEY=sk-xxx node bin/water-check.mjs audit \\
    --protocol openai-responses --base-url https://relay.example.com/v1 --model gpt-6.1-sol \\
    --claimed-multiplier 1.5 --reference-base-url https://api.openai.com/v1 \\
    --reference-model gpt-6.1-sol --reference-api-key-env OPENAI_API_KEY

  WATER_CHECK_API_KEY=sk-relay node bin/water-check.mjs fingerprint \\
    --protocol anthropic-messages --base-url https://relay.example.com --model claude-sonnet-4-5 \\
    --reference-base-url https://api.anthropic.com --reference-model claude-sonnet-4-5 \\
    --reference-api-key-env ANTHROPIC_API_KEY
`

/**
 * Parse argv into flags, accepting `--key=value`, `--key value`, and bare flags.
 * @param argv - process.argv.slice(2).
 * @returns `{ _: string[], ...flags }`.
 */
function parseArgs(argv) {
  const args = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--') {
      args._.push(...argv.slice(index + 1))
      break
    }
    if (!token.startsWith('--')) {
      args._.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq >= 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1)
      continue
    }
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      args[name] = next
      index += 1
    } else {
      args[name] = true
    }
  }
  return args
}

/**
 * Read a number flag.
 * @param value - flag value.
 * @param fallback - default.
 * @param label - field label.
 * @returns number.
 */
function numberArg(value, fallback, label) {
  if (value === undefined || value === true) return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`${label} 必须是数字`)
  return number
}

/**
 * Read a comma-separated numeric list flag.
 * @param value - flag value.
 * @returns string or undefined.
 */
function listArg(value) {
  if (value === undefined || value === true) return undefined
  return String(value)
}

/**
 * Resolve an API key from flag or environment without ever printing it.
 * @param args - parsed flags.
 * @param prefix - `''` or `'reference-'`.
 * @returns key string (possibly empty).
 */
function resolveApiKey(args, prefix = '') {
  const direct = args[`${prefix}api-key`]
  if (typeof direct === 'string' && direct.length > 0) return direct
  const envName = args[`${prefix}api-key-env`]
  if (typeof envName === 'string' && envName.length > 0) {
    const value = process.env[envName]
    if (!value) throw new Error(`环境变量 ${envName} 为空或未设置`)
    return value
  }
  const fallback = prefix === 'reference-' ? 'WATER_CHECK_REFERENCE_API_KEY' : 'WATER_CHECK_API_KEY'
  return process.env[fallback] ?? ''
}

/**
 * Best-effort host label for a URL.
 * @param url - base URL.
 * @returns host or `target`.
 */
function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return 'target'
  }
}

/**
 * Write one progress line to stderr.
 * @param text - message.
 */
function log(text) {
  process.stderr.write(`[${formatTime(Date.now()).slice(11)}] ${text}\n`)
}

/**
 * Render live progress lines for a job exactly once per transition.
 * @returns update callback.
 */
function createAnnouncer() {
  const warmSeen = new Set()
  const probeCounts = new Map()
  const waitSeen = new Set()
  const doneSeen = new Set()
  return (job) => {
    if (job.kind === 'ttl') {
      for (const item of job.items) {
        if (item.warmSummary !== null && !warmSeen.has(item.key)) {
          warmSeen.add(item.key)
          log(`[${item.label}] 预热完成：prompt=${formatTokens(item.warmSummary.promptTotal)} cacheWrite=${formatTokens(item.warmSummary.cacheWriteTokens)}`)
        }
        const count = item.probes.length
        const previous = probeCounts.get(item.key) ?? 0
        if (count > previous) {
          for (let index = previous; index < count; index += 1) {
            const probe = item.probes[index]
            if (probe.ok) {
              log(`[${item.label}] 复测（实际等待 ${formatDuration(probe.actualElapsedSeconds)}）${probe.hit ? '命中' : '未命中'}：cacheRead=${formatTokens(probe.cacheReadTokens)} / prompt=${formatTokens(probe.promptTotal)}`)
            } else {
              log(`[${item.label}] 复测失败：${probe.error?.message ?? '未知错误'}`)
            }
          }
          probeCounts.set(item.key, count)
        }
        if (item.phase === 'waiting' && item.probeAt !== null && item.warmSummary !== null) {
          const key = `${item.key}:${count}`
          if (!waitSeen.has(key)) {
            waitSeen.add(key)
            const eta = estimateRemainingSeconds(job, Date.now())
            const etaText = eta === null ? '' : `，整体预计剩余 ${formatDuration(eta)}`
            log(`[${item.label}] 等待到 ${formatTime(item.probeAt)} 复测（约 ${formatDuration(Math.max(0, (item.probeAt - Date.now()) / 1000))} 后${etaText}）`)
          }
        }
        if (item.phase === 'error' && item.error && !doneSeen.has(`${item.key}:error`)) {
          doneSeen.add(`${item.key}:error`)
          log(`[${item.label}] 失败：${item.error.message}`)
        }
      }
      return
    }
    for (const probe of job.probes) {
      if (probe.result !== null && !doneSeen.has(probe.key)) {
        doneSeen.add(probe.key)
        if (probe.result.ok) {
          log(`[${probe.label}] prompt=${formatTokens(probe.result.promptTotal)} output=${formatTokens(probe.result.outputTokens)} token`)
        } else {
          log(`[${probe.label}] 失败：${probe.error?.message ?? probe.result.error?.message ?? '未知错误'}`)
        }
      }
      if (probe.reference !== null && !doneSeen.has(`${probe.key}:ref`)) {
        doneSeen.add(`${probe.key}:ref`)
        log(`[${probe.label}] 参考渠道 prompt=${formatTokens(probe.reference.promptTotal)} token`)
      }
    }
  }
}

/**
 * Run the CLI.
 * @param argv - arguments.
 * @returns exit code.
 */
async function main(argv) {
  const args = parseArgs(argv)
  if (args.help === true || args._.length === 0 || args._[0] === 'help') {
    process.stdout.write(HELP)
    return args._.length === 0 && args.help !== true ? 1 : 0
  }
  const kind = args._[0]
  if (kind !== 'ttl' && kind !== 'audit' && kind !== 'fingerprint') {
    throw new Error(`未知子命令：${kind}（可选 ttl / audit / fingerprint）`)
  }
  const protocol = normalizeProtocol(typeof args.protocol === 'string' ? args.protocol : 'openai-completions')
  const baseURL = typeof args['base-url'] === 'string' ? args['base-url'] : ''
  const model = typeof args.model === 'string' ? args.model : ''
  if (baseURL.length === 0) throw new Error('缺少 --base-url')
  if (model.length === 0) throw new Error('缺少 --model')
  const noAuth = args['no-auth'] === true
  const apiKey = noAuth ? '' : resolveApiKey(args)
  if (!noAuth && apiKey.length === 0) throw new Error('缺少 API Key：使用 --api-key、--api-key-env 或 WATER_CHECK_API_KEY（无鉴权端点可加 --no-auth）')
  const timeout = numberArg(args.timeout, 120, '--timeout')
  const reasoningEffort = typeof args['reasoning-effort'] === 'string' ? args['reasoning-effort'] : undefined

  let options
  let reference = null
  if (kind === 'ttl') {
    options = normalizeTtlOptions({
      points: listArg(args.points),
      payloadChars: args['payload-chars'] === undefined ? undefined : numberArg(args['payload-chars'], 12_000, '--payload-chars'),
      baseline: args['no-baseline'] !== true,
      baselineDelay: args['baseline-delay'] === undefined ? undefined : numberArg(args['baseline-delay'], 5, '--baseline-delay'),
      renewal: args.renewal === true,
      renewalProbes: listArg(args['renewal-probes']),
      timeout,
    })
  } else {
    const refBase = typeof args['reference-base-url'] === 'string' ? args['reference-base-url'] : ''
    const refModel = typeof args['reference-model'] === 'string' ? args['reference-model'] : ''
    if ((refBase.length > 0) !== (refModel.length > 0)) throw new Error('参考渠道需要同时提供 --reference-base-url 与 --reference-model')
    if (refBase.length > 0) {
      reference = {
        provider: 'reference',
        model: refModel,
        protocol: normalizeProtocol(typeof args['reference-protocol'] === 'string' ? args['reference-protocol'] : protocol),
        baseURL: refBase,
        apiKey: resolveApiKey(args, 'reference-'),
      }
      if (reference.apiKey.length === 0) throw new Error('参考渠道缺少 API Key（--reference-api-key 或 WATER_CHECK_REFERENCE_API_KEY）')
    }
    if (kind === 'audit') {
      options = normalizeAuditOptions({
        inputTypes: listArg(args.types) === undefined ? undefined : String(listArg(args.types)).split(/[\s,]+/u).filter(Boolean),
        sizes: listArg(args.sizes),
        includeOutput: args['no-output'] !== true,
        includeCache: args['no-cache'] !== true,
        maxTokens: args['max-tokens'] === undefined ? undefined : numberArg(args['max-tokens'], 16, '--max-tokens'),
        outputMaxTokens: args['output-max-tokens'] === undefined ? undefined : numberArg(args['output-max-tokens'], 256, '--output-max-tokens'),
        timeout,
        claimedMultiplier: args['claimed-multiplier'] === undefined ? undefined : numberArg(args['claimed-multiplier'], 1, '--claimed-multiplier'),
        reference: reference === null ? null : { provider: reference.provider, model: reference.model },
      })
    } else {
      options = normalizeFingerprintOptions({
        includeIdentity: args['no-identity'] !== true,
        includeTokenizer: args['no-tokenizer'] !== true,
        tokenizerSamples: args['tokenizer-samples'] === undefined ? undefined : numberArg(args['tokenizer-samples'], 3, '--tokenizer-samples'),
        timeout,
        reference: reference === null ? null : { provider: reference.provider, model: reference.model },
      })
    }
  }

  const controller = new AbortController()
  const onSigint = () => {
    log('收到中断信号，正在停止…')
    controller.abort('cancel')
  }
  process.on('SIGINT', onSigint)

  const targetCall = createHttpCall({
    protocol,
    baseURL,
    apiKey,
    model,
    anthropicCache: args['no-anthropic-cache'] !== true,
  })
  const referenceCall = reference === null
    ? null
    : createHttpCall({
        protocol: reference.protocol,
        baseURL: reference.baseURL,
        apiKey: reference.apiKey,
        model: reference.model,
        anthropicCache: args['no-anthropic-cache'] !== true,
      })
  const call = async (request) => {
    if (request.route !== undefined && request.route.provider === 'reference' && referenceCall !== null) {
      return referenceCall({ ...request, route: undefined })
    }
    return targetCall(request)
  }

  const seed = randomToken(6)
  const now = Date.now()
  const job = {
    id: `cli-${now.toString(36)}-${seed}`,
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

  console.error(`water-check ${kind} · ${protocol} · ${job.provider}/${model}`)
  if (kind === 'ttl') {
    const total = job.items.reduce((sum, item) => sum + 1 + item.probeTimes.length, 0)
    const waitSeconds = job.items.reduce((longest, item) => Math.max(longest, ...item.probeTimes), 0)
    console.error(`计划：${job.items.length} 项 / ${total} 次请求；预计等待 ${formatDuration(waitSeconds)}（并行执行，各时间点同时预热）`)
  } else {
    console.error(`计划：${job.probes.length} 个探针${reference === null ? '' : `；参考渠道 ${reference.model} 逐条对比`}`)
  }

  const announce = createAnnouncer()
  const deps = {
    call,
    now: Date.now,
    sleep: defaultSleep,
    signal: controller.signal,
    onUpdate: async () => {
      announce(job)
    },
  }

  if (kind === 'ttl') await executeTtlJob(job, deps)
  else if (kind === 'audit') await executeAuditJob(job, deps)
  else await executeFingerprintJob(job, deps)

  job.finishedAt = Date.now()
  if (controller.signal.aborted) {
    job.status = 'cancelled'
    job.error = { code: 'CANCELLED', message: '已取消' }
    console.error('任务已取消')
    return 130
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

  process.stdout.write(`${job.report}\n`)
  if (typeof args.json === 'string' && args.json.length > 0) {
    await writeFile(args.json, JSON.stringify({ ok: true, job }, null, 2), 'utf8')
    console.error(`已写入 ${args.json}`)
  }
  process.off('SIGINT', onSigint)

  if (kind === 'ttl') return 0
  if (kind === 'fingerprint') {
    switch (job.summary.verdict) {
      case 'match': return 0
      case 'suspicious': return 1
      case 'mismatch': return 2
      default: return 3
    }
  }
  switch (job.summary.verdict) {
    case 'clean': return 0
    case 'suspect': return 1
    case 'inflated': return 2
    default: return 3
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 4
})
