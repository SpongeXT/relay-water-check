import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import path from 'node:path'

async function loadClient() {
  const code = await readFile(path.resolve('lib/client.js'), 'utf8')
  let loaded
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore: (subscribe, get) => get(),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  }
  const fakeRequire = (name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ id, factory }) => {
          loaded = { id, exports: factory(fakeRequire) }
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    navigator: {},
  }
  vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })
  return loaded
}

test('client bundle: loads in ModuleLoader wrapper and registers three seats', async () => {
  const loaded = await loadClient()
  assert.equal(loaded.id, 'dsh-water-check')
  assert.equal(typeof loaded.exports.apply, 'function')
  assert.ok(loaded.exports.inject.includes('slots'))
  assert.equal(typeof loaded.exports.createController, 'function')

  const registered = []
  const ctx = {
    effect(fn) {
      fn()
    },
    get(name) {
      return name === 'layout' ? { selectPanel() {} } : undefined
    },
    slots: {
      inject(name, fn) {
        return fn()
      },
      register(spec, component) {
        registered.push({ spec, component })
        return () => {}
      },
    },
  }
  loaded.exports.apply(ctx)
  const names = registered.map((entry) => entry.spec.name)
  assert.ok(names.includes('sidebar.panellist'))
  assert.ok(names.includes('main'))
  assert.ok(names.includes('conversation.composer.dock'))
  const sidebar = registered.find((entry) => entry.spec.name === 'sidebar.panellist')
  const main = registered.find((entry) => entry.spec.name === 'main')
  assert.equal(sidebar.spec.id, 'water-check')
  assert.equal(main.spec.key, 'water-check')
})

test('client controller: loads catalog, starts a TTL job, polls and renders page', async () => {
  const loaded = await loadClient()
  const { createController } = loaded.exports
  const calls = []
  const job = {
    id: 'wc-1',
    kind: 'ttl',
    provider: 'p1',
    model: 'm1',
    providerName: '渠道一',
    modelName: 'm1',
    status: 'running',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    error: null,
    summary: null,
    report: null,
    options: { points: [60, 300], payloadChars: 12000, baseline: true, renewal: false },
    items: [
      { key: 'baseline', kind: 'baseline', label: '基线校验', delaySeconds: 5, probeTimes: [5], phase: 'waiting', warmSummary: { promptTotal: 1000, cacheWriteTokens: 0 }, warmFinishedAt: 1_700_000_000_000, probeAt: 1_700_000_005_000, probes: [], error: null },
    ],
  }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const json = (body) => ({ ok: true, status: 200, json: async () => body })
    if (url === 'api/dsh-water-check/catalog') {
      return json({
        ok: true,
        providers: [{
          id: 'p1',
          name: '渠道一',
          models: [{ id: 'm1', name: '模型一', reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }] } }],
        }],
        defaultRoute: { provider: 'p1', model: 'm1' },
      })
    }
    if (url === 'api/dsh-water-check/jobs') {
      return json({ ok: true, jobs: [{ id: 'wc-1', kind: 'ttl', provider: 'p1', model: 'm1', providerName: '渠道一', modelName: 'm1', status: 'running', createdAt: 1_700_000_000_000, startedAt: 1_700_000_000_000, finishedAt: null, headline: null, tag: null }], activeId: 'wc-1' })
    }
    if (url.startsWith('api/dsh-water-check/job?')) return json({ ok: true, job })
    if (url === 'api/dsh-water-check/start') {
      const body = JSON.parse(init.body)
      assert.equal(init.headers['x-dsh-water-check'], '1')
      assert.equal(body.kind, 'ttl')
      assert.equal(body.provider, 'p1')
      assert.equal(body.model, 'm1')
      assert.deepEqual(body.options.points, [60, 300])
      return json({ ok: true, job })
    }
    throw new Error(`unexpected url ${url}`)
  }
  const store = new Map()
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  }
  let openedPanel = null
  const controller = createController({ layout: { selectPanel: (id) => { openedPanel = id } }, fetchImpl, storage })
  controller.open('session-1')
  await new Promise((resolve) => setTimeout(resolve, 10))
  const snapshot = controller.getSnapshot()
  assert.equal(openedPanel, 'water-check')
  assert.equal(snapshot.provider, 'p1')
  assert.equal(snapshot.model, 'm1')
  assert.equal(snapshot.activeTtl.id, 'wc-1')
  assert.equal(snapshot.history.length, 1)
  assert.equal(snapshot.reasoning, '')

  controller.setReasoning('off')
  controller.setTtlForm({ pointsText: '60,300' })
  await controller.startTtl()
  assert.ok(calls.some((entry) => entry.url === 'api/dsh-water-check/start'))
  assert.equal(controller.getSnapshot().activeTtl.id, 'wc-1')
  controller.dispose()

  // The main-slot component renders with a live controller snapshot.
  const main = (await (async () => {
    const registered = []
    loaded.exports.apply({
      effect(fn) { fn() },
      get(name) { return name === 'layout' ? { selectPanel() {} } : undefined },
      slots: { inject: (name, fn) => fn(), register: (spec, component) => { registered.push({ spec, component }); return () => {} } },
    })
    return registered.find((entry) => entry.spec.name === 'main').component
  })())
  const tree = main({ controller })
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-dsh-plugin'], 'water-check')
})

