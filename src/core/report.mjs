/**
 * Plain-text reports for finished TTL and audit jobs. The same report is shown
 * in the DSH page, printed by the standalone CLI, and stored with the job.
 *
 * @module dsh-water-check/report
 */

import { formatDuration, formatPercent, formatRatio, formatTime, formatTokens } from './format.mjs'
import { familyLabel } from './fingerprint.mjs'
import { describePointRow } from './ttl.mjs'

/**
 * Label a route with its display name and id.
 * @param name - display name.
 * @param id - route id.
 * @returns text.
 */
function routeLabel(name, id) {
  return name && name !== id ? `${name}（${id}）` : id
}

/**
 * Build the TTL probe text report.
 * @param job - finished TTL job.
 * @param summary - result of inferTtlSummary.
 * @returns report text.
 */
export function buildTtlReport(job, summary) {
  const lines = []
  lines.push('中转站水分检测 · 缓存寿命探测')
  lines.push(`检测时间：${formatTime(summary.generatedAt)}`)
  lines.push(`渠道：${routeLabel(job.providerName, job.provider)} / 模型：${routeLabel(job.modelName, job.model)}`)
  if (typeof job.reasoning === 'string' && job.reasoning.length > 0) lines.push(`思考档位：${job.reasoning}`)
  lines.push(`载荷：${formatTokens(job.options.payloadChars)} 字符前缀；每个时间点使用独立随机前缀`)
  lines.push('')
  lines.push(`结论：${summary.conclusion.headline}`)
  lines.push(`说明：${summary.conclusion.detail}`)
  lines.push('')

  if (summary.baseline === null) {
    lines.push('基线校验：未启用')
  } else {
    const probe = summary.baseline.probe
    const detail = probe?.ok
      ? `${summary.baseline.hit ? '命中' : '未命中'}（cacheRead ${formatTokens(probe.cacheReadTokens)} / prompt ${formatTokens(probe.promptTotal)}，${formatPercent(probe.hitRatio)}）`
      : `失败（${probe?.error?.message ?? summary.baseline.probe?.error?.message ?? '未知错误'}）`
    lines.push(`基线校验（预热后 ${formatDuration(summary.baseline.delaySeconds)}）：${detail}`)
  }

  lines.push('')
  lines.push('时间点结果：')
  if (summary.points.length === 0) {
    lines.push('  （未设置时间点）')
  } else {
    for (const row of summary.points) lines.push(`  - ${describePointRow(row)}`)
  }

  if (summary.renewal !== null) {
    lines.push('')
    lines.push(`续期验证：${summary.renewal.headline}`)
    lines.push(`  ${summary.renewal.detail}`)
    for (const probe of summary.renewal.probes) {
      lines.push(`  - 计划 ${formatDuration(probe.plannedSeconds)}：${probe.ok ? (probe.hit ? '命中' : '未命中') : `失败（${probe.error?.message ?? '未知错误'}）`}（cacheRead ${formatTokens(probe.cacheReadTokens)} / prompt ${formatTokens(probe.promptTotal)}）`)
    }
  }

  lines.push('')
  lines.push(`统计：${summary.stats.requests} 次请求；prompt ${formatTokens(summary.stats.promptTokens)} tokens（cacheRead ${formatTokens(summary.stats.cacheReadTokens)}，cacheWrite ${formatTokens(summary.stats.cacheWriteTokens)}），输出 ${formatTokens(summary.stats.outputTokens)} tokens；耗时 ${formatDuration(summary.stats.durationSeconds)}`)
  lines.push('')
  lines.push('口径：命中 = cacheReadTokens ≥ prompt 的 20% 或 ≥ 预热 prompt 的 50%；缓存寿命落在「最后一次命中」与「其后最早一次未命中」之间。结果受上游负载、LRU 淘汰与路由切换影响，属于实测观察而非服务承诺。')
  return lines.join('\n')
}

/**
 * Build the audit text report.
 * @param job - finished audit job.
 * @param analysis - result of analyzeAuditJob.
 * @returns report text.
 */
