/**
 * Browser half of dsh-water-check.
 *
 * One sidebar panel + composer button open a global page with three tabs:
 * cache lifetime (TTL sweep), billing-water audit, and persisted job history.
 * The page only talks to the plugin's own loopback routes and polls for job
 * progress; it never reads API keys.
 */

import * as React from 'react'
import { estimateRemainingSeconds, formatDuration, formatPercent, formatRatio, formatTime, formatTokens } from './core/format.mjs'

const h = React.createElement
const PANEL_ID = 'water-check'
const SESSION_ATTRIBUTE = 'data-conversation-session'
const STYLE_ATTRIBUTE = 'data-dsh-water-check-style'
const STORAGE_KEY = 'dsh-water-check.page.v1'

const API = {
  catalog: 'api/dsh-water-check/catalog',
  jobs: 'api/dsh-water-check/jobs',
  job: 'api/dsh-water-check/job',
  start: 'api/dsh-water-check/start',
  cancel: 'api/dsh-water-check/cancel',
  remove: 'api/dsh-water-check/delete',
}

const TYPE_OPTIONS = [
  ['en', '英文'],
  ['zh', '中文'],
  ['code', '代码'],
  ['json', 'JSON'],
]

const TTL_PRESETS = [
  { label: '1 / 5 / 15 分钟', points: '60,300,900' },
  { label: '1 / 5 / 15 / 30 分钟', points: '60,300,900,1800' },
  { label: '1 / 5 / 15 / 30 / 60 分钟', points: '60,300,900,1800,3600' },
]

const DEFAULT_TTL_FORM = {
  pointsText: '60,300,900',
  payloadChars: 12000,
  baseline: true,
  renewal: false,
  renewalProbesText: '180,360',
  timeout: 120,
}

const DEFAULT_AUDIT_FORM = {
  types: ['en', 'zh', 'code', 'json'],
  sizesText: '400,2000,8000',
  includeOutput: true,
  includeCache: true,
  timeout: 120,
  claimedMultiplier: '1',
  referenceProvider: '',
  referenceModel: '',
}

const DEFAULT_FINGERPRINT_FORM = {
  includeIdentity: true,
  includeTokenizer: true,
  tokenizerSamples: 3,
  timeout: 120,
  referenceProvider: '',
  referenceModel: '',
}

const CONCLUSION_LABELS = {
  bracket: '寿命区间已测得',
  'at-least': '至少存活',
  'short-lived': '寿命很短',
  unobservable: '无缓存命中',
  inconclusive: '无法判定',
  jitter: '结果非单调',
}

const VERDICT_LABELS = {
  clean: '未见异常',
  suspect: '发现可疑项',
  inflated: '检测到水分',
  inconclusive: '无法判定',
  match: '指纹一致',
  suspicious: '指纹可疑',
  mismatch: '指纹不符',
}

const KIND_LABELS = {
  ttl: '缓存寿命',
  audit: '计费审计',
  fingerprint: '模型指纹',
}

const KIND_TONES = {
  ttl: 'info',
  audit: 'warn',
  fingerprint: 'good',
}

const STATUS_LABELS = {
  running: '运行中',
  done: '已完成',
  cancelled: '已取消',
  error: '失败',
  interrupted: '已中断',
}

/**
 * Read stored selection/forms, tolerating a missing or corrupt storage.
 * @param storage - localStorage-like object.
 * @returns persisted slice.
 */
