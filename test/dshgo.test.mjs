import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createFakeLlm } from './helpers.mjs'
import {
  PANEL_ID,
  STRIP_ID,
  attachDshGo,
  buildPanelView,
  buildSnapshot,
  buildStripData,
  clipChars,
  clipReport,
  defaultFormState,
  hasComponent,
  mergeFormValues,
} from '../src/core/dshgo.mjs'
import { JobManager } from '../src/core/jobs.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const V2_COMPONENTS = [
  'stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout', 'options', 'confirm',
  'list', 'keyValue', 'progress', 'table', 'actions', 'image',
  'textField', 'number', 'stepper', 'toggle', 'slider', 'select', 'segmented', 'chips', 'date', 'time',
  'rating', 'form', 'tabs', 'collapsible', 'accordion', 'carousel', 'timeline', 'grid', 'badge', 'tag',
  'avatar', 'codeBlock', 'divider', 'spacer', 'emptyState', 'gallery',
]
const V1_COMPONENTS = [
  'stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout', 'options', 'confirm',
  'list', 'keyValue', 'progress', 'table', 'actions', 'image',
]
const KNOWN_ICONS = new Set([
  'chart', 'clock', 'wrench', 'stop', 'copy', 'refresh', 'delete', 'job',
])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(15)
  }
  return false
}

function fakeLlm() {
  const fake = createFakeLlm(() => ({ usage: { inputTokens: 60, outputTokens: 1 }, text: 'OK' }))
  return {
    calls: fake.calls,
    prepareCall: fake.prepareCall,
    listProviders: () => [{ id: 'p', name: '渠道P' }, { id: 'q', name: '渠道Q' }, { id: 'broken', name: '坏渠道' }],
    listModels: async (provider) => {
      if (provider === 'broken') throw new Error('listModels failed')
      if (provider === 'q') return [{ id: 'qm', name: '模型Q' }]
      return [{ id: 'm1', name: '模型M1' }, { id: 'm2', name: '模型M2' }]
    },
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }] } }),
  }
}

function walkView(node, visit, depth = 0) {
  if (Array.isArray(node)) {
    for (const item of node) walkView(item, visit, depth)
    return
  }
  if (node === null || typeof node !== 'object') return
  visit(node, depth)
  if (Array.isArray(node.children)) for (const child of node.children) walkView(child, visit, depth + 1)
  if (Array.isArray(node.items)) for (const item of node.items) walkView(item, visit, depth + 1)
}

function validateViewBasics(view, { v2 = true } = {}) {
  const allowed = new Set(v2 ? V2_COMPONENTS : V1_COMPONENTS)
  const bindings = []
  const types = []
  let nodes = 0
  let maxDepth = 0
  walkView(view, (node, depth) => {
    nodes += 1
    maxDepth = Math.max(maxDepth, depth)
    if (node.type !== undefined) {
      assert.ok(allowed.has(node.type), `unexpected component ${node.type}`)
      types.push(node.type)
    }
    if (node.icon !== undefined) assert.ok(KNOWN_ICONS.has(node.icon), `unknown icon ${node.icon}`)
    if (typeof node.$ === 'string' && node.$.startsWith('data')) bindings.push(node.$)
    if (node.type === 'actions') assert.ok(node.items.length >= 1 && node.items.length <= 4)
    if (node.type === 'select' || node.type === 'chips' || node.type === 'segmented') {
      assert.ok(Array.isArray(node.options) && node.options.length >= 1)
      assert.ok(node.options.length <= 24)
      for (const option of node.options) assert.ok(typeof option.value === 'string' && option.value.length > 0)
    }
    if (['textField', 'number', 'toggle', 'chips', 'select', 'segmented'].includes(node.type)) {
      assert.ok(typeof node.label === 'string' && node.label.length > 0)
    }
    if (node.type === 'callout') assert.ok(['info', 'good', 'warn', 'bad'].includes(node.tone))
    if (node.type === 'list') assert.ok(Array.isArray(node.items) && node.items.length <= 50)
    if (node.type === 'form') {
      assert.ok(typeof node.submit === 'string' && node.submit.length > 0)
      assert.ok(Array.isArray(node.children))
    }
  })
  const json = JSON.stringify(view)
  assert.ok(Buffer.byteLength(json, 'utf8') <= 32 * 1024, 'view exceeds 32 KiB')
  assert.ok(nodes <= 120, `view has ${nodes} nodes`)
  assert.ok(maxDepth <= 8, `view depth ${maxDepth}`)
  return { json, bindings, types, nodes, maxDepth }
}

