import { test } from 'vitest'
import assert from 'node:assert/strict'
import { settings } from '../db/schema.ts'
import { createTestDb } from '../db/test-db.ts'
import { createSiliconFlowClient, readRagApiKey } from './siliconflow.ts'

interface ScriptedResponse {
  status: number
  body: unknown
}

function fetchScripted(responses: ScriptedResponse[]): {
  impl: typeof fetch
  calls: Array<{ url: string; init: RequestInit }>
} {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const impl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const next = responses.shift() ?? { status: 500, body: { message: 'no scripted response' } }
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { impl, calls }
}

function readBodyText(body: RequestInit['body']): string {
  if (typeof body !== 'string') assert.fail('expected string request body')
  return body
}

test('chatComplete posts chat/completions with bearer auth and returns message content', async () => {
  const { impl, calls } = fetchScripted([{ status: 200, body: { choices: [{ message: { content: '你好' } }] } }])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const out = await client.chatComplete({
    model: 'some-model',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(out, '你好')
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/chat/completions')
  const headers = calls[0].init.headers as Record<string, string>
  assert.equal(headers.Authorization, 'Bearer k-test')
  const req = JSON.parse(readBodyText(calls[0].init.body))
  assert.equal(req.model, 'some-model')
  assert.deepEqual(req.messages, [{ role: 'user', content: 'hi' }])
})

test('systemOne posts to /systemone and parses noul and choice answers', async () => {
  const { impl, calls } = fetchScripted([
    {
      status: 200,
      body: {
        model: 'SemIf',
        answers: {
          has_title: { type: 'noul', noul: 0.92 },
          pick: { type: 'choice', choice: 'opt2' },
        },
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const answers = await client.systemOne({
    model: 'SemIf',
    state: '共享上下文',
    questions: {
      has_title: { type: 'noul', instructions: '标题是否准确？' },
      pick: { type: 'choice', instructions: '哪个更相关？', criteria: { opt1: '一', opt2: '二' } },
    },
  })
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/systemone')
  assert.equal((answers.has_title as { noul: number }).noul, 0.92)
  assert.equal((answers.pick as { choice: unknown }).choice, 'opt2')
  const req = JSON.parse(readBodyText(calls[0].init.body))
  assert.equal(req.model, 'SemIf')
  assert.equal(req.state, '共享上下文')
  assert.deepEqual(Object.keys(req.questions), ['has_title', 'pick'])
})

test('429 then 200 retries once and succeeds', async () => {
  const { impl, calls } = fetchScripted([
    { status: 429, body: { message: 'rate limited' } },
    { status: 200, body: { model: 'SemIf', answers: { a: { type: 'noul', noul: 0.5 } } } },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const answers = await client.systemOne({
    model: 'SemIf',
    state: 's',
    questions: { a: { type: 'noul', instructions: 'i' } },
  })
  assert.equal(calls.length, 2)
  assert.equal((answers.a as { noul: number }).noul, 0.5)
})

test('503 twice then 200 rides out the overload on the third attempt', async () => {
  const { impl, calls } = fetchScripted([
    { status: 503, body: { code: 50505, message: 'Model service overloaded.' } },
    { status: 503, body: { code: 50505, message: 'Model service overloaded.' } },
    { status: 200, body: { model: 'SemIf', answers: { a: { type: 'noul', noul: 0.7 } } } },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const answers = await client.systemOne({
    model: 'SemIf',
    state: 's',
    questions: { a: { type: 'noul', instructions: 'i' } },
  })
  assert.equal(calls.length, 3)
  assert.equal((answers.a as { noul: number }).noul, 0.7)
})

test('three consecutive 503s fail with the last error', async () => {
  const { impl, calls } = fetchScripted([
    { status: 503, body: { message: 'overloaded' } },
    { status: 503, body: { message: 'overloaded' } },
    { status: 503, body: { message: 'overloaded' } },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  await assert.rejects(
    client.systemOne({ model: 'SemIf', state: 's', questions: { a: { type: 'noul', instructions: 'i' } } }),
    /503/
  )
  assert.equal(calls.length, 3)
})

test('429 gets a fourth attempt and rides out the TPM window', async () => {
  const { impl, calls } = fetchScripted([
    { status: 429, body: { message: 'TPM limit reached' } },
    { status: 429, body: { message: 'TPM limit reached' } },
    { status: 429, body: { message: 'TPM limit reached' } },
    { status: 200, body: { model: 'SemIf', answers: { a: { type: 'noul', noul: 0.6 } } } },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const answers = await client.systemOne({
    model: 'SemIf',
    state: 's',
    questions: { a: { type: 'noul', instructions: 'i' } },
  })
  assert.equal(calls.length, 4)
  assert.equal((answers.a as { noul: number }).noul, 0.6)
})

test('four consecutive 429s fail with the last error', async () => {
  const { impl, calls } = fetchScripted([
    { status: 429, body: { message: 'TPM' } },
    { status: 429, body: { message: 'TPM' } },
    { status: 429, body: { message: 'TPM' } },
    { status: 429, body: { message: 'TPM' } },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  await assert.rejects(
    client.systemOne({ model: 'SemIf', state: 's', questions: { a: { type: 'noul', instructions: 'i' } } }),
    /429/
  )
  assert.equal(calls.length, 4)
})

test('400 fails without retry and the error names the status', async () => {
  const { impl, calls } = fetchScripted([{ status: 400, body: { code: 20012, message: 'bad request' } }])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  await assert.rejects(client.chatComplete({ model: 'm', messages: [{ role: 'user', content: 'x' }] }), /400/)
  assert.equal(calls.length, 1)
})

test('malformed chat response (no choices content) throws instead of returning undefined', async () => {
  const { impl } = fetchScripted([{ status: 200, body: { choices: [] } }])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  await assert.rejects(client.chatComplete({ model: 'm', messages: [{ role: 'user', content: 'x' }] }))
})

test('embed posts /embeddings, keeps input order, and returns vectors', async () => {
  const { impl, calls } = fetchScripted([
    {
      status: 200,
      body: {
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      },
    },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const out = await client.embed({ model: 'Qwen/Qwen3-Embedding-4B', input: ['甲', '乙'] })
  assert.deepEqual(out, [
    [1, 0],
    [0, 1],
  ])
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/embeddings')
  const req = JSON.parse(readBodyText(calls[0].init.body))
  assert.equal(req.model, 'Qwen/Qwen3-Embedding-4B')
  assert.deepEqual(req.input, ['甲', '乙'])
})

test('embed rejects a response whose item count does not match the input', async () => {
  const { impl } = fetchScripted([{ status: 200, body: { data: [{ index: 0, embedding: [1, 0] }] } }])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  await assert.rejects(client.embed({ model: 'm', input: ['甲', '乙'] }), /item count/)
})

test('rerank posts /rerank with top_n and parses relevance scores', async () => {
  const { impl, calls } = fetchScripted([
    {
      status: 200,
      body: {
        results: [
          { index: 2, relevance_score: 0.9 },
          { index: 0, relevance_score: 0.4 },
        ],
      },
    },
  ])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  const out = await client.rerank({
    model: 'Qwen/Qwen3-Reranker-4B',
    query: '问题',
    documents: ['甲', '乙', '丙'],
    topN: 15,
  })
  assert.deepEqual(out, [
    { index: 2, score: 0.9 },
    { index: 0, score: 0.4 },
  ])
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/rerank')
  const req = JSON.parse(readBodyText(calls[0].init.body))
  assert.equal(req.top_n, 15)
  assert.deepEqual(req.documents, ['甲', '乙', '丙'])
})

test('rerank rejects a response with no usable results', async () => {
  const { impl } = fetchScripted([{ status: 200, body: { results: [{ index: 'x', relevance_score: 0.5 }] } }])
  const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1 })
  await assert.rejects(client.rerank({ model: 'm', query: 'q', documents: ['甲'], topN: 1 }), /no usable results/)
})

test('readRagApiKey prefers settings, then env, then empty', () => {
  const db = createTestDb()
  const previous = process.env.SILICONFLOW_API_KEY
  try {
    delete process.env.SILICONFLOW_API_KEY
    assert.equal(readRagApiKey(db), '')
    process.env.SILICONFLOW_API_KEY = '  sk-env  '
    assert.equal(readRagApiKey(db), 'sk-env')
    db.insert(settings).values({ key: 'rag.apiKey', value: '  sk-db  ' }).run()
    assert.equal(readRagApiKey(db), 'sk-db')
  } finally {
    if (previous === undefined) delete process.env.SILICONFLOW_API_KEY
    else process.env.SILICONFLOW_API_KEY = previous
  }
})

test('maxRetries: 0 sends strictly one HTTP attempt on 429 and 503', async () => {
  for (const status of [429, 503]) {
    const { impl, calls } = fetchScripted([
      { status, body: { message: `err-${status}` } },
      { status: 200, body: { choices: [{ message: { content: 'should not be called' } }] } },
    ])
    const client = createSiliconFlowClient({ apiKey: 'k-test', fetchImpl: impl, retryDelayMs: 1, maxRetries: 0 })
    await assert.rejects(
      client.chatComplete({ model: 'm', messages: [{ role: 'user', content: 'ping' }] }),
      new RegExp(String(status))
    )
    assert.equal(calls.length, 1)
  }
})

test('chatComplete signal aborts in-flight fetch and retry backoff immediately', async () => {
  const controllerInFlight = new AbortController()
  const clientInFlight = createSiliconFlowClient({
    apiKey: 'k-test',
    retryDelayMs: 1,
    fetchImpl: (async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    }) as typeof fetch,
  })
  const pending = clientInFlight.chatComplete({
    model: 'm',
    messages: [{ role: 'user', content: 'ping' }],
    signal: controllerInFlight.signal,
  })
  controllerInFlight.abort()
  await assert.rejects(pending, { name: 'AbortError' })

  const controllerBackoff = new AbortController()
  let calls = 0
  const clientBackoff = createSiliconFlowClient({
    apiKey: 'k-test',
    retryDelayMs: 60_000,
    fetchImpl: (async () => {
      calls += 1
      return new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
  })
  const start = Date.now()
  const backoffPromise = clientBackoff.chatComplete({
    model: 'm',
    messages: [{ role: 'user', content: 'ping' }],
    signal: controllerBackoff.signal,
  })
  setTimeout(() => controllerBackoff.abort(), 15)
  await assert.rejects(backoffPromise, { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.ok(Date.now() - start < 2000)
})