test('client controller: starts a fingerprint job and renders the fingerprint tab', async () => {
  const loaded = await loadClient()
  const { createController } = loaded.exports
  const calls = []
  const job = {
    id: 'wc-fp',
    kind: 'fingerprint',
    provider: 'p1',
    model: 'm1',
    providerName: '渠道一',
    modelName: 'm1',
    status: 'running',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    error: null,
    summary: null,
    report: null,
    options: { includeIdentity: true, includeTokenizer: true, timeout: 120, reference: null },
    probes: [
      { key: 'identity-self', kind: 'identity', subtype: 'self', label: '身份自述 · 模型名', maxTokens: 48, phase: 'pending', result: null, reference: null, referenceError: null, error: null },
    ],
  }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const json = (body) => ({ ok: true, status: 200, json: async () => body })
    if (url === 'api/dsh-water-check/catalog') {
      return json({
        ok: true,
        providers: [{ id: 'p1', name: '渠道一', models: [{ id: 'm1', name: '模型一' }] }],
        defaultRoute: { provider: 'p1', model: 'm1' },
      })
    }
    if (url === 'api/dsh-water-check/jobs') {
      return json({ ok: true, jobs: [{ id: 'wc-fp', kind: 'fingerprint', provider: 'p1', model: 'm1', providerName: '渠道一', modelName: 'm1', status: 'running', createdAt: 1_700_000_000_000, startedAt: 1_700_000_000_000, finishedAt: null, headline: null, tag: null }], activeId: 'wc-fp' })
    }
    if (url.startsWith('api/dsh-water-check/job?')) return json({ ok: true, job })
    if (url === 'api/dsh-water-check/start') {
      const body = JSON.parse(init.body)
      assert.equal(body.kind, 'fingerprint')
      assert.equal(body.options.includeIdentity, true)
      assert.equal(body.options.includeTokenizer, true)
      return json({ ok: true, job })
    }
    throw new Error(`unexpected url ${url}`)
  }
  const store = new Map()
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  }
  const controller = createController({ layout: { selectPanel() {} }, fetchImpl, storage })
  controller.open('session-1')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(controller.getSnapshot().activeFingerprint.id, 'wc-fp')
  controller.setTab('fingerprint')
  assert.equal(controller.getSnapshot().tab, 'fingerprint')
  controller.setFingerprintForm({ includeTokenizer: false })
  await controller.startFingerprint()
  assert.ok(calls.some((entry) => entry.url === 'api/dsh-water-check/start'))
  controller.dispose()

  const registered = []
  loaded.exports.apply({
    effect(fn) { fn() },
    get(name) { return name === 'layout' ? { selectPanel() {} } : undefined },
    slots: { inject: (name, fn) => fn(), register: (spec, component) => { registered.push({ spec, component }); return () => {} } },
  })
  const main = registered.find((entry) => entry.spec.name === 'main').component
  const tree = main({ controller })
  assert.equal(tree.type, 'div')
})