function loadStored(storage) {
  try {
    const raw = storage?.getItem?.(STORAGE_KEY)
    if (typeof raw !== 'string') return {}
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Save the slice worth keeping across reloads.
 * @param storage - localStorage-like object.
 * @param state - controller state.
 */
function saveStored(storage, state) {
  try {
    storage?.setItem?.(STORAGE_KEY, JSON.stringify({
      provider: state.provider,
      model: state.model,
      modelByProvider: state.modelByProvider,
      reasoning: state.reasoning,
      ttl: state.ttlForm,
      audit: state.auditForm,
      fingerprint: state.fingerprintForm,
    }))
  } catch {
    // Private mode or quota: the page still works without persistence.
  }
}

/**
 * Parse a comma/space separated integer list; throws on non-integers so the
 * client rejects the same inputs the server does.
 * @param text - raw input.
 * @param label - field label for the error message.
 * @returns integer array.
 */
function parseIntList(text, label = '数字列表') {
  if (Array.isArray(text)) return text
  const parts = String(text ?? '')
    .split(/[\s,，;；]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  const values = []
  for (const part of parts) {
    const value = Number(part)
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`${label} 只能包含整数`)
    }
    values.push(value)
  }
  return values
}

/**
 * Lenient variant for render-time previews: invalid input yields an empty list.
 * @param text - raw input.
 * @returns integer array or empty list.
 */
function tryParseIntList(text) {
  try {
    return parseIntList(text)
  } catch {
    return []
  }
}

/**
 * Format a countdown in seconds as `m:ss` or `h:mm:ss`.
 * @param seconds - remaining seconds.
 * @returns compact countdown.
 */
function formatCountdown(seconds) {
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (value) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`
}

/**
 * Map a TTL item to a display status.
 * @param item - job item.
 * @param now - current epoch ms.
 * @returns `{ text, tone }`.
 */
function ttlItemState(item, now) {
  if (item.phase === 'pending') return { text: '等待开始', tone: 'muted' }
  if (item.phase === 'warming') return { text: '预热请求中…', tone: 'info' }
  if (item.phase === 'waiting') {
    const remain = typeof item.probeAt === 'number' ? Math.max(0, (item.probeAt - now) / 1000) : null
    return { text: remain === null ? '等待中…' : `等待复测 · ${formatCountdown(remain)}`, tone: 'info' }
  }
  if (item.phase === 'probing') return { text: '复测请求中…', tone: 'info' }
  if (item.phase === 'cancelled') return { text: '已取消', tone: 'muted' }
  if (item.phase === 'error') return { text: `失败${item.error?.message ? `：${item.error.message}` : ''}`, tone: 'bad' }
  const last = item.probes[item.probes.length - 1]
  if (!last) return { text: '无结果', tone: 'muted' }
  if (!last.ok) return { text: `失败：${last.error?.message ?? '未知错误'}`, tone: 'bad' }
  return last.hit ? { text: '命中', tone: 'good' } : { text: '未命中', tone: 'bad' }
}

/**
 * Render the estimated remaining time for a running job.
 * @param job - job record.
 * @param now - current epoch ms.
 * @returns hint element or null.
 */
function etaHint(job, now) {
  if (job.status !== 'running') return null
  const eta = estimateRemainingSeconds(job, now)
  return eta === null ? null : h('div', { className: 'dsh-wc-detail' }, `预计剩余：${formatDuration(eta)}`)
}

/**
 * Request JSON from a loopback route, throwing a readable error.
 * @param fetchImpl - fetch function.
 * @param url - route URL.
 * @param options - `{ method, body, signal }`.
 * @returns parsed payload with `ok: true`.
 */
async function requestJson(fetchImpl, url, options = {}) {
  const init = {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers: options.body === undefined ? {} : {
      'content-type': 'application/json',
      'x-dsh-water-check': '1',
    },
  }
  if (options.body !== undefined) init.body = JSON.stringify(options.body)
  if (options.signal !== undefined) init.signal = options.signal
  let response
  try {
    response = await fetchImpl(url, init)
  } catch (error) {
    throw new Error(`网络错误：${error instanceof Error ? error.message : String(error)}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}：响应不是合法 JSON`)
  }
  if (!response.ok || payload?.ok !== true) {
    const error = new Error(typeof payload?.error?.message === 'string' ? payload.error.message : `HTTP ${response.status}`)
    error.code = payload?.error?.code
    throw error
  }
  return payload
}

/**
 * Create the page controller (lives for the plugin fiber lifetime).
 * @param options - `{ layout, fetchImpl, storage }`.
 * @returns controller.
 */
export function createController(options = {}) {
  const layout = options.layout
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const storage = options.storage ?? safeStorage()
  const stored = loadStored(storage)
  const listeners = new Set()
  let pollTimer = null

  let state = {
    catalog: null,
    catalogLoading: false,
    catalogError: null,
    sessionId: undefined,
    provider: typeof stored.provider === 'string' ? stored.provider : null,
    model: typeof stored.model === 'string' ? stored.model : null,
    modelByProvider: stored.modelByProvider !== null && typeof stored.modelByProvider === 'object' ? stored.modelByProvider : {},
    reasoning: typeof stored.reasoning === 'string' ? stored.reasoning : '',
    tab: 'ttl',
    ttlForm: { ...DEFAULT_TTL_FORM, ...(stored.ttl !== null && typeof stored.ttl === 'object' ? stored.ttl : {}) },
    auditForm: { ...DEFAULT_AUDIT_FORM, ...(stored.audit !== null && typeof stored.audit === 'object' ? stored.audit : {}) },
    fingerprintForm: { ...DEFAULT_FINGERPRINT_FORM, ...(stored.fingerprint !== null && typeof stored.fingerprint === 'object' ? stored.fingerprint : {}) },
    activeTtl: null,
    activeAudit: null,
    activeFingerprint: null,
    history: [],
    selectedJob: null,
    error: null,
    busy: false,
  }

  function emit() {
    for (const listener of listeners) listener()
  }

  function setState(patch) {
    state = { ...state, ...patch }
    saveStored(storage, state)
    emit()
  }

  function selectPanel(id) {
    try {
      layout?.selectPanel?.(id)
    } catch {
      setTimeout(() => {
        try {
          layout?.selectPanel?.(id)
        } catch {
          // The main seat may not be mounted yet.
        }
      }, 0)
    }
  }

  function open(sessionId) {
    if (typeof sessionId === 'string' && sessionId.length > 0) setState({ sessionId })
    selectPanel(PANEL_ID)
    void ensureCatalog()
  }

  function close() {
    selectPanel(null)
  }

  function providers() {
    return Array.isArray(state.catalog?.providers) ? state.catalog.providers : []
  }

  function selectedProvider() {
    const list = providers()
    return list.find((provider) => provider.id === state.provider) ?? list[0] ?? null
  }

  function selectedModel() {
    const provider = selectedProvider()
    const models = Array.isArray(provider?.models) ? provider.models : []
    return models.find((model) => model.id === state.model) ?? models[0] ?? null
  }

  function effortsOf(providerId, modelId) {
    const provider = providers().find((entry) => entry.id === providerId)
    const model = (provider?.models ?? []).find((entry) => entry.id === modelId)
    return Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
  }

  async function ensureCatalog(force = false) {
    if (state.catalogLoading) return
    if (!force && state.catalog !== null) return
    setState({ catalogLoading: true, catalogError: null })
    try {
      const payload = await requestJson(fetchImpl, API.catalog)
      const list = Array.isArray(payload.providers) ? payload.providers : []
      let provider = list.find((entry) => entry.id === state.provider) ?? null
      if (provider === null || provider.models.length === 0) {
        const first = list.find((entry) => entry.models.length > 0) ?? list[0] ?? null
        provider = first
      }
      const models = Array.isArray(provider?.models) ? provider.models : []
      const remembered = provider === null ? null : state.modelByProvider[provider.id]
      const defaultModel = payload.defaultRoute?.provider === provider?.id ? payload.defaultRoute?.model : undefined
      const model = [state.model, remembered, defaultModel]
        .map((candidate) => (candidate === null || candidate === undefined ? undefined : models.find((entry) => entry.id === candidate)?.id))
        .find((candidate) => candidate !== undefined) ?? models[0]?.id ?? null
      const nextProviderId = provider?.id ?? null
      const nextEfforts = nextProviderId !== null && model !== null ? effortsOfFromList(list, nextProviderId, model) : []
      const reasoning = nextEfforts.some((effort) => effort.id === state.reasoning) ? state.reasoning : ''
      setState({ catalog: { providers: list }, catalogLoading: false, provider: nextProviderId, model, reasoning })
      await refreshJobs({ loadLatest: true })
    } catch (error) {
      setState({ catalogLoading: false, catalogError: error instanceof Error ? error.message : String(error) })
    }
  }

  function effortsOfFromList(list, providerId, modelId) {
    const provider = list.find((entry) => entry.id === providerId)
    const model = (provider?.models ?? []).find((entry) => entry.id === modelId)
    return Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
  }

  function setProvider(providerId) {
    if (typeof providerId !== 'string' || providerId.length === 0) return
    const provider = providers().find((entry) => entry.id === providerId)
    if (provider === undefined) return
    const models = Array.isArray(provider.models) ? provider.models : []
    const remembered = state.modelByProvider[providerId]
    const model = models.find((entry) => entry.id === remembered)?.id ?? models[0]?.id ?? null
    const efforts = model === null ? [] : effortsOf(providerId, model)
    const reasoning = efforts.some((effort) => effort.id === state.reasoning) ? state.reasoning : ''
    const nextMap = { ...state.modelByProvider, ...(model === null ? {} : { [providerId]: model }) }
    setState({ provider: providerId, model, modelByProvider: nextMap, reasoning })
  }

  function setModel(modelId) {
    if (typeof modelId !== 'string' || modelId.length === 0) return
    const providerId = selectedProvider()?.id ?? state.provider
    const efforts = providerId === null ? [] : effortsOf(providerId, modelId)
    const reasoning = efforts.some((effort) => effort.id === state.reasoning) ? state.reasoning : ''
    const nextMap = providerId === null ? state.modelByProvider : { ...state.modelByProvider, [providerId]: modelId }
    setState({ model: modelId, modelByProvider: nextMap, reasoning })
  }

  function setReasoning(effort) {
    setState({ reasoning: typeof effort === 'string' ? effort : '' })
  }

  function setTab(tab) {
    if (tab === 'ttl' || tab === 'audit' || tab === 'fingerprint' || tab === 'history') setState({ tab })
  }

  function setTtlForm(patch) {
    setState({ ttlForm: { ...state.ttlForm, ...patch }, error: null })
  }

  function setAuditForm(patch) {
    setState({ auditForm: { ...state.auditForm, ...patch }, error: null })
  }

  function setFingerprintForm(patch) {
    setState({ fingerprintForm: { ...state.fingerprintForm, ...patch }, error: null })
  }

  function clearError() {
    setState({ error: null })
  }

  async function fetchJob(id) {
    const payload = await requestJson(fetchImpl, `${API.job}?id=${encodeURIComponent(id)}`)
    return payload.job
  }

  function ensurePolling() {
    const running = state.history.some((entry) => entry.status === 'running')
      || state.activeTtl?.status === 'running'
      || state.activeAudit?.status === 'running'
      || state.activeFingerprint?.status === 'running'
    if (running) {
      if (pollTimer === null) {
        pollTimer = setInterval(() => {
          void refreshJobs().catch(() => {})
        }, 1200)
      }
    } else if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  async function refreshJobs(options = {}) {
    const payload = await requestJson(fetchImpl, API.jobs)
    const jobs = Array.isArray(payload.jobs) ? payload.jobs : []
    const patch = { history: jobs }
    const idsToFetch = new Set()
    for (const entry of jobs) {
      if (entry.status === 'running') idsToFetch.add(entry.id)
    }
    for (const active of [state.activeTtl, state.activeAudit, state.activeFingerprint]) {
      if (active === null) continue
      const entry = jobs.find((item) => item.id === active.id)
      if (entry !== undefined && entry.status !== 'running'
        && (active.status === 'running' || active.finishedAt !== entry.finishedAt)) {
        idsToFetch.add(entry.id)
      }
    }
    if (options.loadLatest === true) {
      const latestTtl = jobs.find((entry) => entry.kind === 'ttl')
      const latestAudit = jobs.find((entry) => entry.kind === 'audit')
      const latestFingerprint = jobs.find((entry) => entry.kind === 'fingerprint')
      if (latestTtl !== undefined && state.activeTtl === null) idsToFetch.add(latestTtl.id)
      if (latestAudit !== undefined && state.activeAudit === null) idsToFetch.add(latestAudit.id)
      if (latestFingerprint !== undefined && state.activeFingerprint === null) idsToFetch.add(latestFingerprint.id)
    }
    for (const id of idsToFetch) {
      try {
        const job = await fetchJob(id)
        if (job.kind === 'ttl') patch.activeTtl = job
        else if (job.kind === 'audit') patch.activeAudit = job
        else patch.activeFingerprint = job
      } catch {
        // A vanished job simply stops updating.
      }
    }
    setState(patch)
    ensurePolling()
  }

  function ttlBody() {
    const form = state.ttlForm
    const providerId = selectedProvider()?.id
    const modelId = selectedModel()?.id
    if (!providerId || !modelId) throw new Error('请选择渠道和模型')
    return {
      kind: 'ttl',
      provider: providerId,
      model: modelId,
      reasoning: state.reasoning || undefined,
      options: {
        points: parseIntList(form.pointsText, '复测时间点'),
        payloadChars: Number(form.payloadChars),
        baseline: form.baseline === true,
        baselineDelay: 5,
        renewal: form.renewal === true,
        renewalProbes: parseIntList(form.renewalProbesText, '续期探测时间点'),
        maxTokens: 32,
        timeout: Number(form.timeout),
      },
    }
  }

  function auditBody() {
    const form = state.auditForm
    const providerId = selectedProvider()?.id
    const modelId = selectedModel()?.id
    if (!providerId || !modelId) throw new Error('请选择渠道和模型')
    const hasReference = typeof form.referenceProvider === 'string' && form.referenceProvider.length > 0
      && typeof form.referenceModel === 'string' && form.referenceModel.length > 0
    return {
      kind: 'audit',
      provider: providerId,
      model: modelId,
      reasoning: state.reasoning || undefined,
      options: {
        inputTypes: Array.isArray(form.types) ? form.types : [],
        sizes: parseIntList(form.sizesText, '文本长度'),
        includeOutput: form.includeOutput === true,
        includeCache: form.includeCache === true,
        maxTokens: 16,
        outputMaxTokens: 256,
        timeout: Number(form.timeout),
        claimedMultiplier: Number(form.claimedMultiplier),
        reference: hasReference ? { provider: form.referenceProvider, model: form.referenceModel } : null,
      },
    }
  }

  function fingerprintBody() {
    const form = state.fingerprintForm
    const providerId = selectedProvider()?.id
    const modelId = selectedModel()?.id
    if (!providerId || !modelId) throw new Error('请选择渠道和模型')
    const hasReference = typeof form.referenceProvider === 'string' && form.referenceProvider.length > 0
      && typeof form.referenceModel === 'string' && form.referenceModel.length > 0
    return {
      kind: 'fingerprint',
      provider: providerId,
      model: modelId,
      reasoning: state.reasoning || undefined,
      options: {
        includeIdentity: form.includeIdentity === true,
        includeTokenizer: form.includeTokenizer === true,
        tokenizerSamples: Number(form.tokenizerSamples) || 3,
        timeout: Number(form.timeout),
        reference: hasReference ? { provider: form.referenceProvider, model: form.referenceModel } : null,
      },
    }
  }

  async function startJob(kind) {
    if (state.busy) return
    setState({ busy: true, error: null })
    try {
      const body = kind === 'ttl' ? ttlBody() : kind === 'audit' ? auditBody() : fingerprintBody()
      const payload = await requestJson(fetchImpl, API.start, { method: 'POST', body })
      setState(kind === 'ttl' ? { activeTtl: payload.job } : kind === 'audit' ? { activeAudit: payload.job } : { activeFingerprint: payload.job })
      await refreshJobs()
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    } finally {
      setState({ busy: false })
      ensurePolling()
    }
  }

  async function cancelJob(id) {
    if (typeof id !== 'string' || id.length === 0) return
    try {
      await requestJson(fetchImpl, API.cancel, { method: 'POST', body: { id } })
      await refreshJobs()
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function removeJob(id) {
    if (typeof id !== 'string' || id.length === 0) return
    try {
      await requestJson(fetchImpl, API.remove, { method: 'POST', body: { id } })
      const patch = {}
      if (state.activeTtl?.id === id) patch.activeTtl = null
      if (state.activeAudit?.id === id) patch.activeAudit = null
      if (state.activeFingerprint?.id === id) patch.activeFingerprint = null
      if (state.selectedJob?.id === id) patch.selectedJob = null
      setState(patch)
      await refreshJobs()
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function selectHistoryJob(id) {
    try {
      const job = await fetchJob(id)
      setState({ selectedJob: job, error: null })
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function refreshAll() {
    await ensureCatalog(true)
  }

  function dispose() {
    if (pollTimer !== null) clearInterval(pollTimer)
    pollTimer = null
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    open,
    close,
    ensureCatalog,
    refreshAll,
    selectedProvider,
    selectedModel,
    effortsOf,
    setProvider,
    setModel,
    setReasoning,
    setTab,
    setTtlForm,
    setAuditForm,
    setFingerprintForm,
    clearError,
    startTtl: () => startJob('ttl'),
    startAudit: () => startJob('audit'),
    startFingerprint: () => startJob('fingerprint'),
    cancelJob,
    removeJob,
    selectHistoryJob,
    dispose,
  }
}

/**
 * Safe localStorage accessor.
 * @returns storage or undefined.
 */
function safeStorage() {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

const STYLE = `
.dsh-wc-page { padding: 20px 28px 48px; color: var(--dsw-alias-label-primary, #e6edf3); font-size: 13px; }
.dsh-wc-shell { max-width: 1040px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.dsh-wc-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dsh-wc-title { margin: 0; font-size: 20px; font-weight: 650; letter-spacing: .2px; }
.dsh-wc-subtitle { margin: 4px 0 0; font-size: 12px; color: var(--dsw-alias-label-tertiary, #8b98a5); line-height: 1.55; }
.dsh-wc-pickers { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dsh-wc-picker { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, #a6b3c0); }
.dsh-wc-select, .dsh-wc-input { height: 30px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.3)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); color: inherit; padding: 0 8px; font: inherit; }
.dsh-wc-input { width: 100%; box-sizing: border-box; }
.dsh-wc-input[type="number"] { width: 100px; }
.dsh-wc-small-input { width: 110px; }
.dsh-wc-btn { height: 30px; padding: 0 12px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.3)); background: transparent; color: inherit; font: inherit; cursor: pointer; }
.dsh-wc-btn:hover { background: rgba(127,127,127,.1); }
.dsh-wc-btn:disabled { opacity: .45; cursor: not-allowed; }
.dsh-wc-btn-primary { background: var(--dsw-alias-state-business-primary, #4c8dff); border-color: transparent; color: #fff; font-weight: 600; }
.dsh-wc-btn-primary:hover { filter: brightness(1.05); background: var(--dsw-alias-state-business-primary, #4c8dff); }
.dsh-wc-btn-danger { color: var(--dsw-alias-state-error-primary, #f87171); border-color: rgba(248,113,113,.4); }
.dsh-wc-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.22)); }
.dsh-wc-tab { padding: 8px 14px; background: transparent; border: 0; border-bottom: 2px solid transparent; color: var(--dsw-alias-label-secondary, #a6b3c0); font: inherit; cursor: pointer; }
.dsh-wc-tab[data-active="true"] { color: var(--dsw-alias-label-primary, #e6edf3); border-bottom-color: var(--dsw-alias-state-business-primary, #4c8dff); font-weight: 600; }
.dsh-wc-card { border: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.24)); border-radius: var(--dsw-radius-md, 10px); padding: 14px 16px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.05)); display: flex; flex-direction: column; gap: 10px; }
.dsh-wc-card-title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-wc-row { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
.dsh-wc-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary, #a6b3c0); }
.dsh-wc-field > span.dsh-wc-label { font-weight: 500; }
.dsh-wc-field .dsh-wc-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b98a5); }
.dsh-wc-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary, #a6b3c0); cursor: pointer; }
.dsh-wc-chips { display: flex; gap: 6px; flex-wrap: wrap; }
.dsh-wc-chip { padding: 3px 9px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.3)); background: transparent; color: inherit; font: inherit; font-size: 11px; cursor: pointer; }
.dsh-wc-chip:hover { background: rgba(127,127,127,.1); }
.dsh-wc-badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid transparent; white-space: nowrap; }
.dsh-wc-tone-good { color: var(--dsw-alias-state-success-primary, #34d399); background: rgba(52,211,153,.12); border-color: rgba(52,211,153,.3); }
.dsh-wc-tone-bad { color: var(--dsw-alias-state-error-primary, #f87171); background: rgba(248,113,113,.12); border-color: rgba(248,113,113,.3); }
.dsh-wc-tone-warn { color: var(--dsw-alias-state-warning-primary, #fbbf24); background: rgba(251,191,36,.12); border-color: rgba(251,191,36,.3); }
.dsh-wc-tone-info { color: var(--dsw-alias-state-business-primary, #4c8dff); background: rgba(76,141,255,.12); border-color: rgba(76,141,255,.3); }
.dsh-wc-tone-muted { color: var(--dsw-alias-label-tertiary, #8b98a5); background: rgba(127,127,127,.1); border-color: rgba(127,127,127,.22); }
.dsh-wc-table-wrap { overflow-x: auto; }
.dsh-wc-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.dsh-wc-table th { text-align: left; font-weight: 600; color: var(--dsw-alias-label-tertiary, #8b98a5); padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.22)); white-space: nowrap; }
.dsh-wc-table td { padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.12)); vertical-align: top; }
.dsh-wc-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-wc-muted { color: var(--dsw-alias-label-tertiary, #8b98a5); }
.dsh-wc-error { padding: 9px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid rgba(248,113,113,.4); color: var(--dsw-alias-state-error-primary, #f87171); background: rgba(248,113,113,.08); font-size: 12px; }
.dsh-wc-headline { font-size: 15px; font-weight: 650; line-height: 1.5; }
.dsh-wc-detail { font-size: 12px; color: var(--dsw-alias-label-secondary, #a6b3c0); line-height: 1.6; }
.dsh-wc-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.dsh-wc-kpi { border: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.2)); border-radius: var(--dsw-radius-sm, 8px); padding: 9px 11px; display: flex; flex-direction: column; gap: 3px; }
.dsh-wc-kpi-label { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8b98a5); }
.dsh-wc-kpi-value { font-size: 15px; font-weight: 650; font-variant-numeric: tabular-nums; }
.dsh-wc-findings { display: flex; flex-direction: column; gap: 8px; }
.dsh-wc-finding { display: flex; gap: 8px; align-items: flex-start; font-size: 12px; line-height: 1.55; }
.dsh-wc-finding-title { font-weight: 600; }
.dsh-wc-pre { margin: 0; padding: 10px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.22)); background: rgba(0,0,0,.18); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; line-height: 1.55; white-space: pre; overflow-x: auto; }
.dsh-wc-details > summary { cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary, #a6b3c0); }
.dsh-wc-details { display: flex; flex-direction: column; gap: 8px; }
.dsh-wc-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dsh-wc-history-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--dsw-alias-border-primary, rgba(125,140,155,.14)); flex-wrap: wrap; }
.dsh-wc-history-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-wc-history-title { font-size: 12.5px; font-weight: 600; }
.dsh-wc-history-meta { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #8b98a5); }
.dsh-wc-empty { padding: 18px 8px; text-align: center; color: var(--dsw-alias-label-tertiary, #8b98a5); font-size: 12px; }
.dsh-wc-footer { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #8b98a5); line-height: 1.6; }
.dsh-wc-pill { display: inline-flex; align-items: center; }
.dsh-wc-pill-button { display: inline-flex; align-items: center; gap: 5px; height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); padding: 1px 8px; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-tertiary, #8b98a5); font: inherit; font-size: 12px; cursor: pointer; }
.dsh-wc-pill-button:hover { background: rgba(127,127,127,.12); color: var(--dsw-alias-label-secondary, #a6b3c0); }
@media (max-width: 640px) {
  .dsh-wc-page { padding: 14px 14px 36px; }
  .dsh-wc-pickers { width: 100%; }
  .dsh-wc-pill-label { display: none; }
}
`

function installStyles() {
  if (typeof document === 'undefined' || document.head === null) return () => {}
  const existing = document.head.querySelector(`style[${STYLE_ATTRIBUTE}]`)
  if (existing !== null) return () => {}
  const style = document.createElement('style')
  style.setAttribute(STYLE_ATTRIBUTE, '1')
  style.textContent = STYLE
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

function Badge({ tone = 'muted', children }) {
  return h('span', { className: `dsh-wc-badge dsh-wc-tone-${tone}` }, children)
}

function Field({ label, hint, children }) {
  return h('label', { className: 'dsh-wc-field' },
    h('span', { className: 'dsh-wc-label' }, label),
    children,
    hint === undefined ? null : h('span', { className: 'dsh-wc-hint' }, hint),
  )
}

function Check({ checked, onChange, label, disabled = false }) {
  return h('label', { className: 'dsh-wc-check' },
    h('input', {
      type: 'checkbox',
      checked: checked === true,
      disabled,
      onChange: (event) => onChange(event.target.checked),
    }),
    label,
  )
}

function Picker({ label, value, onChange, options, disabled = false, placeholder }) {
  return h('label', { className: 'dsh-wc-picker' },
    h('span', null, label),
    h('select', {
      className: 'dsh-wc-select',
      value: value ?? '',
      disabled,
      onChange: (event) => onChange(event.target.value),
    },
    placeholder === undefined ? null : h('option', { value: '' }, placeholder),
    options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
    ),
  )
}

function ReportBlock({ text, label = '文本报告' }) {
  const [copied, setCopied] = React.useState(false)
  const copy = () => {
    try {
      void globalThis.navigator?.clipboard?.writeText?.(text)?.then?.(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
    } catch {
      // Clipboard may be unavailable; the report stays selectable.
    }
  }
  return h('details', { className: 'dsh-wc-details' },
    h('summary', null, label),
    h('div', { className: 'dsh-wc-actions' },
      h('button', { type: 'button', className: 'dsh-wc-btn', onClick: copy }, copied ? '已复制' : '复制报告'),
    ),
    h('pre', { className: 'dsh-wc-pre' }, text ?? ''),
  )
}

function StatusBadge({ status }) {
  const tone = status === 'done' ? 'good' : status === 'running' ? 'info' : status === 'error' ? 'bad' : status === 'cancelled' || status === 'interrupted' ? 'warn' : 'muted'
  return h(Badge, { tone }, STATUS_LABELS[status] ?? status)
}

function selectOptionsForProviders(providers) {
  return providers.map((provider) => ({ value: provider.id, label: provider.name && provider.name !== provider.id ? `${provider.name}（${provider.id}）` : provider.id }))
}

function modelsOptionsFor(provider) {
  const models = Array.isArray(provider?.models) ? provider.models : []
  return models.map((model) => ({ value: model.id, label: model.name && model.name !== model.id ? `${model.name}（${model.id}）` : model.id }))
}

function effortOptions(efforts) {
  return [
    { value: '', label: '自动（优先 off）' },
    ...efforts.map((effort) => ({ value: effort.id, label: `${effort.name ?? effort.id}（${effort.id}）` })),
  ]
}

function TtlResultCard({ job, now }) {
  const summary = job.summary
  if (summary === null || summary === undefined) return null
  const tone = summary.conclusion.code === 'bracket' || summary.conclusion.code === 'at-least' ? 'good'
    : summary.conclusion.code === 'unobservable' || summary.conclusion.code === 'inconclusive' || summary.conclusion.code === 'jitter' ? 'warn' : 'bad'
  return h('div', { className: 'dsh-wc-card' },
    h('div', { className: 'dsh-wc-card-title' },
      h('span', null, '结论'),
      h(Badge, { tone }, CONCLUSION_LABELS[summary.conclusion.code] ?? summary.conclusion.code),
    ),
    h('div', { className: 'dsh-wc-headline' }, summary.conclusion.headline),
    h('div', { className: 'dsh-wc-detail' }, summary.conclusion.detail),
    summary.baseline === null ? null : h('div', { className: 'dsh-wc-detail' },
      `基线校验（预热后 ${formatDuration(summary.baseline.delaySeconds)}）：`,
      summary.baseline.probe?.ok
        ? `${summary.baseline.hit ? '命中' : '未命中'}（cacheRead ${formatTokens(summary.baseline.probe.cacheReadTokens)} / prompt ${formatTokens(summary.baseline.probe.promptTotal)}）`
        : `失败（${summary.baseline.probe?.error?.message ?? '未知错误'}）`,
    ),
    summary.renewal === null ? null : h('div', { className: 'dsh-wc-card', style: { padding: '10px 12px' } },
      h('div', { className: 'dsh-wc-card-title' }, '滑动续期验证', h(Badge, { tone: summary.renewal.code === 'sliding' ? 'good' : summary.renewal.code === 'fixed' ? 'warn' : 'muted' }, summary.renewal.code === 'sliding' ? '命中会续期' : summary.renewal.code === 'fixed' ? '命中未续期' : '无法判断')),
      h('div', { className: 'dsh-wc-detail' }, summary.renewal.headline),
      h('div', { className: 'dsh-wc-detail' }, summary.renewal.detail),
    ),
    summary.points.length === 0 ? null : h('div', { className: 'dsh-wc-table-wrap' },
      h('table', { className: 'dsh-wc-table' },
        h('thead', null, h('tr', null, ['时间点', '结果', '预热 prompt', '复测 cacheRead', '总 prompt', '命中率', '实际等待'].map((label) => h('th', { key: label }, label)))),
        h('tbody', null, summary.points.map((row) => h('tr', { key: row.key },
          h('td', null, row.label),
          h('td', null, row.hit === true ? h(Badge, { tone: 'good' }, '命中') : row.hit === false ? h(Badge, { tone: 'bad' }, '未命中') : h(Badge, { tone: 'muted' }, '无结果')),
          h('td', { className: 'dsh-wc-num' }, row.warm ? formatTokens(row.warm.promptTotal) : '—'),
          h('td', { className: 'dsh-wc-num' }, row.probe?.ok ? formatTokens(row.probe.cacheReadTokens) : '—'),
          h('td', { className: 'dsh-wc-num' }, row.probe?.ok ? formatTokens(row.probe.promptTotal) : '—'),
          h('td', { className: 'dsh-wc-num' }, row.probe?.ok ? formatPercent(row.probe.hitRatio) : '—'),
          h('td', { className: 'dsh-wc-num' }, row.probe?.ok ? formatDuration(row.probe.actualElapsedSeconds) : '—'),
        ))),
      ),
    ),
    h('div', { className: 'dsh-wc-detail' },
      `统计：${summary.stats.requests} 次请求；prompt ${formatTokens(summary.stats.promptTokens)}（cacheRead ${formatTokens(summary.stats.cacheReadTokens)} / cacheWrite ${formatTokens(summary.stats.cacheWriteTokens)}），输出 ${formatTokens(summary.stats.outputTokens)} tokens；耗时 ${formatDuration(summary.stats.durationSeconds)}`,
    ),
    job.report ? h(ReportBlock, { text: job.report }) : null,
  )
}

function TtlTab({ state, controller, now }) {
  const provider = controller.selectedProvider()
  const model = controller.selectedModel()
  const job = state.activeTtl
  const running = job?.status === 'running'
  const form = state.ttlForm
  const points = tryParseIntList(form.pointsText)
  const renewalProbes = tryParseIntList(form.renewalProbesText)
  const requestCount = (form.baseline ? 2 : 0) + points.length * 2 + (form.renewal ? 3 : 0)
  const waitSeconds = Math.max(
    form.baseline ? 5 : 0,
    ...points,
    form.renewal && renewalProbes.length === 2 ? renewalProbes[1] : 0,
  )
  return h(React.Fragment, null,
    h('div', { className: 'dsh-wc-card' },
      h('div', { className: 'dsh-wc-card-title' }, '缓存寿命探测设置'),
      h('div', { className: 'dsh-wc-row' },
        h(Field, { label: '复测时间点（秒，逗号分隔）', hint: '每个时间点会用独立随机前缀：预热 → 等待 → 复测一次' },
          h('input', { className: 'dsh-wc-input', style: { width: '220px' }, disabled: running, value: form.pointsText, onChange: (event) => controller.setTtlForm({ pointsText: event.target.value }) }),
        ),
        h(Field, { label: '载荷字符数', hint: '太短可能达不到缓存门槛' },
          h('input', { className: 'dsh-wc-input', type: 'number', min: 2000, max: 100000, disabled: running, value: form.payloadChars, onChange: (event) => controller.setTtlForm({ payloadChars: Number(event.target.value) }) }),
        ),
        h(Field, { label: '单次超时（秒）' },
          h('input', { className: 'dsh-wc-input', type: 'number', min: 10, max: 300, disabled: running, value: form.timeout, onChange: (event) => controller.setTtlForm({ timeout: Number(event.target.value) }) }),
        ),
      ),
      h('div', { className: 'dsh-wc-chips' },
        h('span', { className: 'dsh-wc-hint' }, '预设：'),
        TTL_PRESETS.map((preset) => h('button', { key: preset.label, type: 'button', className: 'dsh-wc-chip', disabled: running, onClick: () => controller.setTtlForm({ pointsText: preset.points }) }, preset.label)),
      ),
      h('div', { className: 'dsh-wc-row' },
        h(Check, { checked: form.baseline, disabled: running, label: '基线校验（预热后 5 秒复测，排除「根本不支持缓存」）', onChange: (value) => controller.setTtlForm({ baseline: value }) }),
        h(Check, { checked: form.renewal, disabled: running, label: '滑动续期验证（同一前缀探测两次）', onChange: (value) => controller.setTtlForm({ renewal: value }) }),
        form.renewal ? h(Field, { label: '续期探测时间点（相对预热，秒）' },
          h('input', { className: 'dsh-wc-input', style: { width: '140px' }, disabled: running, value: form.renewalProbesText, onChange: (event) => controller.setTtlForm({ renewalProbesText: event.target.value }) }),
        ) : null,
      ),
      h('div', { className: 'dsh-wc-actions' },
        h('button', {
          type: 'button',
          className: 'dsh-wc-btn dsh-wc-btn-primary',
          disabled: running || state.busy || provider === null || model === null,
          onClick: () => void controller.startTtl(),
        }, state.busy ? '提交中…' : '开始缓存寿命探测'),
        running ? h('button', { type: 'button', className: 'dsh-wc-btn dsh-wc-btn-danger', onClick: () => void controller.cancelJob(job.id) }, '停止探测') : null,
        h('span', { className: 'dsh-wc-hint' }, `预计 ${requestCount} 次请求，并行等待约 ${formatDuration(waitSeconds)}（各时间点同时预热、各自到点复测，含每次请求耗时）`),
      ),
    ),
    job === null ? h('div', { className: 'dsh-wc-empty' }, '还没有缓存寿命探测记录。选择渠道和模型后点击「开始缓存寿命探测」。') : h(React.Fragment, null,
      h('div', { className: 'dsh-wc-card' },
        h('div', { className: 'dsh-wc-card-title' },
          h('span', null, '当前 / 最近任务'),
          h(StatusBadge, { status: job.status }),
          h('span', { className: 'dsh-wc-muted' }, `${job.providerName ?? job.provider} / ${job.modelName ?? job.model}`),
          h('span', { className: 'dsh-wc-muted' }, formatTime(job.createdAt)),
        ),
        job.error && job.status !== 'done' ? h('div', { className: 'dsh-wc-error' }, `${job.error.code ?? ''}：${job.error.message ?? ''}`) : null,
        h('div', { className: 'dsh-wc-table-wrap' },
          h('table', { className: 'dsh-wc-table' },
            h('thead', null, h('tr', null, ['项目', '计划等待', '状态', '预热 prompt', '复测 cacheRead', '命中率', '实际等待'].map((label) => h('th', { key: label }, label)))),
            h('tbody', null, job.items.map((item) => {
              const status = ttlItemState(item, now)
              const last = item.probes[item.probes.length - 1]
              return h('tr', { key: item.key },
                h('td', null, item.label),
                h('td', { className: 'dsh-wc-num' }, formatDuration(item.delaySeconds)),
                h('td', null, h(Badge, { tone: status.tone }, status.text)),
                h('td', { className: 'dsh-wc-num' }, item.warmSummary ? formatTokens(item.warmSummary.promptTotal) : '—'),
                h('td', { className: 'dsh-wc-num' }, last?.ok ? formatTokens(last.cacheReadTokens) : '—'),
                h('td', { className: 'dsh-wc-num' }, last?.ok ? formatPercent(last.hitRatio) : '—'),
                h('td', { className: 'dsh-wc-num' }, last?.ok ? formatDuration(last.actualElapsedSeconds) : '—'),
              )
            })),
          ),
        ),
        etaHint(job, now),
        job.items.some((item) => item.kind === 'renewal' && item.probes.length > 0) ? h('div', { className: 'dsh-wc-detail' },
          job.items.find((item) => item.kind === 'renewal').probes.map((probe, index) => `第 ${index + 1} 次探测（${formatDuration(probe.plannedSeconds)}）：${probe.ok ? (probe.hit ? '命中' : '未命中') : `失败 ${probe.error?.message ?? ''}`}`).join('；'),
        ) : null,
      ),
      h(TtlResultCard, { job, now }),
    ),
  )
}

function AuditResultCard({ job }) {
  const summary = job.summary
  if (summary === null || summary === undefined) return null
  const tone = summary.verdict === 'clean' ? 'good' : summary.verdict === 'inflated' ? 'bad' : summary.verdict === 'suspect' ? 'warn' : 'muted'
  const severityTone = (severity) => (severity === 'critical' ? 'bad' : severity === 'warn' ? 'warn' : severity === 'ok' ? 'good' : 'muted')
  const severityLabel = { critical: '严重', warn: '可疑', info: '提示', ok: '正常' }
  const inputRows = summary.rows.filter((row) => row.kind === 'input')
  const outputRows = summary.rows.filter((row) => row.kind === 'output')
  const check = summary.cacheCheck
  return h('div', { className: 'dsh-wc-card' },
    h('div', { className: 'dsh-wc-card-title' },
      h('span', null, '审计结论'),
      h(Badge, { tone }, VERDICT_LABELS[summary.verdict] ?? summary.verdict),
    ),
    h('div', { className: 'dsh-wc-headline' }, summary.headline),
    h('div', { className: 'dsh-wc-kpis' },
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, `输入计费膨胀（${summary.inputInflation?.source === 'reference' ? '参考渠道实测' : '本地参考区间估算'}）`),
        h('span', { className: 'dsh-wc-kpi-value' }, summary.inputInflation === null ? '—' : formatRatio(summary.inputInflation.value)),
      ),
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '等效倍率（标称 × 输入膨胀）'),
        h('span', { className: 'dsh-wc-kpi-value' }, summary.effectiveMultiplier === null ? '—' : `${formatRatio(summary.effectiveMultiplier.effective)}`),
        summary.effectiveMultiplier === null ? null : h('span', { className: 'dsh-wc-hint' }, `标称 ${summary.effectiveMultiplier.claimed}× · 区间 ${formatRatio(summary.effectiveMultiplier.min)}–${formatRatio(summary.effectiveMultiplier.max)}`),
      ),
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '缓存计费核对'),
        h('span', { className: 'dsh-wc-kpi-value' }, check === null ? '未启用' : check.status === 'ok' ? '自洽' : check.status === 'double-charge' ? '疑似重复计费' : check.status === 'partial-charge' ? '偏高' : check.status === 'no-hit' ? '未命中' : '未完成'),
      ),
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '请求 / 耗时'),
        h('span', { className: 'dsh-wc-kpi-value' }, `${summary.stats.requests} 次`),
        h('span', { className: 'dsh-wc-hint' }, `prompt ${formatTokens(summary.stats.promptTokens)} · 输出 ${formatTokens(summary.stats.outputTokens)} · ${formatDuration(summary.stats.durationSeconds)}`),
      ),
    ),
    h('div', { className: 'dsh-wc-findings' }, summary.findings.map((finding) => h('div', { key: finding.id, className: 'dsh-wc-finding' },
      h(Badge, { tone: severityTone(finding.severity) }, severityLabel[finding.severity] ?? finding.severity),
      h('div', null,
        h('div', { className: 'dsh-wc-finding-title' }, finding.title),
        h('div', { className: 'dsh-wc-detail' }, finding.detail),
      ),
    ))),
    inputRows.length === 0 ? null : h('div', { className: 'dsh-wc-table-wrap' },
      h('table', { className: 'dsh-wc-table' },
        h('thead', null, h('tr', null, ['输入探针', '上报 prompt', '参考区间', '上报/期望', '参考渠道比', '判定'].map((label) => h('th', { key: label }, label)))),
        h('tbody', null, inputRows.map((row) => h('tr', { key: row.key },
          h('td', null, row.label),
          row.status === 'ok'
            ? h('td', { className: 'dsh-wc-num' }, formatTokens(row.reported.promptTotal))
            : h('td', { className: 'dsh-wc-muted' }, row.status === 'no-usage' ? '无 usage' : `失败：${row.error?.message ?? ''}`),
          row.status === 'ok' ? h('td', { className: 'dsh-wc-num' }, `${formatTokens(row.estimate.low)}–${formatTokens(row.estimate.high)}`) : h('td', null, '—'),
          row.status === 'ok' ? h('td', { className: 'dsh-wc-num' }, formatRatio(row.ratio)) : h('td', null, '—'),
          row.status === 'ok' && row.reference ? h('td', { className: 'dsh-wc-num' }, formatRatio(row.reference.ratio)) : h('td', null, '—'),
          h('td', null, row.flags.length === 0 ? h(Badge, { tone: 'good' }, '正常') : h(Badge, { tone: severityTone(row.severity) }, row.flags.join(', '))),
        ))),
      ),
    ),
    outputRows.length === 0 ? null : h('div', { className: 'dsh-wc-table-wrap' },
      h('table', { className: 'dsh-wc-table' },
        h('thead', null, h('tr', null, ['输出探针', '上报 output', 'max_tokens', '实际内容（正文+思考）', '参考区间', '判定'].map((label) => h('th', { key: label }, label)))),
        h('tbody', null, outputRows.map((row) => h('tr', { key: row.key },
          h('td', null, row.label),
          row.status === 'ok' ? h('td', { className: 'dsh-wc-num' }, formatTokens(row.reported.outputTokens)) : h('td', { className: 'dsh-wc-muted' }, row.status === 'no-usage' ? '无 usage' : `失败：${row.error?.message ?? ''}`),
          h('td', { className: 'dsh-wc-num' }, row.maxTokens ?? '—'),
          row.status === 'ok' ? h('td', null, `${row.content.chars} 字 / ${row.content.bytes} 字节（思考 ${row.content.reasoningChars} 字）`) : h('td', null, '—'),
          row.status === 'ok' ? h('td', { className: 'dsh-wc-num' }, `${formatTokens(row.estimate.low)}–${formatTokens(row.estimate.high)}`) : h('td', null, '—'),
          h('td', null, row.status === 'ok' ? (row.flags.length === 0 ? h(Badge, { tone: 'good' }, '正常') : h(Badge, { tone: severityTone(row.severity) }, row.flags.join(', '))) : '—'),
        ))),
      ),
    ),
    job.report ? h(ReportBlock, { text: job.report }) : null,
  )
}

function AuditTab({ state, controller, now }) {
  const provider = controller.selectedProvider()
  const model = controller.selectedModel()
  const job = state.activeAudit
  const running = job?.status === 'running'
  const form = state.auditForm
  const providers = state.catalog?.providers ?? []
  const referenceProvider = providers.find((entry) => entry.id === form.referenceProvider) ?? null
  const sizes = tryParseIntList(form.sizesText)
  const inputProbeCount = (Array.isArray(form.types) ? form.types.length : 0) * sizes.length
  const ownProbes = inputProbeCount + (form.includeOutput ? 2 : 0) + (form.includeCache ? 2 : 0)
  const hasReference = typeof form.referenceProvider === 'string' && form.referenceProvider.length > 0 && typeof form.referenceModel === 'string' && form.referenceModel.length > 0
  const toggleType = (type, checked) => {
    const current = Array.isArray(form.types) ? form.types : []
    const next = checked ? [...new Set([...current, type])] : current.filter((entry) => entry !== type)
    controller.setAuditForm({ types: next })
  }
  return h(React.Fragment, null,
    h('div', { className: 'dsh-wc-card' },
      h('div', { className: 'dsh-wc-card-title' }, '计费水分审计设置'),
      h('div', { className: 'dsh-wc-row' },
        h(Field, { label: '输入内容类型' },
          h('div', { className: 'dsh-wc-row', style: { gap: '10px' } },
            TYPE_OPTIONS.map(([type, label]) => h(Check, {
              key: type,
              checked: Array.isArray(form.types) && form.types.includes(type),
              disabled: running,
              label,
              onChange: (value) => toggleType(type, value),
            })),
          ),
        ),
        h(Field, { label: '输入长度（字符，逗号分隔）', hint: '至少 2 档才能检查长度线性' },
          h('input', { className: 'dsh-wc-input', style: { width: '180px' }, disabled: running, value: form.sizesText, onChange: (event) => controller.setAuditForm({ sizesText: event.target.value }) }),
        ),
        h(Field, { label: '标称倍率', hint: '用来换算等效倍率；未知填 1' },
          h('input', { className: 'dsh-wc-input', type: 'number', step: '0.1', min: '0.01', max: '1000', disabled: running, value: form.claimedMultiplier, onChange: (event) => controller.setAuditForm({ claimedMultiplier: event.target.value }) }),
        ),
        h(Field, { label: '单次超时（秒）' },
          h('input', { className: 'dsh-wc-input', type: 'number', min: 10, max: 300, disabled: running, value: form.timeout, onChange: (event) => controller.setAuditForm({ timeout: Number(event.target.value) }) }),
        ),
      ),
      h('div', { className: 'dsh-wc-row' },
        h(Check, { checked: form.includeOutput, disabled: running, label: '输出计数核对（max_tokens / 隐藏思考）', onChange: (value) => controller.setAuditForm({ includeOutput: value }) }),
        h(Check, { checked: form.includeCache, disabled: running, label: '缓存计费核对（命中后是否重复计费）', onChange: (value) => controller.setAuditForm({ includeCache: value }) }),
      ),
      h('div', { className: 'dsh-wc-row' },
        h(Field, { label: '参考渠道（可选，建议同模型官方/可信渠道）', hint: '逐条对比相同文本的输入 token；只对比输入探针' },
          h('div', { className: 'dsh-wc-row', style: { gap: '8px' } },
            h('select', {
              className: 'dsh-wc-select',
              disabled: running,
              value: form.referenceProvider ?? '',
              onChange: (event) => controller.setAuditForm({ referenceProvider: event.target.value, referenceModel: '' }),
            },
            h('option', { value: '' }, '不使用参考渠道'),
            selectOptionsForProviders(providers).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
            h('select', {
              className: 'dsh-wc-select',
              disabled: running || referenceProvider === null,
              value: form.referenceModel ?? '',
              onChange: (event) => controller.setAuditForm({ referenceModel: event.target.value }),
            },
            h('option', { value: '' }, referenceProvider === null ? '先选参考渠道' : '选择参考模型'),
            modelsOptionsFor(referenceProvider).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
          ),
        ),
      ),
      h('div', { className: 'dsh-wc-actions' },
        h('button', {
          type: 'button',
          className: 'dsh-wc-btn dsh-wc-btn-primary',
          disabled: running || state.busy || provider === null || model === null,
          onClick: () => void controller.startAudit(),
        }, state.busy ? '提交中…' : '开始计费水分审计'),
        running ? h('button', { type: 'button', className: 'dsh-wc-btn dsh-wc-btn-danger', onClick: () => void controller.cancelJob(job.id) }, '停止审计') : null,
        h('span', { className: 'dsh-wc-hint' }, `预计 ${ownProbes} 次目标请求${hasReference ? ` + ${inputProbeCount} 次参考请求` : ''}；思考档位优先自动选 off`),
      ),
    ),
    job === null ? h('div', { className: 'dsh-wc-empty' }, '还没有计费水分审计记录。配置后点击「开始计费水分审计」。') : h(React.Fragment, null,
      h('div', { className: 'dsh-wc-card' },
        h('div', { className: 'dsh-wc-card-title' },
          h('span', null, '当前 / 最近任务'),
          h(StatusBadge, { status: job.status }),
          h('span', { className: 'dsh-wc-muted' }, `${job.providerName ?? job.provider} / ${job.modelName ?? job.model}`),
          h('span', { className: 'dsh-wc-muted' }, formatTime(job.createdAt)),
        ),
        job.error && job.status !== 'done' ? h('div', { className: 'dsh-wc-error' }, `${job.error.code ?? ''}：${job.error.message ?? ''}`) : null,
        h('div', { className: 'dsh-wc-table-wrap' },
          h('table', { className: 'dsh-wc-table' },
            h('thead', null, h('tr', null, ['探针', '状态', '上报 prompt', '上报 output', '参考 prompt', '说明'].map((label) => h('th', { key: label }, label)))),
            h('tbody', null, job.probes.map((probe) => {
              const result = probe.result
              const statusTone = !result ? (probe.phase === 'probing' ? 'info' : 'muted') : result.ok ? 'good' : 'bad'
              const statusText = !result ? (probe.phase === 'probing' ? '请求中…' : '等待') : result.ok ? '完成' : `失败：${result.error?.message ?? ''}`
              return h('tr', { key: probe.key },
                h('td', null, probe.label),
                h('td', null, h(Badge, { tone: statusTone }, statusText)),
                h('td', { className: 'dsh-wc-num' }, result?.ok ? formatTokens(result.promptTotal) : '—'),
                h('td', { className: 'dsh-wc-num' }, result?.ok ? formatTokens(result.outputTokens) : '—'),
                h('td', { className: 'dsh-wc-num' }, probe.reference?.ok ? formatTokens(probe.reference.promptTotal) : '—'),
                h('td', { className: 'dsh-wc-muted' }, result?.ok ? `未缓存 ${formatTokens(result.inputTokens)} / 缓存读 ${formatTokens(result.cacheReadTokens)} / 缓存写 ${formatTokens(result.cacheWriteTokens)}` : ''),
              )
            })),
          ),
        ),
        etaHint(job, now),
      ),
      h(AuditResultCard, { job }),
    ),
  )
}

function FingerprintResultCard({ job }) {
  const summary = job.summary
  if (summary === null || summary === undefined) return null
  const tone = summary.verdict === 'match' ? 'good' : summary.verdict === 'mismatch' ? 'bad' : summary.verdict === 'suspicious' ? 'warn' : 'muted'
  const severityTone = (severity) => (severity === 'critical' ? 'bad' : severity === 'warn' ? 'warn' : severity === 'ok' ? 'good' : 'muted')
  const severityLabel = { critical: '严重', warn: '可疑', info: '提示', ok: '正常' }
  const identityRows = summary.rows.filter((row) => row.kind === 'identity')
  const tokenizer = summary.tokenizer ?? null
  const tokenizerRatio = tokenizer === null ? null : (tokenizer.medianRatio ?? tokenizer.medianEstimateRatio ?? tokenizer.reference?.ratio ?? tokenizer.ratio ?? null)
  const tokenizerHint = tokenizer?.medianRatio !== null && tokenizer?.medianRatio !== undefined
    ? '目标 / 参考渠道（中位数）'
    : tokenizer?.medianEstimateRatio !== null && tokenizer?.medianEstimateRatio !== undefined
      ? '上报 / 期望（中位数）'
      : tokenizer?.reference
        ? '目标 / 参考渠道'
        : '上报 / 期望'
  const envelope = summary.envelope ?? {}
  return h('div', { className: 'dsh-wc-card' },
    h('div', { className: 'dsh-wc-card-title' },
      h('span', null, '指纹结论'),
      h(Badge, { tone }, VERDICT_LABELS[summary.verdict] ?? summary.verdict),
    ),
    h('div', { className: 'dsh-wc-headline' }, summary.headline),
    h('div', { className: 'dsh-wc-kpis' },
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '标称模型家族'),
        h('span', { className: 'dsh-wc-kpi-value' }, summary.claimedFamily ?? '未知'),
      ),
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '响应 model 字段'),
        h('span', { className: 'dsh-wc-kpi-value' }, envelope.responseModel ?? '—'),
        h('span', { className: 'dsh-wc-hint' }, envelope.responseId ? `id ${envelope.responseId}` : '未取得响应包络'),
      ),
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '分词器对比'),
        h('span', { className: 'dsh-wc-kpi-value' }, tokenizerRatio === null ? '—' : formatRatio(tokenizerRatio)),
        h('span', { className: 'dsh-wc-hint' }, tokenizerHint),
      ),
      h('div', { className: 'dsh-wc-kpi' },
        h('span', { className: 'dsh-wc-kpi-label' }, '请求 / 耗时'),
        h('span', { className: 'dsh-wc-kpi-value' }, `${summary.stats.requests} 次`),
        h('span', { className: 'dsh-wc-hint' }, `prompt ${formatTokens(summary.stats.promptTokens)} · 输出 ${formatTokens(summary.stats.outputTokens)} · ${formatDuration(summary.stats.durationSeconds)}`),
      ),
    ),
    h('div', { className: 'dsh-wc-findings' }, summary.findings.map((finding) => h('div', { key: finding.id, className: 'dsh-wc-finding' },
      h(Badge, { tone: severityTone(finding.severity) }, severityLabel[finding.severity] ?? finding.severity),
      h('div', null,
        h('div', { className: 'dsh-wc-finding-title' }, finding.title),
        h('div', { className: 'dsh-wc-detail' }, finding.detail),
      ),
    ))),
    identityRows.length === 0 ? null : h('div', { className: 'dsh-wc-table-wrap' },
      h('table', { className: 'dsh-wc-table' },
        h('thead', null, h('tr', null, ['身份探针', '模型回复', '识别家族', '参考渠道回复', '判定'].map((label) => h('th', { key: label }, label)))),
        h('tbody', null, identityRows.map((row) => h('tr', { key: row.key },
          h('td', null, row.label),
          row.status === 'ok' ? h('td', null, row.text || '（空）') : h('td', { className: 'dsh-wc-muted' }, `失败：${row.error?.message ?? ''}`),
          row.status === 'ok' ? h('td', null, row.family ?? '未知') : h('td', null, '—'),
          row.status === 'ok' && row.reference ? h('td', null, `${row.reference.text || '（空）'}（${row.reference.family ?? '未知'}）`) : h('td', null, '—'),
          h('td', null, row.status === 'ok' ? (row.flags.length === 0 ? h(Badge, { tone: 'good' }, '正常') : h(Badge, { tone: severityTone(row.severity) }, row.flags.join(', '))) : '—'),
        ))),
      ),
    ),
    tokenizer === null ? null : h('div', { className: 'dsh-wc-detail' },
      tokenizer.status === 'ok'
        ? (Array.isArray(tokenizer.samples) && tokenizer.samples.length > 0
          ? `分词器校准：${tokenizer.samples.length} 个样本${tokenizer.baseline?.status === 'ok' ? `（基线 ${formatTokens(tokenizer.baseline.reported.promptTotal)} token 已扣除）` : ''}；${tokenizer.medianRatio !== null && tokenizer.medianRatio !== undefined ? `目标/参考比值中位数 ${formatRatio(tokenizer.medianRatio)}${tokenizer.spread !== null && tokenizer.spread !== undefined ? `，样本波动 ${formatRatio(tokenizer.spread)}` : ''}` : `计数/期望中位数 ${formatRatio(tokenizer.medianEstimateRatio)}${tokenizer.spread !== null && tokenizer.spread !== undefined ? `，样本波动 ${formatRatio(tokenizer.spread)}` : ''}`}`
          : `分词器校准：${tokenizer.chars} 字符上报 ${formatTokens(tokenizer.reported.promptTotal)} token（期望约 ${formatTokens(tokenizer.estimate.expected)}）${tokenizer.reference ? `；参考渠道 ${formatTokens(tokenizer.reference.promptTotal)} token（比值 ${formatRatio(tokenizer.reference.ratio)}）` : ''}`)
        : `分词器校准：${tokenizer.status === 'no-usage' ? '无 usage' : '失败'}`,
    ),
    job.report ? h(ReportBlock, { text: job.report }) : null,
  )
}

function FingerprintTab({ state, controller, now }) {
  const provider = controller.selectedProvider()
  const model = controller.selectedModel()
  const job = state.activeFingerprint
  const running = job?.status === 'running'
  const form = state.fingerprintForm
  const providers = state.catalog?.providers ?? []
  const referenceProvider = providers.find((entry) => entry.id === form.referenceProvider) ?? null
  const hasReference = typeof form.referenceProvider === 'string' && form.referenceProvider.length > 0
    && typeof form.referenceModel === 'string' && form.referenceModel.length > 0
  const tokenizerSamples = Number(form.tokenizerSamples) || 3
  const probeCount = (form.includeIdentity ? 2 : 0) + (form.includeTokenizer ? tokenizerSamples + 1 : 0)
  return h(React.Fragment, null,
    h('div', { className: 'dsh-wc-card' },
      h('div', { className: 'dsh-wc-card-title' }, '模型指纹检测设置'),
      h('div', { className: 'dsh-wc-row' },
        h(Check, { checked: form.includeIdentity, disabled: running, label: '身份自述探针（模型名 / 开发方）', onChange: (value) => controller.setFingerprintForm({ includeIdentity: value }) }),
        h(Check, { checked: form.includeTokenizer, disabled: running, label: '分词器校准探针（多段文本对比 token 计数，含基线）', onChange: (value) => controller.setFingerprintForm({ includeTokenizer: value }) }),
        h(Field, { label: '分词器样本数（1–5）' },
          h('input', { className: 'dsh-wc-input', type: 'number', min: 1, max: 5, disabled: running || !form.includeTokenizer, value: form.tokenizerSamples, onChange: (event) => controller.setFingerprintForm({ tokenizerSamples: Number(event.target.value) }) }),
        ),
        h(Field, { label: '单次超时（秒）' },
          h('input', { className: 'dsh-wc-input', type: 'number', min: 10, max: 300, disabled: running, value: form.timeout, onChange: (event) => controller.setFingerprintForm({ timeout: Number(event.target.value) }) }),
        ),
      ),
      h('div', { className: 'dsh-wc-row' },
        h(Field, { label: '参考渠道（可选，建议同模型官方/可信渠道）', hint: '逐条对比身份自述与分词器计数；没有参考渠道时只凭响应元数据与自述判断' },
          h('div', { className: 'dsh-wc-row', style: { gap: '8px' } },
            h('select', {
              className: 'dsh-wc-select',
              disabled: running,
              value: form.referenceProvider ?? '',
              onChange: (event) => controller.setFingerprintForm({ referenceProvider: event.target.value, referenceModel: '' }),
            },
            h('option', { value: '' }, '不使用参考渠道'),
            selectOptionsForProviders(providers).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
            h('select', {
              className: 'dsh-wc-select',
              disabled: running || referenceProvider === null,
              value: form.referenceModel ?? '',
              onChange: (event) => controller.setFingerprintForm({ referenceModel: event.target.value }),
            },
            h('option', { value: '' }, referenceProvider === null ? '先选参考渠道' : '选择参考模型'),
            modelsOptionsFor(referenceProvider).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
          ),
        ),
      ),
      h('div', { className: 'dsh-wc-actions' },
        h('button', {
          type: 'button',
          className: 'dsh-wc-btn dsh-wc-btn-primary',
          disabled: running || state.busy || provider === null || model === null,
          onClick: () => void controller.startFingerprint(),
        }, state.busy ? '提交中…' : '开始模型指纹检测'),
        running ? h('button', { type: 'button', className: 'dsh-wc-btn dsh-wc-btn-danger', onClick: () => void controller.cancelJob(job.id) }, '停止检测') : null,
        h('span', { className: 'dsh-wc-hint' }, `预计 ${probeCount} 次目标请求${hasReference ? ` + ${probeCount} 次参考请求` : ''}；响应 model / id 字段仅 CLI 与 MCP 通道可核对`),
      ),
    ),
    job === null ? h('div', { className: 'dsh-wc-empty' }, '还没有模型指纹检测记录。选择渠道和模型后点击「开始模型指纹检测」。') : h(React.Fragment, null,
      h('div', { className: 'dsh-wc-card' },
        h('div', { className: 'dsh-wc-card-title' },
          h('span', null, '当前 / 最近任务'),
          h(StatusBadge, { status: job.status }),
          h('span', { className: 'dsh-wc-muted' }, `${job.providerName ?? job.provider} / ${job.modelName ?? job.model}`),
          h('span', { className: 'dsh-wc-muted' }, formatTime(job.createdAt)),
        ),
        job.error && job.status !== 'done' ? h('div', { className: 'dsh-wc-error' }, `${job.error.code ?? ''}：${job.error.message ?? ''}`) : null,
        h('div', { className: 'dsh-wc-table-wrap' },
          h('table', { className: 'dsh-wc-table' },
            h('thead', null, h('tr', null, ['探针', '状态', '上报 prompt', '上报 output', '参考 prompt', '说明'].map((label) => h('th', { key: label }, label)))),
            h('tbody', null, job.probes.map((probe) => {
              const result = probe.result
              const statusTone = !result ? (probe.phase === 'probing' ? 'info' : 'muted') : result.ok ? 'good' : 'bad'
              const statusText = !result ? (probe.phase === 'probing' ? '请求中…' : '等待') : result.ok ? '完成' : `失败：${result.error?.message ?? ''}`
              return h('tr', { key: probe.key },
                h('td', null, probe.label),
                h('td', null, h(Badge, { tone: statusTone }, statusText)),
                h('td', { className: 'dsh-wc-num' }, result?.ok ? formatTokens(result.promptTotal) : '—'),
                h('td', { className: 'dsh-wc-num' }, result?.ok ? formatTokens(result.outputTokens) : '—'),
                h('td', { className: 'dsh-wc-num' }, probe.reference?.ok ? formatTokens(probe.reference.promptTotal) : '—'),
                h('td', { className: 'dsh-wc-muted' }, result?.ok ? (probe.kind === 'identity' ? (result.textPreview ?? '').slice(0, 80) : `响应 model ${result.responseModel ?? '—'}`) : ''),
              )
            })),
          ),
        ),
        etaHint(job, now),
      ),
      h(FingerprintResultCard, { job }),
    ),
  )
}

function HistoryTab({ state, controller }) {
  const jobs = state.history
  const selected = state.selectedJob
  return h(React.Fragment, null,
    h('div', { className: 'dsh-wc-card' },
      h('div', { className: 'dsh-wc-card-title' }, '历史记录（最近 20 条）'),
      jobs.length === 0 ? h('div', { className: 'dsh-wc-empty' }, '暂无历史记录。') : jobs.map((entry) => h('div', { key: entry.id, className: 'dsh-wc-history-row' },
        h('div', { className: 'dsh-wc-history-main' },
          h('div', { className: 'dsh-wc-history-title' },
            h(Badge, { tone: KIND_TONES[entry.kind] ?? 'muted' }, KIND_LABELS[entry.kind] ?? entry.kind),
            ' ',
            `${entry.providerName ?? entry.provider} / ${entry.modelName ?? entry.model}`,
          ),
          h('div', { className: 'dsh-wc-history-meta' },
            `${formatTime(entry.createdAt)} · ${STATUS_LABELS[entry.status] ?? entry.status}`,
            entry.headline ? ` · ${entry.headline}` : '',
          ),
        ),
        h('div', { className: 'dsh-wc-actions' },
          h('button', { type: 'button', className: 'dsh-wc-btn', onClick: () => void controller.selectHistoryJob(entry.id) }, '查看'),
          entry.status === 'running' ? h('button', { type: 'button', className: 'dsh-wc-btn dsh-wc-btn-danger', onClick: () => void controller.cancelJob(entry.id) }, '停止') : null,
          entry.status !== 'running' ? h('button', { type: 'button', className: 'dsh-wc-btn dsh-wc-btn-danger', onClick: () => void controller.removeJob(entry.id) }, '删除') : null,
        ),
      )),
    ),
    selected === null ? null : h('div', { className: 'dsh-wc-card' },
      h('div', { className: 'dsh-wc-card-title' },
        h('span', null, '历史详情'),
        h(StatusBadge, { status: selected.status }),
        h('span', { className: 'dsh-wc-muted' }, `${selected.providerName ?? selected.provider} / ${selected.modelName ?? selected.model} · ${formatTime(selected.createdAt)}`),
      ),
      selected.error && selected.status !== 'done' ? h('div', { className: 'dsh-wc-error' }, `${selected.error.code ?? ''}：${selected.error.message ?? ''}`) : null,
      selected.report ? h(ReportBlock, { text: selected.report, label: '完整文本报告（默认展开）' }) : h('div', { className: 'dsh-wc-empty' }, '该任务没有报告（可能被取消或中断）。'),
    ),
  )
}

function PanelPage({ controller }) {
  const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  React.useEffect(() => {
    void controller.ensureCatalog()
  }, [controller])
  const [, setTick] = React.useState(0)
  const anyRunning = state.activeTtl?.status === 'running' || state.activeAudit?.status === 'running' || state.activeFingerprint?.status === 'running'
  React.useEffect(() => {
    if (!anyRunning) return undefined
    const timer = setInterval(() => setTick((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [anyRunning])

  const now = Date.now()
  const providers = state.catalog?.providers ?? []
  const provider = controller.selectedProvider()
  const model = controller.selectedModel()
  const efforts = provider !== null && model !== null ? controller.effortsOf(provider.id, model.id) : []
  const tabs = [
    ['ttl', '缓存寿命'],
    ['audit', '计费水分'],
    ['fingerprint', '模型指纹'],
    ['history', `历史${state.history.length > 0 ? `（${state.history.length}）` : ''}`],
  ]

  return h('div', { className: 'dsh-wc-page', 'data-dsh-plugin': 'water-check' },
    h('div', { className: 'dsh-wc-shell' },
      h('header', { className: 'dsh-wc-header' },
        h('div', null,
          h('h1', { className: 'dsh-wc-title' }, '中转站水分检测'),
          h('p', { className: 'dsh-wc-subtitle' }, '实测提示词缓存寿命（TTL 区间）+ 审计 token 计费水分与等效倍率 + 检测模型指纹是否与标称一致。探测只走本页接口，不改会话模型，也不读取或打印 API Key。'),
        ),
        h('div', { className: 'dsh-wc-pickers' },
          h(Picker, {
            label: '渠道',
            value: provider?.id ?? '',
            options: selectOptionsForProviders(providers),
            placeholder: state.catalogLoading ? '加载渠道中…' : '无可用渠道',
            onChange: (value) => controller.setProvider(value),
          }),
          h(Picker, {
            label: '模型',
            value: model?.id ?? '',
            options: modelsOptionsFor(provider),
            placeholder: modelsOptionsFor(provider).length === 0 ? '无可用模型' : '选择模型',
            onChange: (value) => controller.setModel(value),
          }),
          efforts.length === 0 ? null : h(Picker, {
            label: '思考',
            value: state.reasoning ?? '',
            options: effortOptions(efforts),
            onChange: (value) => controller.setReasoning(value),
          }),
          h('button', { type: 'button', className: 'dsh-wc-btn', onClick: () => void controller.refreshAll() }, '刷新渠道'),
        ),
      ),
      state.catalogError ? h('div', { className: 'dsh-wc-error' }, `加载渠道失败：${state.catalogError}`) : null,
      state.error ? h('div', { className: 'dsh-wc-error' }, state.error) : null,
      h('div', { className: 'dsh-wc-tabs' }, tabs.map(([id, label]) => h('button', {
        key: id,
        type: 'button',
        className: 'dsh-wc-tab',
        'data-active': state.tab === id ? 'true' : 'false',
        onClick: () => controller.setTab(id),
      }, label))),
      state.tab === 'ttl' ? h(TtlTab, { state, controller, now }) : null,
      state.tab === 'audit' ? h(AuditTab, { state, controller, now }) : null,
      state.tab === 'fingerprint' ? h(FingerprintTab, { state, controller, now }) : null,
      state.tab === 'history' ? h(HistoryTab, { state, controller }) : null,
      h('div', { className: 'dsh-wc-footer' },
        '注意：所有探针都会发送真实计费请求。TTL 探测会按时间点并行等待（各时间点独立前缀），请保持 DSH 运行；宿主重启后未完成任务会从待执行项继续。缓存结论受上游负载/淘汰策略影响，属于实测观察。',
      ),
    ),
  )
}

function DropletIcon({ size = 16, entry }) {
  return h('svg', {
    'data-dsh-panel-entry': entry,
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    'aria-hidden': 'true',
  },
  h('path', { d: 'M8 1.8c1.9 2.2 3.3 3.9 3.3 5.7a3.3 3.3 0 1 1-6.6 0c0-1.8 1.4-3.5 3.3-5.7Z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
  h('path', { d: 'M2.2 12.7c1.1 0 1.1-.9 2.2-.9s1.1.9 2.2.9 1.1-.9 2.2-.9 1.1.9 2.2.9 1.1-.9 2.2-.9 1.1.9 2.2.9', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round', opacity: 0.75 }),
  )
}

/** Sidebar panel glyph. */
function PanelIcon({ size = 16 }) {
  return h(DropletIcon, { size, entry: PANEL_ID })
}

/** Services read before mounting the seats. */
export const inject = ['slots', 'locale', 'layout']

/**
 * Activate the browser half.
 * @param ctx - Web client root context.
 */
export function apply(ctx) {
  let layout
  try {
    layout = ctx.get('layout')
  } catch {
    layout = undefined
  }
  if (layout === undefined) console.warn('[water-check] layout service is absent; the page cannot be selected')
  const controller = createController({ layout })
  ctx.effect(() => {
    const unstyle = installStyles()
    return () => {
      unstyle()
      controller.dispose()
    }
  }, 'dsh-water-check: styles and controller')

  ctx.effect(
    () => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 42,
      label: () => '水分检测',
    }, PanelIcon)),
    'dsh-water-check: sidebar entry',
  )

  ctx.effect(
    () => ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      inject: () => ({ controller }),
    }, PanelPage)),
    'dsh-water-check: page',
  )

  const OpenButton = function OpenButton() {
    const ref = React.useRef(null)
    return h('span', { className: 'dsh-wc-pill', 'data-composer-stat': PANEL_ID },
      h('button', {
        ref,
        className: 'dsh-wc-pill-button',
        type: 'button',
        title: '打开中转站水分检测页面',
        'aria-label': '水分检测',
        onClick: () => {
          const root = ref.current?.closest?.(`[${SESSION_ATTRIBUTE}]`)
          const sessionId = root?.getAttribute?.(SESSION_ATTRIBUTE) ?? undefined
          controller.open(sessionId)
        },
      },
      h(DropletIcon, { size: 14 }),
      h('span', { className: 'dsh-wc-pill-label' }, '水分检测'),
      ),
    )
  }
  ctx.effect(
    () => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
      name: 'conversation.composer.dock',
      id: PANEL_ID,
      order: 3,
    }, OpenButton)),
    'dsh-water-check: composer button',
  )
}
