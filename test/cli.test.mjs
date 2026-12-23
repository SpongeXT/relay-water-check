import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

function sseLine(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

test('CLI: audit runs end-to-end against a local OpenAI-compatible mock and writes JSON', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-cli-'))
  const jsonPath = path.join(dir, 'report.json')
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not found"}}')
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const prompt = body.messages[0].content
      const tokens = Math.max(8, Math.round(prompt.length / 4.1 + 7))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        sseLine({ choices: [{ delta: { content: 'OK' } }] }),
        sseLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        sseLine({ choices: [], usage: { prompt_tokens: tokens, completion_tokens: 1 } }),
        'data: [DONE]\n\n',
      ].join(''))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`

  try {
    const result = await new Promise((resolve) => {
      execFile(process.execPath, [
        'bin/water-check.mjs',
        'audit',
        '--protocol', 'openai-completions',
        '--base-url', `${base}/v1`,
        '--model', 'mock-model',
        '--types', 'en',
        '--sizes', '400,2000',
        '--no-output',
        '--no-cache',
        '--api-key', 'sk-test',
        '--json', jsonPath,
      ], {
        cwd: process.cwd(),
        env: { ...process.env, WATER_CHECK_API_KEY: '' },
        timeout: 30_000,
      }, (error, stdout, stderr) => resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout,
        stderr,
      }))
    })
    assert.equal(result.code, 0, `stderr: ${result.stderr}`)
    assert.match(result.stdout, /计费水分审计/)
    assert.match(result.stdout, /在本次检测范围内未发现注水|未见异常/)
    assert.match(result.stderr, /计划：2 个探针/)
    const saved = JSON.parse(await readFile(jsonPath, 'utf8'))
    assert.equal(saved.ok, true)
    assert.equal(saved.job.kind, 'audit')
    assert.equal(saved.job.status, 'done')
    assert.equal(saved.job.summary.verdict, 'clean')
    assert.equal(saved.job.summary.stats.requests, 2)
    assert.equal(saved.job.report.includes('计费水分审计'), true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('CLI: help prints usage and exits 0', async () => {
  const result = await new Promise((resolve) => {
    execFile(process.execPath, ['bin/water-check.mjs', '--help'], { cwd: process.cwd() }, (error, stdout) => resolve({
      code: error ? 1 : 0,
      stdout,
    }))
  })
  assert.equal(result.code, 0)
  assert.match(result.stdout, /openai-responses/)
  assert.match(result.stdout, /anthropic-messages/)
  assert.match(result.stdout, /缓存寿命/)
})

test('CLI: missing API key fails with a readable error', async () => {
  const result = await new Promise((resolve) => {
    execFile(process.execPath, [
      'bin/water-check.mjs',
      'audit',
      '--base-url', 'https://relay.example/v1',
      '--model', 'm',
    ], { cwd: process.cwd(), env: { ...process.env, WATER_CHECK_API_KEY: '' } }, (error, stdout, stderr) => resolve({
      code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
      stderr,
    }))
  })
  assert.equal(result.code, 4)
  assert.match(result.stderr, /缺少 API Key/)
})

test('CLI: --no-auth runs against a keyless endpoint without sending Authorization', async () => {
  const seenAuth = []
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization)
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not found"}}')
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const prompt = body.messages[0].content
      const tokens = Math.max(8, Math.round(prompt.length / 4.1 + 7))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        sseLine({ choices: [{ delta: { content: 'OK' } }] }),
        sseLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        sseLine({ choices: [], usage: { prompt_tokens: tokens, completion_tokens: 1 } }),
        'data: [DONE]\n\n',
      ].join(''))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  try {
    const result = await new Promise((resolve) => {
      execFile(process.execPath, [
        'bin/water-check.mjs',
        'audit',
        '--base-url', `${base}/v1`,
        '--model', 'mock-model',
        '--types', 'en',
        '--sizes', '400',
        '--no-output',
        '--no-cache',
        '--no-auth',
      ], {
        cwd: process.cwd(),
        env: { ...process.env, WATER_CHECK_API_KEY: '' },
        timeout: 30_000,
      }, (error, stdout, stderr) => resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout,
        stderr,
      }))
    })
    assert.equal(result.code, 0, `stderr: ${result.stderr}`)
    assert.match(result.stdout, /计费水分审计/)
    assert.equal(seenAuth.length > 0, true)
    assert.equal(seenAuth.every((value) => value === undefined), true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