export function buildAuditReport(job, analysis) {
  const lines = []
  lines.push('中转站水分检测 · 计费水分审计')
  lines.push(`检测时间：${formatTime(analysis.generatedAt)}`)
  lines.push(`目标渠道：${routeLabel(job.providerName, job.provider)} / 模型：${routeLabel(job.modelName, job.model)}`)
  if (job.options.reference !== null) {
    lines.push(`参考渠道：${job.options.reference.provider} / ${job.options.reference.model}（仅对比输入 token 计数）`)
  } else {
    lines.push('参考渠道：未设置（使用本地参考区间；建议配置同模型官方/可信渠道做逐条对比）')
  }
  if (typeof job.reasoning === 'string' && job.reasoning.length > 0) lines.push(`思考档位：${job.reasoning}`)
  lines.push(`标称倍率：${job.options.claimedMultiplier}×`)
  lines.push('')
  lines.push(`结论：[${analysis.verdict}] ${analysis.headline}`)
  lines.push('')
  lines.push('发现：')
  const labels = { critical: '严重', warn: '可疑', info: '提示', ok: '正常' }
  for (const finding of analysis.findings) {
    lines.push(`  - [${labels[finding.severity] ?? finding.severity}] ${finding.title}`)
    lines.push(`    ${finding.detail}`)
  }

  const inputRows = analysis.rows.filter((row) => row.kind === 'input')
  if (inputRows.length > 0) {
    lines.push('')
    lines.push('输入探针：')
    lines.push('  探针 | 字符 | 上报 prompt（未缓存+缓存读+缓存写） | 参考区间 | 上报/期望 | 参考渠道 | 判定')
    for (const row of inputRows) {
      if (row.status !== 'ok') {
        lines.push(`  ${row.label} | ${row.chars ?? '—'} | ${row.status === 'no-usage' ? '无 usage' : `失败：${row.error?.message ?? '未知错误'}`}`)
        continue
      }
      const reported = `${formatTokens(row.reported.promptTotal)}（${formatTokens(row.reported.inputTokens)}+${formatTokens(row.reported.cacheReadTokens)}+${formatTokens(row.reported.cacheWriteTokens)}）`
      const band = `${formatTokens(row.estimate.low)}–${formatTokens(row.estimate.high)}（期望 ${formatTokens(row.estimate.expected)}）`
      const ref = row.reference === null ? '—' : `${formatRatio(row.reference.ratio)}`
      const verdict = row.flags.length > 0 ? row.flags.join(',') : 'ok'
      lines.push(`  ${row.label} | ${row.chars} | ${reported} | ${band} | ${formatRatio(row.ratio)} | ${ref} | ${verdict}`)
    }
  }

  const outputRows = analysis.rows.filter((row) => row.kind === 'output')
  if (outputRows.length > 0) {
    lines.push('')
    lines.push('输出探针：')
    lines.push('  探针 | 上报 output | max_tokens | 实际内容（正文+思考） | 参考区间 | 判定')
    for (const row of outputRows) {
      if (row.status !== 'ok') {
        lines.push(`  ${row.label} | ${row.status === 'no-usage' ? '无 usage' : `失败：${row.error?.message ?? '未知错误'}`}`)
        continue
      }
      const content = `${row.content.chars} 字 / ${row.content.bytes} 字节（正文 ${row.content.textChars} + 思考 ${row.content.reasoningChars}）`
      const verdict = row.flags.length > 0 ? row.flags.join(',') : 'ok'
      lines.push(`  ${row.label} | ${formatTokens(row.reported.outputTokens)} | ${row.maxTokens} | ${content} | ${formatTokens(row.estimate.low)}–${formatTokens(row.estimate.high)} | ${verdict}`)
    }
  }

  if (analysis.cacheCheck !== null) {
    const check = analysis.cacheCheck
    lines.push('')
    lines.push('缓存计费核对：')
    if (check.status === 'ok' || check.status === 'double-charge' || check.status === 'partial-charge' || check.status === 'no-hit') {
      lines.push(`  首次 prompt ${formatTokens(check.warmTotal)}；复测 prompt ${formatTokens(check.hitTotal)}（${formatRatio(check.inflation)}）；cacheRead ${formatTokens(check.cacheRead)}（${formatPercent(check.hitRatio)}）；未缓存 ${formatTokens(check.uncached)}`)
      lines.push(`  判定：${check.status}${check.status === 'ok' ? '（命中计费自洽）' : ''}`)
    } else {
      lines.push(`  未完成：${check.warmError?.message ?? check.hitError?.message ?? '渠道未返回 usage'}`)
    }
  }

  if (analysis.effectiveMultiplier !== null) {
    const eff = analysis.effectiveMultiplier
    lines.push('')
    lines.push('倍率估算：')
    lines.push(`  输入计费膨胀（${eff.source === 'reference' ? '参考渠道实测' : '本地参考区间估算'}）：${formatRatio(eff.inputInflation)}（范围 ${formatRatio(eff.min / eff.claimed)}–${formatRatio(eff.max / eff.claimed)}）`)
    lines.push(`  标称倍率 ${eff.claimed}× → 等效倍率约 ${formatRatio(eff.effective)}（区间 ${formatRatio(eff.min)}–${formatRatio(eff.max)}）`)
    lines.push('  说明：等效倍率 = 标称倍率 × 输入计费膨胀；未计入输出/缓存价格差异，面板自报倍率仍需与余额扣费对照。')
  }

  lines.push('')
  lines.push(`统计：${analysis.stats.requests} 次请求（含参考渠道）；prompt ${formatTokens(analysis.stats.promptTokens)} tokens，输出 ${formatTokens(analysis.stats.outputTokens)} tokens；耗时 ${formatDuration(analysis.stats.durationSeconds)}`)
  lines.push('')
  lines.push('口径：hardMax = 文本 UTF-8 字节数 + 模板开销（物理上限）；参考区间为常见 BPE 分词器的宽区间；有参考渠道时以同一文本在参考渠道的实际计数为准。')
  return lines.join('\n')
}