function resolveBinding(data, binding) {
  const parts = binding.replace(/^data\./, '').split('.')
  let value = data
  for (const part of parts) {
    assert.ok(value !== null && value !== undefined && Object.hasOwn(value, part), `missing binding path ${binding}`)
    value = value[part]
  }
  return value
}

test('package.json carries a valid dsh-go manifest and DSH Go compatible engines range', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.engines.dsh, '>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0')
  const manifest = pkg.dshGo
  assert.equal(manifest.v, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(manifest), 'utf8') <= 16 * 1024)
  for (const title of [manifest.title, ...manifest.contributes.panels.map((panel) => panel.title)]) {
    assert.ok(title.zh.length > 0 && title.en.length > 0)
  }
  assert.ok(Array.from(manifest.title.zh).length <= 24)
  assert.equal(manifest.contributes['composer.strip'].length, 1)
  assert.equal(manifest.contributes.panels.length, 1)
  const ids = new Set()
  for (const entry of [...manifest.contributes['composer.strip'], ...manifest.contributes.panels]) {
    assert.match(entry.id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/)
    assert.equal(ids.has(entry.id), false)
    ids.add(entry.id)
  }
  const strip = manifest.contributes['composer.strip'][0]
  assert.equal(strip.id, STRIP_ID)
  assert.equal(strip.panel, PANEL_ID)
  assert.ok(Array.from(strip.text.zh).length <= 24)
  assert.ok(Array.from(strip.text.en).length <= 24)
  const panel = manifest.contributes.panels[0]
  assert.equal(panel.id, PANEL_ID)
  assert.ok(Array.from(panel.title.zh).length <= 16)
  assert.deepEqual(panel.placement, ['session.tab', 'features'])
  assert.equal(panel.presentation, 'sheet')
})

