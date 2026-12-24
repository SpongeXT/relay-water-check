/**
 * Native dsh-go surface for the water-check plugin.
 *
 * The web UI talks to the host HTTP routes; inside the dsh-go app the same
 * job manager is exposed as a native panel (`dshGo` manifest) plus a composer
 * strip showing the current/last verdict. All views are plain JSON built from
 * the fixed component catalog; the host validates every submitted form again.
 *
 * @module dsh-water-check/dshgo
 */

import { buildCatalog, firstRoute, resolveEfforts } from './catalog.mjs'
import { estimateRemainingSeconds, formatDuration, formatTime } from './format.mjs'
import { pickReasoningEffort } from './options.mjs'

export const PANEL_ID = 'water-check'
export const STRIP_ID = 'water-status'

const MAX_COMPONENT_OPTIONS = 24
const MAX_STRIP_CHARS = 24
const MAX_REPORT_CHARS = 8000
const MAX_REPORT_BYTES = 24_000

const FORM_KEYS = new Set([
  'provider',
  'model',
  'kind',
  'points',
  'renewal',
  'claimedMultiplier',
  'sizes',
  'inputTypes',
  'includeOutput',
  'includeCache',
  'includeIdentity',
  'includeTokenizer',
  'tokenizerSamples',
])

const AUDIT_TYPES = ['en', 'zh', 'code', 'json']

/**
 * Short kind label used in status lines and history rows.
 * @param kind - job kind.
 * @returns label.
 */
function kindName(kind) {
  if (kind === 'ttl') return 'TTL'
  if (kind === 'audit') return '审计'
  return '指纹'
}

/**
 * Create a fresh form state with the engine defaults.
 * @returns form state.
 */
export function defaultFormState() {
  return {
    provider: '',
    model: '',
    kind: 'ttl',
    points: '60,300,900',
    renewal: false,
    claimedMultiplier: 1,
    sizes: '400,2000,8000',
    inputTypes: [...AUDIT_TYPES],
    includeOutput: true,
    includeCache: true,
    includeIdentity: true,
    includeTokenizer: true,
    tokenizerSamples: 3,
  }
}

/**
 * Clip a string by Unicode code points.
 * @param value - input string.
 * @param limit - maximum code points.
 * @returns clipped string.
 */
export function clipChars(value, limit = MAX_STRIP_CHARS) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  return `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`
}

/**
 * Clip report text to the codeBlock/data budgets.
 * @param report - full report text.
 * @returns bounded report text.
 */
export function clipReport(report) {
  if (typeof report !== 'string' || report.length === 0) return ''
  let chars = Array.from(report)
  if (chars.length > MAX_REPORT_CHARS) {
    chars = chars.slice(0, MAX_REPORT_CHARS - 1)
    chars.push('…')
  }
  let text = chars.join('')
  while (Buffer.byteLength(text, 'utf8') > MAX_REPORT_BYTES && chars.length > 0) {
    chars = chars.slice(0, Math.floor(chars.length * 0.9))
    text = chars.length > 0 ? `${chars.join('')}…` : ''
  }
  return text
}

/**
 * Whether the app capabilities advertise a component.
 * @param caps - dsh-go capability object.
 * @param name - component name.
 * @returns true when supported.
 */
export function hasComponent(caps, name) {
  return Array.isArray(caps?.components) && caps.components.includes(name)
}

/**
 * Pick the app language.
 * @param caps - capability object or locale string.
 * @returns true for Chinese.
 */
function isChinese(caps) {
  const locale = typeof caps === 'string' ? caps : caps?.locale
  return typeof locale === 'string' && /^zh\b|^zh[-_]/i.test(locale)
}

/**
 * Localize one string.
 * @param zh - Chinese text.
 * @param en - English text.
 * @returns chosen text.
 */
function loc(zh, en, caps) {
  return isChinese(caps) ? zh : en
}

/**
 * Pick the job currently shown in the panel.
 * @param manager - job manager.
 * @param state - panel state.
 * @returns selected job or null.
 */
export function resolveSelectedJob(manager, state) {
  if (typeof state.selectedJobId === 'string' && state.selectedJobId.length > 0) {
    const explicit = manager.get(state.selectedJobId)
    if (explicit !== undefined) return explicit
  }
  if (typeof manager.activeId === 'string' && manager.activeId.length > 0) {
    const active = manager.get(manager.activeId)
    if (active !== undefined) return active
  }
  const list = manager.list()
  if (list.length === 0) return null
  const latest = manager.get(list[0].id)
  return latest ?? null
}

/**
 * Progress counts for a job.
 * @param job - job object.
 * @returns percent and "done/total" text.
 */
export function jobProgress(job) {
  if (job === null || job === undefined) return { percent: 0, text: '' }
  if (job.kind === 'ttl') {
    const items = Array.isArray(job.items) ? job.items : []
    const done = items.filter((item) => item.phase === 'done' || item.phase === 'error').length
    return {
      percent: items.length === 0 ? 0 : Math.round((done / items.length) * 100),
      text: `${done}/${items.length}`,
    }
  }
  const probes = Array.isArray(job.probes) ? job.probes : []
  const done = probes.filter((probe) => probe.phase === 'done' || probe.phase === 'error').length
  return {
    percent: probes.length === 0 ? 0 : Math.round((done / probes.length) * 100),
    text: `${done}/${probes.length}`,
  }
}