/**
 * Build the model-fingerprint text report.
 * @param job - finished fingerprint job.
 * @param analysis - result of analyzeFingerprintJob.
 * @returns report text.
 */
export function buildFingerprintReport(job, analysis) {
  const lines = []
  lines.push('中转站水分检测 · 模型指纹检测')
  lines.push(`检测时间：${formatTime(analysis.generatedAt)}`)
  lines.push(`目标渠道：${routeLabel(job.providerName, job.provider)} / 模型：${routeLabel(job.modelName, job.model)}`)
  if (job.options.reference !== null) {
    lines.push(`参考渠道：${job.options.reference.provider} / ${job.options.reference.model}（逐条对比身份自述与分词器计数）`)
  } else {
    lines.push('参考渠道：未设置（仅凭响应元数据与身份自述判断；建议配置同模型官方/可信渠道做分词器对比）')
  }
  if (typeof job.reasoning === 'string' && job.reasoning.length > 0) lines.push(`思考档位：${job.reasoning}`)
  lines.push(`标称模型家族：${familyLabel(analysis.claimedFamily)}`)
  lines.push('')
  lines.push(`结论：[${analysis.verdict}] ${analysis.headline}`)
  lines.push('')
  lines.push('发现：')
  const labels = { critical: '严重', warn: '可疑', info: '提示', ok: '正常' }
  for (const finding of analysis.findings) {
    lines.push(`  - [${labels[finding.severity] ?? finding.severity}] ${finding.title}`)
    lines.push(`    ${finding.detail}`)
  }

  const identityRows = analysis.rows.filter((row) => row.kind === 'identity')
  if (identityRows.length > 0) {
    lines.push('')
    lines.push('身份自述：')
    lines.push('  探针 | 回复 | 识别家族 | 参考渠道回复 | 判定')
    for (const row of identityRows) {
      if (row.status !== 'ok') {
        lines.push(`  ${row.label} | 失败：${row.error?.message ?? '未知错误'}`)
        continue
      }
      const ref = row.reference === null
        ? '—'
        : `${row.reference.text || '（空）'}（${familyLabel(row.reference.family)}）`
      const verdict = row.flags.length > 0 ? row.flags.join(',') : 'ok'
      lines.push(`  ${row.label} | ${row.text || '（空）'} | ${familyLabel(row.family)} | ${ref} | ${verdict}`)
    }
  }

  const tokenizer = analysis.tokenizer
  if (tokenizer !== null) {
    lines.push('')
    lines.push('分词器校准：')
    if (tokenizer.baseline !== null) {
      const baseRef = tokenizer.baseline.reference === null ? '—' : formatTokens(tokenizer.baseline.reference.promptTotal)
      lines.push(`  基线（短提示） | 目标 prompt ${tokenizer.baseline.reported === null ? '—' : formatTokens(tokenizer.baseline.reported.promptTotal)} | 参考渠道 ${baseRef}`)
    }
    for (const sample of tokenizer.samples) {
      if (sample.status !== 'ok') {
        lines.push(`  ${sample.label} | ${sample.status === 'no-usage' ? '无 usage' : '失败'}`)
        continue
      }
      const band = `${formatTokens(sample.estimate.low)}–${formatTokens(sample.estimate.high)}（期望 ${formatTokens(sample.estimate.expected)}）`
      const ref = sample.reference === null
        ? '—'
        : `${formatTokens(sample.reference.promptTotal)}（${formatRatio(sample.reference.ratio)}）`
      const adjusted = sample.adjusted === null
        ? '—'
        : `${formatTokens(sample.adjusted.target)}${sample.adjusted.ref === null ? '' : ` / ${formatTokens(sample.adjusted.ref)}（${formatRatio(sample.ratio)}）`}`
      const verdict = sample.flags.length > 0 ? sample.flags.join(',') : 'ok'
      lines.push(`  ${sample.label} | ${sample.chars} 字符 / ${formatTokens(sample.bytes)} 字节 | 上报 prompt ${formatTokens(sample.reported.promptTotal)} | 参考区间 ${band} | 上报/期望 ${formatRatio(sample.estimateRatio)} | 扣除基线后 目标/参考 ${adjusted} | 参考渠道 ${ref} | 判定 ${verdict}`)
    }
    if (tokenizer.medianRatio !== null) {
      lines.push(`  汇总：比值中位数 ${formatRatio(tokenizer.medianRatio)}${tokenizer.spread === null ? '' : `，样本波动 ${formatRatio(tokenizer.spread)}`}`)
    } else if (tokenizer.medianEstimateRatio !== null) {
      lines.push(`  汇总：计数/期望中位数 ${formatRatio(tokenizer.medianEstimateRatio)}${tokenizer.spread === null ? '' : `，样本波动 ${formatRatio(tokenizer.spread)}`}`)
    }
  }

  const envelope = analysis.envelope
  lines.push('')
  lines.push('响应元数据：')
  lines.push(`  响应 model：${envelope.responseModel ?? '—'}；响应 id：${envelope.responseId ?? '—'}；system_fingerprint：${envelope.systemFingerprint ?? '—'}；usage 风格：${envelope.usageStyle ?? '—'}；协议：${envelope.protocol ?? '—'}`)

  lines.push('')
  lines.push(`统计：${analysis.stats.requests} 次请求（含参考渠道）；prompt ${formatTokens(analysis.stats.promptTokens)} tokens，输出 ${formatTokens(analysis.stats.outputTokens)} tokens；耗时 ${formatDuration(analysis.stats.durationSeconds)}`)
  lines.push('')
  lines.push('口径：响应 model 字段与请求不一致、或同一段校准文本在目标/参考渠道的分词计数（扣除基线开销后取多样本中位数）相差超过 15%，判定为指纹不符；身份自述受系统提示与幻觉影响，只作可疑项，不单独定罪。')
  return lines.join('\n')
}