test('dsh-go panel view, snapshot, strip, and actions run through a fake bridge', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-dshgo-'))
  const llm = fakeLlm()
  const manager = new JobManager({ llm, storePath: path.join(dir, 'jobs.json') })
  const panelConfig = {}
  const stripRegistration = {}
  const refreshes = []
  const dshGo = {
    strip(id, fn) {
      stripRegistration.id = id
      stripRegistration.fn = fn
    },
    panel(id, config) {
      panelConfig.id = id
      Object.assign(panelConfig, config)
    },
    refresh(id, scope) {
      refreshes.push({ id, scope })
    },
  }
  const disposed = []
  const ctx = {
    llm,
    dshGo,
    logger: () => ({ warn() {}, info() {} }),
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposed.push(dispose)
      return dispose
    },
  }
  const detach = attachDshGo(ctx, manager)
  disposed.push(detach)

  try {
    assert.equal(stripRegistration.id, STRIP_ID)
    assert.equal(panelConfig.id, PANEL_ID)
    assert.equal(typeof panelConfig.view, 'function')
    assert.equal(typeof panelConfig.data, 'function')
    assert.equal(typeof panelConfig.actions.start, 'function')

    const scope = { sessionId: 's1' }
    const stripEmits = []
    const stopStrip = stripRegistration.fn(scope, (value) => stripEmits.push(value), { locale: 'zh-CN' })
    assert.equal(stripEmits[0].text, '水分检测')
    assert.equal(stripEmits[0].icon, 'chart')

    const panelEmits = []
    const stopData = panelConfig.data(scope, (value) => panelEmits.push(value))
    assert.ok(await waitFor(() => panelEmits.some((emit) => emit.form.provider === 'p' && emit.form.model === 'm1')))
    const initial = panelEmits[panelEmits.length - 1]
    assert.equal(initial.form.kind, 'ttl')
    assert.equal(initial.form.points, '60,300,900')
    assert.equal(initial.report, '')

    const capsV2 = { locale: 'zh-CN', components: V2_COMPONENTS }
    const view = panelConfig.view(scope, capsV2)
    assert.equal(view.v, 2)
    assert.equal(view.type, 'stack')
    assert.equal(view.title, '水分检测')
    const checked = validateViewBasics(view)
    for (const binding of checked.bindings) resolveBinding(initial, binding)
    const providerSelect = view.children.at(-1).items[0].children.find((child) => child.type === 'form')
      .children.find((child) => child.type === 'select')
    assert.deepEqual(providerSelect.options.map((option) => option.value), ['p', 'q'])
    assert.match(providerSelect.options[0].label, /渠道P/)
    assert.equal(hasComponent(capsV2, 'form'), true)

    const v1Caps = { locale: 'en-US', components: V1_COMPONENTS }
    const fallback = panelConfig.view(scope, v1Caps)
    assert.equal(fallback.v, undefined)
    assert.equal(fallback.title, 'Water Check')
    validateViewBasics(fallback, { v2: false })
    assert.equal(JSON.stringify(fallback).includes('"form"'), false)

    const providerEffect = panelConfig.actions.provider(scope, { locale: 'zh-CN', value: { bind: 'data.form.provider', value: 'q' } })
    assert.equal(providerEffect.refresh, true)
    assert.equal(providerEffect.patch.form.provider, 'q')
    assert.equal(providerEffect.patch.form.model, 'qm')
    const qView = panelConfig.view(scope, capsV2)
    const qModelSelect = qView.children.at(-1).items[0].children.find((child) => child.type === 'form')
      .children.find((child) => child.type === 'select' && child.label === '模型')
    assert.deepEqual(qModelSelect.options.map((option) => option.value), ['qm'])
    panelConfig.actions.provider(scope, { locale: 'zh-CN', value: { bind: 'data.form.provider', value: 'p' } })

    const kindEffect = panelConfig.actions.kind(scope, { locale: 'zh-CN', value: { bind: 'data.form.kind', value: 'audit' } })
    assert.equal(kindEffect.refresh, true)
    const auditView = panelConfig.view(scope, capsV2)
    const auditTypes = validateViewBasics(auditView).types
    assert.ok(auditTypes.includes('chips'))
    assert.ok(auditTypes.includes('number'))

    const fieldEffect = panelConfig.actions.field(scope, {
      locale: 'zh-CN',
      value: { bind: 'data.form.sizes', value: '200' },
    })
    assert.deepEqual(fieldEffect, { patch: { form: { sizes: '200' } } })

    const started = panelConfig.actions.start(scope, {
      locale: 'zh-CN',
      value: {
        values: {
          'data.form.provider': 'p',
          'data.form.model': 'm1',
          'data.form.kind': 'audit',
          'data.form.sizes': '200',
          'data.form.inputTypes': ['en'],
          'data.form.includeOutput': false,
          'data.form.includeCache': false,
          'data.form.claimedMultiplier': 1,
        },
      },
    })
    assert.equal(started.pending.timeoutMs, 10_000)
    assert.equal(started.pending.label, '正在启动')
    const startEffect = await started.result()
    assert.deepEqual(startEffect, { toast: '检测已开始' })
    assert.ok(await waitFor(() => manager.list()[0]?.status === 'done', 3000))
    const job = manager.get(manager.list()[0].id)
    assert.equal(job.kind, 'audit')
    assert.equal(job.reasoning, 'off')
    assert.ok(job.report.includes('计费水分审计'))

    assert.ok(await waitFor(() => panelEmits.some((emit) => emit.report.includes('计费水分审计'))))
    const doneSnapshot = panelEmits[panelEmits.length - 1]
    assert.match(doneSnapshot.statusLine, /审计 · 已完成/)
    assert.ok(doneSnapshot.report.length <= 8000)
    assert.ok(Buffer.byteLength(JSON.stringify(doneSnapshot), 'utf8') <= 32 * 1024)

    assert.ok(await waitFor(() => stripEmits.at(-1).text !== '水分检测'))
    assert.ok(Array.from(stripEmits.at(-1).text).length <= 24)

    const copyEffect = panelConfig.actions.copyReport(scope, { locale: 'zh-CN' })
    assert.ok(copyEffect.copy.includes('计费水分审计'))
    assert.ok(copyEffect.copy.length <= 8000)
    assert.equal(copyEffect.toast, '已复制报告')

    const selectEffect = panelConfig.actions.selectJob(scope, { locale: 'zh-CN', value: { id: job.id } })
    assert.equal(selectEffect.refresh, true)
    assert.equal(panelConfig.actions.selectJob(scope, { locale: 'zh-CN', value: { id: 'nope' } }).toast, '任务不存在')

    const badStart = panelConfig.actions.start(scope, {
      locale: 'zh-CN',
      value: { values: { 'data.form.provider': 'p', 'data.form.model': 'nope', 'data.form.kind': 'ttl' } },
    })
    const badResult = await badStart.result()
    assert.equal(badResult.toast, '启动失败')
    assert.ok(await waitFor(() => panelEmits.some((emit) => /未找到模型 nope/.test(emit.errorNotice))))
    assert.equal(manager.list().length, 1)

    const cancelEffect = panelConfig.actions.cancel(scope, { locale: 'zh-CN' })
    assert.equal(cancelEffect.toast, '没有运行中的任务')

    const deleteEffect = panelConfig.actions.deleteJob(scope, { locale: 'zh-CN', value: { id: job.id } })
    assert.equal(typeof deleteEffect.result, 'function')
    const deleteResult = await deleteEffect.result()
    assert.equal(deleteResult.toast, '已删除')
    assert.equal(manager.get(job.id), undefined)
    assert.equal(manager.list().length, 0)

    const refreshBefore = refreshes.length
    const refreshEffect = panelConfig.actions.refresh(scope, { locale: 'zh-CN' })
    assert.equal(refreshEffect.refresh, true)
    assert.ok(refreshBefore >= 0)
    assert.ok(await waitFor(() => refreshes.some((entry) => entry.id === PANEL_ID)))

    stopData()
    stopStrip()
  } finally {
    for (const dispose of disposed) if (typeof dispose === 'function') dispose()
    await manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('dsh-go pure helpers keep data within protocol budgets', () => {
  assert.equal(clipChars('一二三四五六', 5), '一二三四…')
  assert.equal(clipChars('短文本', 24), '短文本')
  const huge = `${'中'.repeat(7000)}\n${'A'.repeat(10_000)}`
  const clipped = clipReport(huge)
  assert.ok(Array.from(clipped).length <= 8000)
  assert.ok(Buffer.byteLength(clipped, 'utf8') <= 24_000)

  const merged = mergeFormValues({ form: defaultFormState(), selectedJobId: null, errorNotice: '' }, {
    'data.form.provider': 'q',
    'data.form.kind': 'audit',
    'data.form.renewal': true,
    'data.form.claimedMultiplier': '2.5',
    'data.form.inputTypes': ['en', 'bogus'],
    'data.form.unknown': 'ignored',
  })
  assert.equal(merged.provider, 'q')
  assert.equal(merged.kind, 'audit')
  assert.equal(merged.renewal, true)
  assert.equal(merged.claimedMultiplier, 2.5)
  assert.deepEqual(merged.inputTypes, ['en', 'bogus'])
  assert.equal('unknown' in merged, false)

  const dir = path.join(os.tmpdir(), `wc-dshgo-pure-${process.pid}`)
  const manager = new JobManager({ llm: {}, storePath: path.join(dir, 'jobs.json') })
  assert.deepEqual(buildStripData(manager, '水分检测'), { text: '水分检测', icon: 'chart', tone: 'muted' })
  const snapshot = buildSnapshot(manager, { form: defaultFormState(), selectedJobId: null, errorNotice: '  oops  ' })
  assert.equal(snapshot.statusLine, '暂无检测任务')
  assert.equal(snapshot.errorNotice, 'oops')
  const view = buildPanelView(manager, { form: defaultFormState(), selectedJobId: null, errorNotice: 'x' }, {
    providers: [],
    defaultRoute: null,
    loaded: false,
    loading: true,
    error: null,
  }, { locale: 'zh-CN', components: V2_COMPONENTS })
  validateViewBasics(view)
})

test('dsh-go panel: fingerprint kind renders and runs through the bridge', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-dshgo-fp-'))
  const llm = fakeLlm()
  const manager = new JobManager({ llm, storePath: path.join(dir, 'jobs.json') })
  const panelConfig = {}
  const dshGo = {
    strip() {},
    panel(id, config) {
      Object.assign(panelConfig, config)
    },
    refresh() {},
  }
  const ctx = { llm, dshGo, logger: () => ({ warn() {}, info() {} }), effect: (fn) => fn() }
  const detach = attachDshGo(ctx, manager)
  try {
    const scope = { sessionId: 'fp1' }
    const emits = []
    const stop = panelConfig.data(scope, (value) => emits.push(value))
    assert.ok(await waitFor(() => emits.some((emit) => emit.form.provider === 'p' && emit.form.model === 'm1')))
    const caps = { locale: 'zh-CN', components: V2_COMPONENTS }
    const kindEffect = panelConfig.actions.kind(scope, { locale: 'zh-CN', value: { bind: 'data.form.kind', value: 'fingerprint' } })
    assert.equal(kindEffect.refresh, true)
    const view = panelConfig.view(scope, caps)
    validateViewBasics(view)
    const form = view.children.at(-1).items[0].children.find((child) => child.type === 'form')
    assert.ok(form.children.some((child) => child.bind === 'data.form.includeIdentity'))
    assert.ok(form.children.some((child) => child.bind === 'data.form.includeTokenizer'))
    const started = panelConfig.actions.start(scope, {
      locale: 'zh-CN',
      value: {
        values: {
          'data.form.provider': 'p',
          'data.form.model': 'm1',
          'data.form.kind': 'fingerprint',
          'data.form.includeIdentity': true,
          'data.form.includeTokenizer': true,
        },
      },
    })
    const effect = await started.result()
    assert.deepEqual(effect, { toast: '检测已开始' })
    assert.ok(await waitFor(() => manager.list()[0]?.status === 'done', 3000))
    const job = manager.get(manager.list()[0].id)
    assert.equal(job.kind, 'fingerprint')
    assert.ok(job.report.includes('模型指纹检测'))
    stop()
  } finally {
    detach()
    await manager.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('host plugin injects dsh-go support only through the optional dshGo service', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-host-dshgo-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const host = await import('../lib/index.js')
    const injected = []
    const routes = []
    const disposers = []
    const scoped = {
      llm: fakeLlm(),
      logger: () => ({ warn() {}, info() {} }),
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      dshGo: {
        strip() {},
        panel() {},
        refresh() {},
      },
    }
    const ctx = {
      llm: scoped.llm,
      logger: () => ({ warn() {}, info() {} }),
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      inject(deps, callback) {
        injected.push(deps)
        callback(scoped)
      },
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    }
    host.apply(ctx)
    assert.deepEqual(injected, [['dshGo']])
    assert.equal(routes.length, 6)
    assert.ok(disposers.length >= 2)
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch {
        // ignore teardown races
      }
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(dir, { recursive: true, force: true })
  }
})