/**
 * Verdict text for a job.
 * @param job - job object.
 * @returns headline or empty when still running.
 */
export function jobHeadline(job) {
  if (job === null || job === undefined) return ''
  if (job.status === 'running') return ''
  if (job.status === 'error') return job.error?.message ?? '检测失败'
  if (job.status === 'cancelled') return '任务已取消'
  if (job.status === 'interrupted') return '任务已中断'
  if (job.status === 'pending') return '等待运行'
  if (job.kind === 'ttl') return job.summary?.conclusion?.headline ?? ''
  return job.summary?.headline ?? ''
}

/**
 * Short human status label.
 * @param status - job status.
 * @returns label.
 */
export function statusLabel(status) {
  const labels = {
    running: '运行中',
    done: '已完成',
    error: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
    pending: '等待中',
  }
  return labels[status] ?? status ?? '未知'
}

/**
 * Tone for a job's verdict.
 * @param job - job object.
 * @returns ui tone name.
 */
export function toneForJob(job) {
  if (job === null || job === undefined) return 'muted'
  if (job.status === 'running') return 'info'
  if (job.status === 'error' || job.status === 'interrupted') return 'bad'
  if (job.status === 'cancelled') return 'muted'
  if (job.kind === 'ttl') {
    const code = job.summary?.conclusion?.code
    if (code === 'at-least' || code === 'bracket') return 'good'
    if (code === 'short-lived' || code === 'jitter' || code === 'unobservable') return 'warn'
    return 'muted'
  }
  const verdict = job.summary?.verdict
  if (verdict === 'clean' || verdict === 'match') return 'good'
  if (verdict === 'suspect' || verdict === 'suspicious') return 'warn'
  if (verdict === 'inflated' || verdict === 'mismatch') return 'bad'
  return 'muted'
}

/**
 * Build the bound data snapshot for a panel.
 * @param manager - job manager.
 * @param state - panel state.
 * @returns data object.
 */
export function buildSnapshot(manager, state) {
  const activeId = manager.activeId
  const active = typeof activeId === 'string' ? manager.get(activeId) : undefined
  const selected = resolveSelectedJob(manager, state)
  let statusLine
  let headline
  let progress
  let progressText
  let running = false

  if (active?.status === 'running') {
    running = true
    const counts = jobProgress(active)
    const kind = kindName(active.kind)
    const eta = estimateRemainingSeconds(active, Date.now())
    const etaText = eta === null ? '' : ` · 预计剩余 ${formatDuration(eta)}`
    statusLine = `运行中 · ${kind} ${counts.text}${etaText} · ${active.providerName} / ${active.modelName}`
    headline = '正在检测…'
    progress = counts.percent
    progressText = `${kind} ${counts.text}${etaText}`
  } else if (selected !== null) {
    const kind = kindName(selected.kind)
    statusLine = `${kind} · ${statusLabel(selected.status)} · ${selected.providerName} / ${selected.modelName}`
    headline = jobHeadline(selected) || '—'
    progress = 100
    progressText = statusLabel(selected.status)
  } else {
    statusLine = '暂无检测任务'
    headline = '—'
    progress = 0
    progressText = ''
  }

  return {
    form: { ...state.form, inputTypes: [...state.form.inputTypes] },
    statusLine: clipChars(statusLine, 200),
    headline: clipChars(headline, 300),
    progress,
    progressText: clipChars(progressText, 100),
    running,
    selectedId: selected?.id ?? null,
    report: clipReport(selected?.report ?? ''),
    errorNotice: clipChars((state.errorNotice ?? '').trim(), 500),
  }
}

/**
 * Build the composer strip payload.
 * @param manager - job manager.
 * @param fallbackText - static fallback.
 * @returns strip emit payload.
 */
export function buildStripData(manager, fallbackText = '水分检测') {
  const activeId = manager.activeId
  const active = typeof activeId === 'string' ? manager.get(activeId) : undefined
  if (active?.status === 'running') {
    const counts = jobProgress(active)
    const kind = kindName(active.kind)
    return { text: clipChars(`${kind} ${counts.text}`, MAX_STRIP_CHARS), icon: 'chart', tone: 'info' }
  }
  const list = manager.list()
  if (list.length === 0) return { text: clipChars(fallbackText, MAX_STRIP_CHARS), icon: 'chart', tone: 'muted' }
  const latest = manager.get(list[0].id)
  if (latest === undefined) return { text: clipChars(fallbackText, MAX_STRIP_CHARS), icon: 'chart', tone: 'muted' }
  const headline = jobHeadline(latest)
  const text = headline.length > 0
    ? clipChars(headline, MAX_STRIP_CHARS)
    : clipChars(`${kindName(latest.kind)} ${statusLabel(latest.status)}`, MAX_STRIP_CHARS)
  return { text, icon: 'chart', tone: toneForJob(latest) }
}

/**
 * Coerce one submitted form value.
 * @param key - field name.
 * @param value - raw value from the app.
 * @returns normalized value.
 */
