import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import readline from 'node:readline'

function sseLine(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function startMcp(env) {
  const child = spawn(process.execPath, ['bin/water-check-mcp.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, WATER_CHECK_API_KEY: '', WATER_CHECK_BASE_URL: '', WATER_CHECK_MODEL: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const messages = []
  const waiters = []
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    if (line.trim().length === 0) return
    const message = JSON.parse(line)
    messages.push(message)
    for (const waiter of [...waiters]) {
      if (waiter.predicate(message)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(message)
      }
    }
  })
  let nextId = 1
  const send = (method, params) => {
    const id = nextId
    nextId += 1
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return id
  }
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  const waitFor = (predicate, timeoutMs = 8000) => {
    const existing = messages.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for MCP message; stderr=${stderr}`)), timeoutMs)
      waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
      })
    })
  }
  const close = async () => {
    child.stdin.end()
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve()
      }, 1500)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  return { child, messages, send, notify, waitFor, close, stderr: () => stderr }
}

test('MCP server: initialize, tools/list, and audit tool call with progress', async () => {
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
  const mcp = startMcp({
    WATER_CHECK_API_KEY: 'sk-test',
    WATER_CHECK_BASE_URL: `${base}/v1`,
    WATER_CHECK_MODEL: 'mock-model',
  })
  try {
    const initId = mcp.send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    })
    const init = await mcp.waitFor((message) => message.id === initId)
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.serverInfo.name, 'water-check')
    assert.equal(init.result.capabilities.tools !== undefined, true)
    assert.match(init.result.instructions, /water_check_ttl/)
    mcp.notify('notifications/initialized', {})

    const listId = mcp.send('tools/list', {})
    const list = await mcp.waitFor((message) => message.id === listId)
    assert.deepEqual(list.result.tools.map((tool) => tool.name), ['water_check_ttl', 'water_check_audit', 'water_check_fingerprint'])
    const auditTool = list.result.tools.find((tool) => tool.name === 'water_check_audit')
    assert.equal(auditTool.inputSchema.properties.claimedMultiplier.type, 'number')
    assert.equal(auditTool.inputSchema.properties.referenceBaseUrl.type, 'string')
    const fingerprintTool = list.result.tools.find((tool) => tool.name === 'water_check_fingerprint')
    assert.equal(fingerprintTool.inputSchema.properties.includeIdentity.type, 'boolean')
    assert.equal(fingerprintTool.inputSchema.properties.referenceBaseUrl.type, 'string')

    const callId = mcp.send('tools/call', {
      name: 'water_check_audit',
      arguments: {
        inputTypes: ['en'],
        sizes: [400],
        includeOutput: false,
        includeCache: false,
      },
      _meta: { progressToken: 'progress-1' },
    })
    const call = await mcp.waitFor((message) => message.id === callId)
    assert.equal(call.result.isError, undefined)
    const text = call.result.content[0].text
    assert.match(text, /计费水分审计/)
    assert.match(text, /在本次检测范围内未发现注水/)
    const progress = mcp.messages.filter((message) => message.method === 'notifications/progress')
    assert.ok(progress.length >= 1)
    assert.equal(progress[0].params.progressToken, 'progress-1')
    assert.equal(progress.at(-1).params.total, 1)
    assert.equal(progress.at(-1).params.progress, 1)
    assert.match(progress.at(-1).params.message, /审计 1\/1/)

    const fingerprintId = mcp.send('tools/call', {
      name: 'water_check_fingerprint',
      arguments: { includeIdentity: true, includeTokenizer: true },
    })
    const fingerprint = await mcp.waitFor((message) => message.id === fingerprintId)
    assert.equal(fingerprint.result.isError, undefined)
    const fingerprintText = fingerprint.result.content[0].text
    assert.match(fingerprintText, /模型指纹检测/)
    assert.match(fingerprintText, /模型指纹与标称模型一致/)

    const unknownId = mcp.send('tools/call', { name: 'nope', arguments: {} })
    const unknown = await mcp.waitFor((message) => message.id === unknownId)
    assert.equal(unknown.error.code, -32602)
  } finally {
    await mcp.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('MCP server: missing API key and invalid options return tool errors without leaking env values', async () => {
  const mcp = startMcp({ TEST_WC_KEY: 'sk-secret' })
  try {
    const initId = mcp.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    const init = await mcp.waitFor((message) => message.id === initId)
    assert.equal(init.result.protocolVersion, '2024-11-05')

    const missingId = mcp.send('tools/call', {
      name: 'water_check_audit',
      arguments: { baseUrl: 'https://relay.example/v1', model: 'm' },
    })
    const missing = await mcp.waitFor((message) => message.id === missingId)
    assert.equal(missing.result.isError, true)
    assert.match(missing.result.content[0].text, /缺少 API Key/)
    assert.match(missing.result.content[0].text, /WATER_CHECK_API_KEY/)

    const badId = mcp.send('tools/call', {
      name: 'water_check_ttl',
      arguments: { baseUrl: 'https://relay.example/v1', model: 'm', apiKeyEnv: 'TEST_WC_KEY', points: [1] },
    })
    const bad = await mcp.waitFor((message) => message.id === badId)
    assert.equal(bad.result.isError, true)
    assert.match(bad.result.content[0].text, /测试时间点/)
    assert.equal(bad.result.content[0].text.includes('sk-secret'), false)
  } finally {
    await mcp.close()
  }
})

test('MCP server: noAuth runs against a keyless endpoint without an API key', async () => {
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
  const mcp = startMcp({})
  try {
    const initId = mcp.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    await mcp.waitFor((message) => message.id === initId)
    const auditId = mcp.send('tools/call', {
      name: 'water_check_audit',
      arguments: {
        baseUrl: `${base}/v1`,
        model: 'mock-model',
        noAuth: true,
        inputTypes: ['en'],
        sizes: [400],
        includeOutput: false,
        includeCache: false,
      },
    })
    const audit = await mcp.waitFor((message) => message.id === auditId)
    assert.equal(audit.result.isError, undefined)
    assert.match(audit.result.content[0].text, /计费水分审计/)
    assert.equal(seenAuth.length > 0, true)
    assert.equal(seenAuth.every((value) => value === undefined), true)
  } finally {
    await mcp.close()
    await new Promise((resolve) => server.close(resolve))
  }
})
