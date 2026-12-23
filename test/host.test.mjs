import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createFakeLlm } from './helpers.mjs'

async function loadHost() {
  const module = await import('../lib/index.js')
  return module
}

test('host plugin: routes work end-to-end with a fake llm and store', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-host-'))
  process.env.DSH_HOME = dir
  const host = await loadHost()
  assert.equal(host.name, 'dsh-water-check')
  assert.deepEqual(host.inject, ['webServer', 'llm'])

  const fake = createFakeLlm(() => ({ usage: { inputTokens: 500, outputTokens: 2 }, text: 'OK' }))
  const llm = {
    calls: fake.calls,
    prepareCall: fake.prepareCall,
    listProviders: () => [{ id: 'p', name: '渠道P' }],
    listModels: async () => [{ id: 'm', name: '模型M' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }] } }),
  }
  const routes = []
  const disposers = []
  const ctx = {
    llm,
    logger: () => ({ info() {}, warn() {} }),
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  }
  host.apply(ctx)
  assert.deepEqual(routes.map((route) => route.path).sort(), [
    '/api/dsh-water-check/cancel',
    '/api/dsh-water-check/catalog',
    '/api/dsh-water-check/delete',
    '/api/dsh-water-check/job',
    '/api/dsh-water-check/jobs',
    '/api/dsh-water-check/start',
  ].sort())

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const route = routes.find((entry) => entry.kind === 'exact' && entry.path === pathname)
    if (route === undefined) {
      res.writeHead(404).end('{"ok":false}')
      return
    }
    void route.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const getJson = async (urlPath) => {
    const response = await fetch(`${base}${urlPath}`)
    return { status: response.status, body: await response.json() }
  }
  const postJson = async (urlPath, body, withHeader = true) => {
    const response = await fetch(`${base}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(withHeader ? { 'x-dsh-water-check': '1' } : {}) },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }

  try {
    const catalog = await getJson('/api/dsh-water-check/catalog')
    assert.equal(catalog.status, 200)
    assert.equal(catalog.body.ok, true)
    assert.equal(catalog.body.providers[0].id, 'p')
    assert.deepEqual(catalog.body.providers[0].models[0].reasoning.efforts.map((effort) => effort.id), ['off', 'low'])
    assert.deepEqual(catalog.body.defaultRoute, { provider: 'p', model: 'm' })

    const noHeader = await postJson('/api/dsh-water-check/start', { kind: 'ttl', provider: 'p', model: 'm' }, false)
    assert.equal(noHeader.status, 403)

    const badOption = await postJson('/api/dsh-water-check/start', { kind: 'ttl', provider: 'p', model: 'm', options: { points: [1] } })
    assert.equal(badOption.status, 400)
    assert.equal(badOption.body.error.code, 'INVALID_OPTION')

    const badModel = await postJson('/api/dsh-water-check/start', { kind: 'ttl', provider: 'p', model: 'nope' })
    assert.equal(badModel.status, 400)
    assert.equal(badModel.body.error.code, 'UNKNOWN_MODEL')

    const badReference = await postJson('/api/dsh-water-check/start', {
      kind: 'audit',
      provider: 'p',
      model: 'm',
      options: { reference: { provider: 'p', model: 'nope' } },
    })
    assert.equal(badReference.status, 400)
    assert.equal(badReference.body.error.code, 'UNKNOWN_REFERENCE')

    const started = await postJson('/api/dsh-water-check/start', {
      kind: 'ttl',
      provider: 'p',
      model: 'm',
      options: { points: [60], baseline: true, baselineDelay: 30, payloadChars: 2000, renewal: false },
    })
    assert.equal(started.status, 200)
    assert.equal(started.body.ok, true)
    const jobId = started.body.job.id
    assert.equal(started.body.job.status, 'running')
    assert.equal(started.body.job.reasoning, 'off')

    const busy = await postJson('/api/dsh-water-check/start', { kind: 'ttl', provider: 'p', model: 'm' })
    assert.equal(busy.status, 409)

    await new Promise((resolve) => setTimeout(resolve, 30))
    const detail = await getJson(`/api/dsh-water-check/job?id=${encodeURIComponent(jobId)}`)
    assert.equal(detail.status, 200)
    assert.ok(['warming', 'waiting'].includes(detail.body.job.items[0].phase))

    const cancelled = await postJson('/api/dsh-water-check/cancel', { id: jobId })
    assert.equal(cancelled.status, 200)
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const current = await getJson(`/api/dsh-water-check/job?id=${encodeURIComponent(jobId)}`)
      if (current.body.job.status !== 'running') {
        assert.equal(current.body.job.status, 'cancelled')
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const jobs = await getJson('/api/dsh-water-check/jobs')
    assert.equal(jobs.body.ok, true)
    assert.equal(jobs.body.jobs[0].id, jobId)

    const removed = await postJson('/api/dsh-water-check/delete', { id: jobId })
    assert.equal(removed.status, 200)
    const missing = await getJson(`/api/dsh-water-check/job?id=${encodeURIComponent(jobId)}`)
    assert.equal(missing.status, 404)

    const fingerprintStart = await postJson('/api/dsh-water-check/start', {
      kind: 'fingerprint',
      provider: 'p',
      model: 'm',
      options: { includeIdentity: true, includeTokenizer: true },
    })
    assert.equal(fingerprintStart.status, 200)
    assert.equal(fingerprintStart.body.job.kind, 'fingerprint')
    const fingerprintId = fingerprintStart.body.job.id
    let fingerprintJob = null
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const current = await getJson(`/api/dsh-water-check/job?id=${encodeURIComponent(fingerprintId)}`)
      if (current.body.job.status !== 'running') {
        fingerprintJob = current.body.job
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(fingerprintJob)
    assert.equal(fingerprintJob.status, 'done')
    assert.equal(fingerprintJob.summary.verdict, 'match')
    assert.match(fingerprintJob.report, /模型指纹检测/)

    const persisted = JSON.parse(await readFile(path.join(dir, 'dsh-water-check', 'jobs.json'), 'utf8'))
    assert.equal(Array.isArray(persisted.jobs), true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch {
        // ignore teardown races in the test server
      }
    }
  }
})