function coerceField(key, value) {
  if (key === 'renewal' || key === 'includeOutput' || key === 'includeCache' || key === 'includeIdentity' || key === 'includeTokenizer') {
    return value === true || value === 'true'
  }
  if (key === 'inputTypes') return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
  if (key === 'tokenizerSamples') return value === null || value === '' ? 3 : Number(value)
  if (key === 'claimedMultiplier') return value === null || value === '' ? NaN : Number(value)
  if (key === 'kind') return value === 'audit' || value === 'fingerprint' ? value : value === 'ttl' ? 'ttl' : String(value ?? 'ttl')
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
}

/**
 * Merge submitted form values into the existing state.
 * @param state - panel state.
 * @param values - `{ 'data.form.*': value }` map.
 * @returns merged form state.
 */
export function mergeFormValues(state, values) {
  const next = { ...state.form, inputTypes: [...state.form.inputTypes] }
  if (values && typeof values === 'object') {
    for (const key of FORM_KEYS) {
      const raw = values[`data.form.${key}`]
      if (raw !== undefined) next[key] = coerceField(key, raw)
    }
  }
  return next
}

/**
 * Start a job from the current form state.
 * @param ctx - host context.
 * @param manager - job manager.
 * @param state - panel state.
 * @param forcedKind - optional kind override for quick actions.
 * @returns started job.
 */
