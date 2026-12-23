import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import {
  anthropicEndpoint,
  createHttpCall,
  joinEndpoint,
  normalizeAnthropicUsage,
  normalizeOpenAiChatUsage,
  normalizeResponsesUsage,
  parseSse,
} from '../src/standalone/transport.mjs'

function sse(events) {
  return events.map((event) => {
    if (typeof event === 'string') return `data: ${event}\n\n`
    const lines = []
    if (event.event !== undefined) lines.push(`event: ${event.event}`)
    lines.push(`data: ${typeof event.data === 'string' ? event.data : JSON.stringify(event.data)}`)
    return `${lines.join('\n')}\n\n`
  }).join('')
}

async function withServer(handler, run) {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body
      try {
        body = raw.length > 0 ? JSON.parse(raw) : undefined
      } catch {
        body = undefined
      }
      handler(req, res, body, raw)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  try {
    await run(base)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('transport helpers: endpoint join and usage normalization', () => {
  assert.equal(joinEndpoint('https://r.example/v1/', '/chat/completions'), 'https://r.example/v1/chat/completions')
  assert.equal(joinEndpoint('https://r.example/v1/chat/completions', '/chat/completions'), 'https://r.example/v1/chat/completions')
  assert.equal(joinEndpoint('https://r.example/v1', '/responses'), 'https://r.example/v1/responses')
  assert.equal(anthropicEndpoint('https://r.example'), 'https://r.example/v1/messages')
  assert.equal(anthropicEndpoint('https://r.example/v1'), 'https://r.example/v1/messages')
  assert.equal(anthropicEndpoint('https://r.example/v1/messages'), 'https://r.example/v1/messages')

  assert.deepEqual(normalizeOpenAiChatUsage({ prompt_tokens: 120, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 100 } }), {
    hasUsage: true, inputTokens: 20, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 0, promptTotal: 120,
  })
  assert.deepEqual(normalizeOpenAiChatUsage({ prompt_tokens: 120, completion_tokens: 2, prompt_cache_hit_tokens: 100 }), {
    hasUsage: true, inputTokens: 20, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 0, promptTotal: 120,
  })
  assert.deepEqual(normalizeResponsesUsage({ input_tokens: 120, output_tokens: 2, input_tokens_details: { cached_tokens: 100 } }), {
    hasUsage: true, inputTokens: 20, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 0, promptTotal: 120,
  })
  assert.deepEqual(normalizeAnthropicUsage({ input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 30 }), {
    hasUsage: true, inputTokens: 20, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 30, promptTotal: 150,
  })
  assert.equal(normalizeOpenAiChatUsage(undefined), null)
  assert.equal(parseSse('event: x\ndata: {"a":1}\n\ndata: [DONE]\n\n').length, 2)
})

test('transport: openai chat completions SSE + cached tokens', async () => {
  let seen
  await withServer((req, res, body, raw) => {
    seen = { url: req.url, auth: req.headers.authorization, body, raw }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end('{}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse([
      { data: { choices: [{ delta: { role: 'assistant', reasoning_content: 'hmm ' } }] } },
      { data: { choices: [{ delta: { content: 'OK' } }] } },
      { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
      { data: { choices: [], usage: { prompt_tokens: 120, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 100 } } } },
      '[DONE]',
    ]))
  }, async (base) => {
    const call = createHttpCall({ protocol: 'openai-completions', baseURL: `${base}/v1`, apiKey: 'sk-test', model: 'gpt-test' })
    const result = await call({ prompt: 'hello', maxTokens: 16, reasoningEffort: 'off' })
    assert.equal(result.ok, true)
    assert.equal(result.promptTotal, 120)
    assert.equal(result.inputTokens, 20)
    assert.equal(result.cacheReadTokens, 100)
    assert.equal(result.outputTokens, 2)
    assert.equal(result.text, 'OK')
    assert.equal(result.reasoning, 'hmm ')
    assert.equal(result.textStats.bytes, 2)
    assert.equal(result.finishKind, 'stop')
    assert.ok(result.durationMs >= 0)
    assert.equal(seen.auth, 'Bearer sk-test')
    assert.equal(seen.body.model, 'gpt-test')
    assert.equal(seen.body.stream, true)
    assert.deepEqual(seen.body.stream_options, { include_usage: true })
    assert.equal(seen.body.reasoning_effort, 'none')
  })
})