async function startJob(ctx, manager, state, forcedKind) {
  const kind = forcedKind ?? state.form.kind
  const provider = String(state.form.provider ?? '').trim()
  const model = String(state.form.model ?? '').trim()
  if (kind !== 'ttl' && kind !== 'audit' && kind !== 'fingerprint') throw new Error('检测类型必须是 ttl、audit 或 fingerprint')
  if (provider.length === 0 || model.length === 0) throw new Error('请选择渠道和模型')
  const entry = ctx.llm.listProviders().find((item) => item.id === provider)
  if (entry === undefined) throw new Error(`未找到渠道 ${provider}`)
  if (typeof ctx.llm.listModels === 'function') {
    let models = []
    try {
      models = await ctx.llm.listModels(provider)
    } catch (error) {
      throw new Error(`无法读取渠道 ${provider} 的模型列表：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!Array.isArray(models) || !models.some((item) => item.id === model)) {
      throw new Error(`渠道 ${provider} 下未找到模型 ${model}`)
    }
  }
  const efforts = await resolveEfforts(ctx.llm, provider, model)
  const reasoning = pickReasoningEffort(efforts.map((effort) => effort.id))
  const options = kind === 'ttl'
    ? { points: state.form.points, renewal: state.form.renewal, baseline: true }
    : kind === 'audit'
      ? {
          sizes: state.form.sizes,
          inputTypes: state.form.inputTypes,
          includeOutput: state.form.includeOutput,
          includeCache: state.form.includeCache,
          claimedMultiplier: state.form.claimedMultiplier,
        }
      : {
          includeIdentity: state.form.includeIdentity,
          includeTokenizer: state.form.includeTokenizer,
          tokenizerSamples: state.form.tokenizerSamples,
        }
  return manager.start({
    kind,
    provider,
    model,
    providerName: entry.name ?? provider,
    modelName: model,
    reasoning,
    options,
  })
}

/**
 * Build complete select options, keeping the selected value.
 * @param items - `{ label, value }` options.
 * @param selected - selected value.
 * @returns capped option list.
 */
function capOptions(items, selected) {
  const unique = []
  const seen = new Set()
  for (const item of items) {
    if (typeof item.value !== 'string' || item.value.length === 0 || seen.has(item.value)) continue
    seen.add(item.value)
    unique.push(item)
  }
  let list = unique.slice(0, MAX_COMPONENT_OPTIONS)
  if (selected && !list.some((item) => item.value === selected)) {
    const current = unique.find((item) => item.value === selected)
    if (current) list = [...unique.slice(0, MAX_COMPONENT_OPTIONS - 1), current]
  }
  return list
}

/**
 * Provider options for the panel form.
 * @param catalog - current catalog object.
 * @param selected - selected provider id.
 * @returns options list.
 */
function providerOptions(catalog, selected) {
  return capOptions((catalog.providers ?? [])
    .filter((provider) => Array.isArray(provider.models) && provider.models.length > 0)
    .map((provider) => ({
      label: provider.name && provider.name !== provider.id ? `${provider.name}（${provider.id}）` : provider.id,
      value: provider.id,
    })), selected)
}

/**
 * Model options for the selected provider.
 * @param catalog - current catalog object.
 * @param providerId - selected provider id.
 * @param selected - selected model id.
 * @returns options list.
 */
function modelOptions(catalog, providerId, selected) {
  const provider = (catalog.providers ?? []).find((entry) => entry.id === providerId)
  return capOptions((provider?.models ?? []).map((model) => ({
    label: model.name && model.name !== model.id ? `${model.name}（${model.id}）` : model.id,
    value: model.id,
  })), selected)
}

/**
 * Build the native view for one panel instance.
 * @param manager - job manager.
 * @param state - panel state.
 * @param catalog - catalog snapshot.
 * @param caps - app capability object.
 * @returns view JSON tree.
 */
export function buildPanelView(manager, state, catalog, caps) {
  const activeId = manager.activeId
  const active = typeof activeId === 'string' ? manager.get(activeId) : undefined
  const running = active?.status === 'running'
  const selected = resolveSelectedJob(manager, state)
  const errorNotice = clipChars(state.errorNotice ?? '', 500)

  const needed = ['form', 'select', 'segmented', 'textField', 'number', 'toggle', 'chips', 'tabs', 'keyValue', 'callout', 'actions', 'progress', 'list', 'codeBlock', 'text', 'stack']
  if (!needed.every((name) => hasComponent(caps, name))) {
    return buildFallbackView(manager, state, catalog, caps, { selected, running, errorNotice })
  }

  const children = []
  if (errorNotice.length > 0) children.push({ type: 'callout', tone: 'bad', text: errorNotice })
  children.push({
    type: 'keyValue',
    items: [
      { label: loc('状态', 'Status', caps), value: { $: 'data.statusLine' } },
      { label: loc('结论', 'Result', caps), value: { $: 'data.headline' } },
    ],
  })
  if (running) {
    children.push({
      type: 'progress',
      value: { $: 'data.progress' },
      label: loc('当前进度', 'Progress', caps),
      caption: { $: 'data.progressText' },
      tone: 'info',
    })
  }
  children.push({
    type: 'callout',
    tone: 'warn',
    text: loc(
      '检测会发送真实计费请求；TTL 会等待数分钟。结果受上游负载和缓存节点影响。',
      'Checks send real billable requests; TTL waits several minutes. Results depend on upstream load and cache nodes.',
      caps,
    ),
  })

  const detectChildren = []
  if (!catalog.loaded) {
    detectChildren.push({ type: 'callout', tone: 'info', text: loc('正在加载渠道…', 'Loading providers…', caps) })
  } else if (catalog.error) {
    detectChildren.push({ type: 'callout', tone: 'bad', text: clipChars(catalog.error, 300) })
  } else if (!(catalog.providers ?? []).some((provider) => (provider.models ?? []).length > 0)) {
    detectChildren.push({
      type: 'callout',
      tone: 'warn',
      text: loc('未找到可用渠道/模型，请先在 DSH 中配置模型渠道。', 'No providers or models configured in DSH yet.', caps),
    })
  } else {
    const providers = providerOptions(catalog, state.form.provider)
    const models = modelOptions(catalog, state.form.provider, state.form.model)
    const fields = [
      { type: 'select', label: loc('渠道', 'Provider', caps), bind: 'data.form.provider', options: providers, onChange: 'provider' },
      { type: 'select', label: loc('模型', 'Model', caps), bind: 'data.form.model', options: models, onChange: 'model' },
      {
        type: 'segmented',
        label: loc('类型', 'Kind', caps),
        bind: 'data.form.kind',
        onChange: 'kind',
        options: [
          { label: loc('缓存寿命 TTL', 'Cache TTL', caps), value: 'ttl' },
          { label: loc('计费审计', 'Billing audit', caps), value: 'audit' },
          { label: loc('模型指纹', 'Model fingerprint', caps), value: 'fingerprint' },
        ],
      },
    ]
    if (state.form.kind === 'ttl') {
      fields.push(
        {
          type: 'textField',
          label: loc('时间点（秒，逗号分隔）', 'Points (seconds, comma)', caps),
          bind: 'data.form.points',
          placeholder: '60,300,900',
          maxLength: 100,
          required: true,
          onChange: 'field',
        },
        {
          type: 'toggle',
          label: loc('滑动续期验证', 'Renewal check', caps),
          bind: 'data.form.renewal',
          onChange: 'field',
        },
      )
    } else if (state.form.kind === 'fingerprint') {
      fields.push(
        {
          type: 'toggle',
          label: loc('身份自述探针', 'Identity probes', caps),
          bind: 'data.form.includeIdentity',
          onChange: 'field',
        },
        {
          type: 'toggle',
          label: loc('分词器校准探针', 'Tokenizer calibration', caps),
          bind: 'data.form.includeTokenizer',
          onChange: 'field',
        },
        {
          type: 'number',
          label: loc('分词器样本数（1–5）', 'Tokenizer samples (1–5)', caps),
          bind: 'data.form.tokenizerSamples',
          min: 1,
          max: 5,
          onChange: 'field',
        },
      )
    } else {
      fields.push(
        {
          type: 'number',
          label: loc('标称倍率', 'Claimed multiplier', caps),
          bind: 'data.form.claimedMultiplier',
          min: 0.01,
          max: 1000,
          onChange: 'field',
        },
        {
          type: 'textField',
          label: loc('长度档位（字符，逗号分隔）', 'Sizes (chars, comma)', caps),
          bind: 'data.form.sizes',
          placeholder: '400,2000,8000',
          maxLength: 100,
          required: true,
          onChange: 'field',
        },
        {
          type: 'chips',
          label: loc('内容类型', 'Content types', caps),
          bind: 'data.form.inputTypes',
          multi: true,
          onChange: 'field',
          options: [
            { label: loc('英文', 'English', caps), value: 'en' },
            { label: loc('中文', 'Chinese', caps), value: 'zh' },
            { label: loc('代码', 'Code', caps), value: 'code' },
            { label: 'JSON', value: 'json' },
          ],
        },
        {
          type: 'toggle',
          label: loc('输出计数核对', 'Output audit', caps),
          bind: 'data.form.includeOutput',
          onChange: 'field',
        },
        {
          type: 'toggle',
          label: loc('缓存计费核对', 'Cache billing check', caps),
          bind: 'data.form.includeCache',
          onChange: 'field',
        },
      )
    }
    detectChildren.push({
      type: 'form',
      label: loc('新建检测', 'New check', caps),
      submit: 'start',
      submitLabel: loc('开始检测', 'Start check', caps),
      children: fields,
    })
  }
  detectChildren.push({
    type: 'actions',
    items: [
      { label: loc('取消运行', 'Cancel', caps), action: 'cancel', icon: 'stop' },
      { label: loc('复制报告', 'Copy report', caps), action: 'copyReport', icon: 'copy' },
      { label: loc('刷新', 'Refresh', caps), action: 'refresh', icon: 'refresh' },
    ],
  })

  const historyChildren = []
  if (selected === null) {
    historyChildren.push({ type: 'callout', tone: 'info', text: loc('还没有检测记录。', 'No checks yet.', caps) })
  } else {
    historyChildren.push(
      {
        type: 'text',
        text: loc(
          `当前查看：${kindName(selected.kind)} · ${statusLabel(selected.status)} · ${selected.providerName} / ${selected.modelName}`,
          `Viewing: ${kindName(selected.kind)} · ${statusLabel(selected.status)} · ${selected.providerName} / ${selected.modelName}`,
          caps,
        ),
      },
      {
        type: 'codeBlock',
        language: 'text',
        code: { $: 'data.report' },
      },
    )
  }
  const rows = manager.list().slice(0, 8).map((entry) => ({
    title: clipChars(`${kindName(entry.kind)} · ${entry.providerName} / ${entry.modelName}`, 80),
    subtitle: clipChars(`${statusLabel(entry.status)}${entry.headline ? ` · ${entry.headline}` : ''}`, 140),
    trailing: selected?.id === entry.id ? loc('当前', 'Shown', caps) : formatTime(entry.createdAt),
    icon: 'job',
    tone: entry.kind === 'ttl' ? 'info' : 'muted',
    action: { id: 'selectJob', args: { id: entry.id } },
  }))
  if (rows.length > 0) historyChildren.push({ type: 'list', items: rows })
  const historyActions = [
    { label: loc('复制报告', 'Copy report', caps), action: 'copyReport', icon: 'copy' },
    { label: loc('刷新', 'Refresh', caps), action: 'refresh', icon: 'refresh' },
  ]
  if (selected !== null && selected.status !== 'running') {
    historyActions.unshift({
      label: loc('删除所选', 'Delete shown', caps),
      action: 'deleteJob',
      icon: 'delete',
      style: 'plain',
    })
  }
  historyChildren.push({ type: 'actions', items: historyActions })

  children.push({
    type: 'tabs',
    items: [
      { label: loc('检测', 'Check', caps), children: detectChildren },
      { label: loc('历史与报告', 'History & report', caps), children: historyChildren },
    ],
  })

  return {
    v: 2,
    type: 'stack',
    title: loc('水分检测', 'Water Check', caps),
    accent: 'app',
    children,
  }
}

/**
 * v1-compatible fallback for apps that do not advertise v2 form inputs.
 * @param manager - job manager.
 * @param state - panel state.
 * @param catalog - catalog snapshot.
 * @param caps - app capability object.
 * @param context - precomputed view state.
 * @returns v1 view JSON tree.
 */
function buildFallbackView(manager, state, catalog, caps, context) {
  const children = []
  if (context.errorNotice.length > 0) children.push({ type: 'callout', tone: 'bad', text: context.errorNotice })
  children.push({
    type: 'keyValue',
    items: [
      { label: loc('状态', 'Status', caps), value: { $: 'data.statusLine' } },
      { label: loc('结论', 'Result', caps), value: { $: 'data.headline' } },
    ],
  })
  if (context.running) {
    children.push({
      type: 'progress',
      value: { $: 'data.progress' },
      label: loc('当前进度', 'Progress', caps),
      caption: { $: 'data.progressText' },
    })
  }
  children.push({
    type: 'callout',
    tone: 'warn',
    text: loc('检测会发送真实计费请求；TTL 会等待数分钟。', 'Checks send real billable requests; TTL waits several minutes.', caps),
  })
  if (!catalog.loaded) {
    children.push({ type: 'callout', tone: 'info', text: loc('正在加载渠道…', 'Loading providers…', caps) })
  } else if (!(catalog.providers ?? []).some((provider) => (provider.models ?? []).length > 0)) {
    children.push({ type: 'text', text: loc('未找到可用渠道/模型，请先在 DSH 中配置。', 'No providers or models configured in DSH.', caps) })
  } else {
    children.push({
      type: 'text',
      text: loc(
        `默认渠道：${state.form.provider} / ${state.form.model}（使用默认参数快速开始 TTL、审计或指纹检测）`,
        `Default route: ${state.form.provider} / ${state.form.model} (quick start uses default options for TTL, audit, or fingerprint)`,
        caps,
      ),
    })
  }
  children.push({
    type: 'actions',
    items: [
      { label: loc('开始 TTL', 'Start TTL', caps), action: 'startTtl', icon: 'clock', style: 'primary' },
      { label: loc('开始审计', 'Start audit', caps), action: 'startAudit', icon: 'wrench' },
      { label: loc('开始指纹', 'Start fingerprint', caps), action: 'startFingerprint', icon: 'chart' },
      { label: loc('取消运行', 'Cancel', caps), action: 'cancel', icon: 'stop' },
    ],
  })
  children.push({
    type: 'actions',
    items: [
      { label: loc('复制报告', 'Copy report', caps), action: 'copyReport', icon: 'copy' },
    ],
  })
  const rows = manager.list().slice(0, 8).map((entry) => ({
    title: clipChars(`${kindName(entry.kind)} · ${entry.providerName} / ${entry.modelName}`, 80),
    subtitle: clipChars(`${statusLabel(entry.status)}${entry.headline ? ` · ${entry.headline}` : ''}`, 140),
    trailing: context.selected?.id === entry.id ? loc('当前', 'Shown', caps) : formatTime(entry.createdAt),
    icon: 'job',
    action: { id: 'selectJob', args: { id: entry.id } },
  }))
  if (rows.length > 0) children.push({ type: 'list', items: rows })
  return { type: 'stack', title: loc('水分检测', 'Water Check', caps), children }
}

/**
 * Attach the dsh-go strip, panel, data streams, and actions.
 * @param ctx - scoped host context carrying `dshGo` and `llm`.
 * @param manager - job manager.
 * @returns dispose function for subscriptions and timers.
 */
export function attachDshGo(ctx, manager) {
  const dshGo = ctx?.dshGo
  if (!dshGo) return () => {}

  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-water-check') : ctx.logger
  const catalog = { providers: [], defaultRoute: null, loaded: false, loading: false, error: null }
  const states = new Map()
  const subscribers = new Set()
  const strips = new Set()
  const catalogListeners = new Set()
  const timers = new Set()
  const structuralKeys = new Map()
  let catalogPromise = null
  let catalogVersion = 0
  let catalogSeq = 0
  let disposed = false

  const scopeKey = (scope) => (typeof scope?.sessionId === 'string' && scope.sessionId.length > 0
    ? `session:${scope.sessionId}`
    : 'global')

  const stateFor = (scope) => {
    const key = scopeKey(scope)
    let state = states.get(key)
    if (state === undefined) {
      state = { form: defaultFormState(), selectedJobId: null, errorNotice: '' }
      states.set(key, state)
    }
    if (catalog.loaded) normalizeStateRoute(state)
    return state
  }

  const normalizeStateRoute = (state) => {
    const usable = (catalog.providers ?? []).filter((provider) => (provider.models ?? []).length > 0)
    if (usable.length === 0) {
      state.form.provider = ''
      state.form.model = ''
      return
    }
    let provider = usable.find((entry) => entry.id === state.form.provider)
    if (provider === undefined) {
      provider = usable[0]
      state.form.provider = provider.id
    }
    if (!provider.models.some((model) => model.id === state.form.model)) {
      state.form.model = provider.models[0].id
    }
  }

  const schedule = (fn, ms = 150) => {
    if (disposed) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!disposed) fn()
    }, ms)
    timers.add(timer)
  }

  const publishSubscriber = (sub) => {
    if (disposed || !subscribers.has(sub)) return
    if (sub.timer !== null) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      sub.timer = null
      if (disposed || !subscribers.has(sub)) return
      try {
        sub.emit(buildSnapshot(manager, stateFor(sub.scope)))
      } catch (error) {
        logger?.warn?.('water-check: dsh-go panel emit failed', error)
      }
    }, 150)
    sub.timer = timer
    timers.add(timer)
  }

  const publishStrip = (sub) => {
    if (disposed || !strips.has(sub)) return
    if (sub.timer !== null) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      sub.timer = null
      if (disposed || !strips.has(sub)) return
      try {
        sub.emit(buildStripData(manager, sub.fallbackText))
      } catch (error) {
        logger?.warn?.('water-check: dsh-go strip emit failed', error)
      }
    }, 150)
    sub.timer = timer
    timers.add(timer)
  }

  const requestRefresh = (scope) => {
    if (disposed || typeof dshGo.refresh !== 'function') return
    const key = scopeKey(scope)
    structuralKeys.set(key, structuralKeyFor(stateFor(scope)))
    try {
      dshGo.refresh(PANEL_ID, scope)
    } catch (error) {
      logger?.warn?.('water-check: dsh-go refresh failed', error)
    }
  }

  const structuralKeyFor = (state) => {
    const jobs = manager.list().map((entry) => `${entry.id}:${entry.status}`).join('|')
    const selectedId = resolveSelectedJob(manager, state)?.id ?? ''
    return [catalogVersion, state.form.kind, state.form.provider, selectedId, state.errorNotice, jobs].join('§')
  }

  const maybeRefresh = (scope) => {
    const key = scopeKey(scope)
    const next = structuralKeyFor(stateFor(scope))
    if (structuralKeys.get(key) === next) return
    requestRefresh(scope)
  }

  const publishScope = (scope) => {
    for (const sub of subscribers) if (scopeKey(sub.scope) === scopeKey(scope)) publishSubscriber(sub)
    for (const strip of strips) if (scopeKey(strip.scope) === scopeKey(scope)) publishStrip(strip)
  }

  const publishAll = () => {
    for (const sub of subscribers) publishSubscriber(sub)
    for (const strip of strips) publishStrip(strip)
  }

  const notifyCatalog = () => {
    for (const listener of [...catalogListeners]) {
      try {
        listener()
      } catch (error) {
        logger?.warn?.('water-check: dsh-go catalog listener failed', error)
      }
    }
  }

  const reloadCatalog = (force = false) => {
    if (catalogPromise !== null && !force) return catalogPromise
    const seq = ++catalogSeq
    catalog.loading = true
    const promise = (async () => {
      try {
        const providers = await buildCatalog(ctx)
        if (seq !== catalogSeq) return catalog
        catalog.providers = providers
        catalog.defaultRoute = firstRoute(providers)
        catalog.error = null
      } catch (error) {
        if (seq !== catalogSeq) return catalog
        catalog.providers = []
        catalog.defaultRoute = null
        catalog.error = error instanceof Error ? error.message : String(error)
      }
      catalog.loaded = true
      catalog.loading = false
      catalogVersion += 1
      for (const state of states.values()) normalizeStateRoute(state)
      notifyCatalog()
      const scopes = new Map()
      for (const sub of subscribers) scopes.set(scopeKey(sub.scope), sub.scope)
      for (const strip of strips) scopes.set(scopeKey(strip.scope), strip.scope)
      for (const scope of scopes.values()) requestRefresh(scope)
      publishAll()
      return catalog
    })()
    catalogPromise = promise
    const clear = () => {
      if (catalogPromise === promise) catalogPromise = null
    }
    void promise.then(clear, clear)
    return promise
  }

  if (typeof dshGo.strip === 'function') {
    dshGo.strip(STRIP_ID, (scope, emit, caps) => {
      const fallbackText = loc('水分检测', 'Water Check', caps)
      const sub = { scope, emit, timer: null, fallbackText }
      strips.add(sub)
      try {
        emit(buildStripData(manager, fallbackText))
      } catch (error) {
        logger?.warn?.('water-check: dsh-go strip emit failed', error)
      }
      if (!catalog.loaded && catalogPromise === null) void reloadCatalog()
      return () => {
        strips.delete(sub)
        if (sub.timer !== null) {
          clearTimeout(sub.timer)
          timers.delete(sub.timer)
          sub.timer = null
        }
      }
    })
  }

  const panelActions = {
    provider: (scope, event) => {
      const state = stateFor(scope)
      const value = event?.value?.value
      if (typeof value !== 'string' || value.length === 0) return
      const provider = (catalog.providers ?? []).find((entry) => entry.id === value && (entry.models ?? []).length > 0)
      if (provider === undefined) return
      state.form.provider = provider.id
      if (!provider.models.some((model) => model.id === state.form.model)) {
        state.form.model = provider.models[0].id
      }
      state.errorNotice = ''
      publishScope(scope)
      return { patch: { form: { provider: state.form.provider, model: state.form.model } }, refresh: true }
    },
    model: (scope, event) => {
      const state = stateFor(scope)
      const value = event?.value?.value
      if (typeof value !== 'string' || value.length === 0) return
      state.form.model = value
      state.errorNotice = ''
      publishScope(scope)
      return { patch: { form: { model: value } } }
    },
    kind: (scope, event) => {
      const state = stateFor(scope)
      const value = event?.value?.value
      if (value !== 'ttl' && value !== 'audit' && value !== 'fingerprint') return
      state.form.kind = value
      state.errorNotice = ''
      publishScope(scope)
      return { patch: { form: { kind: value } }, refresh: true }
    },
    field: (scope, event) => {
      const state = stateFor(scope)
      const bind = event?.value?.bind
      if (typeof bind !== 'string' || !bind.startsWith('data.form.')) return
      const key = bind.slice('data.form.'.length)
      if (!FORM_KEYS.has(key)) return
      const value = coerceField(key, event?.value?.value)
      state.form[key] = value
      return { patch: { form: { [key]: value } } }
    },
    start: (scope, event) => {
      const zh = isChinese(event?.locale)
      const state = stateFor(scope)
      state.form = mergeFormValues(state, event?.value?.values)
      state.errorNotice = ''
      return {
        pending: { label: zh ? '正在启动' : 'Starting', timeoutMs: 10_000 },
        result: async () => {
          try {
            const job = await startJob(ctx, manager, state)
            state.selectedJobId = job.id
            state.errorNotice = ''
            publishScope(scope)
            requestRefresh(scope)
            return { toast: zh ? '检测已开始' : 'Check started' }
          } catch (error) {
            state.errorNotice = error instanceof Error ? error.message : String(error)
            publishScope(scope)
            requestRefresh(scope)
            return { toast: zh ? '启动失败' : 'Start failed' }
          }
        },
      }
    },
    startTtl: (scope, event) => quickStart(scope, 'ttl', event),
    startAudit: (scope, event) => quickStart(scope, 'audit', event),
    startFingerprint: (scope, event) => quickStart(scope, 'fingerprint', event),
    cancel: (scope, event) => {
      const zh = isChinese(event?.locale)
      const activeId = manager.activeId
      if (typeof activeId !== 'string') return { toast: zh ? '没有运行中的任务' : 'No running check' }
      const active = manager.get(activeId)
      if (active === undefined || active.status !== 'running') return { toast: zh ? '没有运行中的任务' : 'No running check' }
      try {
        manager.cancel(activeId)
        const state = stateFor(scope)
        state.errorNotice = ''
        publishScope(scope)
        return { toast: zh ? '已请求取消' : 'Cancelling', refresh: true }
      } catch (error) {
        const state = stateFor(scope)
        state.errorNotice = error instanceof Error ? error.message : String(error)
        publishScope(scope)
        return { patch: { errorNotice: state.errorNotice }, refresh: true }
      }
    },
    copyReport: (scope, event) => {
      const zh = isChinese(event?.locale)
      const job = resolveSelectedJob(manager, stateFor(scope))
      if (job === null || typeof job.report !== 'string' || job.report.length === 0) {
        return { toast: zh ? '暂无报告可复制' : 'No report to copy' }
      }
      return { copy: clipReport(job.report), toast: zh ? '已复制报告' : 'Report copied' }
    },
    selectJob: (scope, event) => {
      const zh = isChinese(event?.locale)
      const id = event?.value?.id ?? event?.value
      if (typeof id !== 'string' || manager.get(id) === undefined) return { toast: zh ? '任务不存在' : 'Check not found' }
      const state = stateFor(scope)
      state.selectedJobId = id
      state.errorNotice = ''
      publishScope(scope)
      return { refresh: true }
    },
    deleteJob: (scope, event) => {
      const zh = isChinese(event?.locale)
      const state = stateFor(scope)
      const id = event?.value?.id ?? state.selectedJobId ?? (resolveSelectedJob(manager, state)?.id ?? '')
      const job = typeof id === 'string' ? manager.get(id) : undefined
      if (job === undefined) return { toast: zh ? '任务不存在' : 'Check not found' }
      if (job.status === 'running') return { toast: zh ? '运行中请先取消' : 'Cancel before deleting' }
      if (state.selectedJobId === id) state.selectedJobId = null
      state.errorNotice = ''
      const finish = (toast) => {
        publishScope(scope)
        requestRefresh(scope)
        return { toast }
      }
      return {
        pending: { label: zh ? '正在删除' : 'Deleting', timeoutMs: 10_000 },
        result: async () => {
          try {
            await manager.deleteJob(id)
            return finish(zh ? '已删除' : 'Deleted')
          } catch (error) {
            logger?.warn?.('water-check: dsh-go delete failed', error)
            state.errorNotice = error instanceof Error ? error.message : String(error)
            return finish(zh ? '删除失败' : 'Delete failed')
          }
        },
      }
    },
    refresh: (scope, event) => {
      const zh = isChinese(event?.locale)
      const state = stateFor(scope)
      state.errorNotice = ''
      void reloadCatalog(true)
      publishScope(scope)
      return { toast: zh ? '正在刷新' : 'Refreshing', refresh: true }
    },
  }

  function quickStart(scope, kind, event) {
    const zh = isChinese(event?.locale)
    const state = stateFor(scope)
    normalizeStateRoute(state)
    state.errorNotice = ''
    return {
      pending: { label: zh ? '正在启动' : 'Starting', timeoutMs: 10_000 },
      result: async () => {
        try {
          const job = await startJob(ctx, manager, state, kind)
          state.selectedJobId = job.id
          state.errorNotice = ''
          publishScope(scope)
          requestRefresh(scope)
          return { toast: zh ? '检测已开始' : 'Check started' }
        } catch (error) {
          state.errorNotice = error instanceof Error ? error.message : String(error)
          publishScope(scope)
          requestRefresh(scope)
          return { toast: zh ? '启动失败' : 'Start failed' }
        }
      },
    }
  }

  if (typeof dshGo.panel === 'function') {
    dshGo.panel(PANEL_ID, {
      view: (scope, caps) => buildPanelView(manager, stateFor(scope), catalog, caps),
      data: (scope, emit) => {
        const sub = { scope, emit, timer: null }
        subscribers.add(sub)
        if (!catalog.loaded && catalogPromise === null) void reloadCatalog()
        else {
          const state = stateFor(scope)
          structuralKeys.set(scopeKey(scope), structuralKeyFor(state))
          try {
            emit(buildSnapshot(manager, state))
          } catch (error) {
            logger?.warn?.('water-check: dsh-go panel emit failed', error)
          }
        }
        return () => {
          subscribers.delete(sub)
          if (sub.timer !== null) {
            clearTimeout(sub.timer)
            timers.delete(sub.timer)
            sub.timer = null
          }
        }
      },
      actions: panelActions,
    })
  }

  const subscribeCatalog = (listener) => {
    catalogListeners.add(listener)
    return () => catalogListeners.delete(listener)
  }

  const unsubJobs = manager.subscribe(() => {
    for (const sub of subscribers) {
      publishSubscriber(sub)
      schedule(() => maybeRefresh(sub.scope), 160)
    }
    for (const strip of strips) publishStrip(strip)
  })

  const ready = Promise.resolve(manager.ready).then(() => {
    if (disposed) return
    for (const sub of subscribers) publishSubscriber(sub)
    for (const strip of strips) publishStrip(strip)
  })

  void reloadCatalog()
  void ready

  return () => {
    disposed = true
    unsubJobs()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const sub of subscribers) if (sub.timer !== null) clearTimeout(sub.timer)
    for (const strip of strips) if (strip.timer !== null) clearTimeout(strip.timer)
    subscribers.clear()
    strips.clear()
    catalogListeners.clear()
    states.clear()
  }
}