test('transport: openai-completions retries without stream_options after HTTP 400', async () => {
  const bodies = []
  await withServer((req, res, body) => {
    bodies.push(body)
    if (bodies.length === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'stream_options is not supported on this gateway' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse([
      { data: { choices: [{ delta: { content: 'OK' } }] } },
      { data: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1 } } },
      '[DONE]',
    ]))
  }, async (base) => {
    const call = createHttpCall({ protocol: 'openai-completions', baseURL: `${base}/v1`, apiKey: 'k', model: 'm' })
    const result = await call({ prompt: 'hello', maxTokens: 8 })
    assert.equal(result.ok, true)
    assert.equal(result.promptTotal, 10)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0].stream_options !== undefined, true)
    assert.equal(bodies[1].stream_options, undefined)
  })
})

test('transport: openai responses SSE (Codex-style)', async () => {
  let seen
  await withServer((req, res, body, raw) => {
    seen = { url: req.url, body, raw }
    if (req.url !== '/v1/responses') {
      res.writeHead(404).end('{}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse([
      { event: 'response.reasoning_summary_text.delta', data: { type: 'response.reasoning_summary_text.delta', delta: 'plan' } },
      { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'OK' } },
      {
        event: 'response.completed',
        data: {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
            usage: { input_tokens: 120, output_tokens: 2, input_tokens_details: { cached_tokens: 100 } },
          },
        },
      },
    ]))
  }, async (base) => {
    const call = createHttpCall({ protocol: 'openai-responses', baseURL: `${base}/v1`, apiKey: 'sk-r', model: 'gpt-6.1-sol' })
    const result = await call({ prompt: 'hello', maxTokens: 16 })
    assert.equal(result.ok, true)
    assert.equal(result.promptTotal, 120)
    assert.equal(result.inputTokens, 20)
    assert.equal(result.cacheReadTokens, 100)
    assert.equal(result.outputTokens, 2)
    assert.equal(result.text, 'OK')
    assert.equal(result.reasoning, 'plan')
    assert.equal(result.finishKind, 'stop')
    assert.equal(seen.url, '/v1/responses')
    assert.equal(seen.body.input, 'hello')
    assert.equal(seen.body.max_output_tokens, 16)
    assert.equal(seen.body.stream, true)
  })
})

test('transport: anthropic messages SSE + cache_control', async () => {
  let seen
  await withServer((req, res, body, raw) => {
    seen = { url: req.url, headers: req.headers, body, raw }
    if (req.url !== '/v1/messages') {
      res.writeHead(404).end('{}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse([
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 0 } } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]))
  }, async (base) => {
    const call = createHttpCall({ protocol: 'anthropic-messages', baseURL: base, apiKey: 'sk-ant', model: 'claude-x' })
    const result = await call({ prompt: 'hello', maxTokens: 16 })
    assert.equal(result.ok, true)
    assert.equal(result.promptTotal, 120)
    assert.equal(result.inputTokens, 20)
    assert.equal(result.cacheReadTokens, 100)
    assert.equal(result.outputTokens, 2)
    assert.equal(result.text, 'OK')
    assert.equal(result.reasoning, 'hmm')
    assert.equal(result.finishKind, 'end_turn')
    assert.equal(seen.url, '/v1/messages')
    assert.equal(seen.headers['x-api-key'], 'sk-ant')
    assert.equal(seen.headers['anthropic-version'], '2023-06-01')
    assert.equal(seen.body.messages[0].content[0].cache_control.type, 'ephemeral')
    assert.equal(seen.body.max_tokens, 16)
  })
})

test('transport: errors are returned as structured failures', async () => {
  await withServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'invalid key' } }))
  }, async (base) => {
    const call = createHttpCall({ protocol: 'openai-completions', baseURL: `${base}/v1`, apiKey: 'bad', model: 'm' })
    const result = await call({ prompt: 'hello', maxTokens: 8 })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'HTTP_401')
    assert.match(result.error.message, /invalid key/)
  })
})

test('transport: aborted outer signal yields ABORTED', async () => {
  await withServer((req, res) => {
    // Hold the response so the abort wins.
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(sse([{ data: { choices: [{ delta: { content: 'late' } }] } }]))
      }
    }, 50)
  }, async (base) => {
    const call = createHttpCall({ protocol: 'openai-completions', baseURL: `${base}/v1`, apiKey: 'k', model: 'm' })
    const controller = new AbortController()
    controller.abort()
    const result = await call({ prompt: 'hello', maxTokens: 8, signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'ABORTED')
  })
})
