import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { describe, test } from 'vitest'
import { MODEL_SLOT_IDS, type ModelSlotConfig } from '../../shared/protocol.ts'
import { settings } from '../db/schema.ts'
import { createTestDb } from '../db/test-db.ts'
import { MODEL_EMBED, MODEL_LLM, MODEL_OCR, MODEL_RERANK, SILICONFLOW_BASE_URL } from '../rag/config.ts'
import {
  checkModelAvailability,
  detectOpenAiModels,
  getModelSlotConfig,
  getRagRuntimeFromSettings,
  listModelSlots,
  recheckModelSlot,
  saveModelSlotConfig,
  syncConfiguredPiModels,
} from './service.ts'

function withTempAgentDir(fn: (agentDir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'synova-models-test-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeMockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response): {
  fetchImpl: typeof fetch
  calls: Array<{ url: string; init: RequestInit }>
} {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    const reqInit = init ?? {}
    calls.push({ url, init: reqInit })
    return handler(url, reqInit)
  }) as typeof fetch
  return { fetchImpl, calls }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function readBodyText(body: RequestInit['body']): string {
  if (typeof body !== 'string') assert.fail('expected string request body')
  return body
}

function readHeader(headers: RequestInit['headers'], key: string): string | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers) || headers instanceof Headers) return undefined
  return (headers as Record<string, string>)[key]
}

describe('models hydration & listing', () => {
  test('hydrates all 6 default slots from empty DB in canonical order', () => {
    const previousKey = process.env.SILICONFLOW_API_KEY
    delete process.env.SILICONFLOW_API_KEY
    try {
      const db = createTestDb()
      const slots = listModelSlots(db)
      assert.deepEqual(
        slots.map((s) => s.slot),
        [...MODEL_SLOT_IDS]
      )
      assert.deepEqual(
        slots.map((s) => ({
          slot: s.slot,
          label: s.label,
          probeKind: s.probeKind,
          model: s.model,
          supportsVision: s.supportsVision,
          supportsVisionOption: s.supportsVisionOption,
          supportsContextWindowOption: s.supportsContextWindowOption,
          canFollowPrimary: s.canFollowPrimary,
          followingPrimary: s.followingPrimary,
          contextWindow: s.contextWindow,
          baseUrl: s.baseUrl,
          apiKey: s.apiKey,
        })),
        [
          {
            slot: 'chat',
            label: '主模型',
            probeKind: 'chat',
            model: MODEL_LLM,
            supportsVision: false,
            supportsVisionOption: true,
            supportsContextWindowOption: true,
            canFollowPrimary: false,
            followingPrimary: false,
            contextWindow: 131072,
            baseUrl: SILICONFLOW_BASE_URL,
            apiKey: '',
          },
          {
            slot: 'worker',
            label: '后台任务',
            probeKind: 'chat',
            model: MODEL_LLM,
            supportsVision: false,
            supportsVisionOption: true,
            supportsContextWindowOption: true,
            canFollowPrimary: true,
            followingPrimary: true,
            contextWindow: 131072,
            baseUrl: SILICONFLOW_BASE_URL,
            apiKey: '',
          },
          {
            slot: 'memory',
            label: '长期记忆',
            probeKind: 'chat',
            model: MODEL_LLM,
            supportsVision: false,
            supportsVisionOption: false,
            supportsContextWindowOption: true,
            canFollowPrimary: true,
            followingPrimary: true,
            contextWindow: 131072,
            baseUrl: SILICONFLOW_BASE_URL,
            apiKey: '',
          },
          {
            slot: 'embedding',
            label: '向量嵌入',
            probeKind: 'embedding',
            model: MODEL_EMBED,
            supportsVision: false,
            supportsVisionOption: false,
            supportsContextWindowOption: false,
            canFollowPrimary: false,
            followingPrimary: false,
            contextWindow: 8192,
            baseUrl: SILICONFLOW_BASE_URL,
            apiKey: '',
          },
          {
            slot: 'rerank',
            label: '检索重排',
            probeKind: 'rerank',
            model: MODEL_RERANK,
            supportsVision: false,
            supportsVisionOption: false,
            supportsContextWindowOption: false,
            canFollowPrimary: false,
            followingPrimary: false,
            contextWindow: 8192,
            baseUrl: SILICONFLOW_BASE_URL,
            apiKey: '',
          },
          {
            slot: 'ocr',
            label: '文档 OCR',
            probeKind: 'ocr',
            model: MODEL_OCR,
            supportsVision: true,
            supportsVisionOption: false,
            supportsContextWindowOption: true,
            canFollowPrimary: false,
            followingPrimary: false,
            contextWindow: 32768,
            baseUrl: SILICONFLOW_BASE_URL,
            apiKey: '',
          },
        ]
      )
    } finally {
      if (previousKey === undefined) delete process.env.SILICONFLOW_API_KEY
      else process.env.SILICONFLOW_API_KEY = previousKey
    }
  })

  test('hydrates chat and worker from existing models.json and router.model / worker.model when models.config is absent', async () => {
    await withTempAgentDir((agentDir) => {
      const db = createTestDb()
      db.insert(settings).values({ key: 'router.model', value: 'custom/org/gpt-4o-mini' }).run()
      db.insert(settings).values({ key: 'worker.model', value: 'local/qwen2.5-coder' }).run()
      writeFileSync(
        join(agentDir, 'models.json'),
        JSON.stringify(
          {
            providers: {
              custom: {
                name: 'Custom',
                baseUrl: 'https://api.custom.example/v1/',
                apiKey: 'sk-custom-123',
                models: [
                  {
                    id: 'org/gpt-4o-mini',
                    input: ['text', 'image'],
                    contextWindow: 65536,
                  },
                ],
              },
              local: {
                name: 'Local',
                baseUrl: 'http://127.0.0.1:11434/v1',
                apiKey: 'not-required',
                models: [
                  {
                    id: 'qwen2.5-coder',
                    input: ['text'],
                    contextWindow: 32768,
                  },
                ],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      )

      const chat = getModelSlotConfig(db, 'chat', agentDir)
      assert.equal(chat.baseUrl, 'https://api.custom.example/v1')
      assert.equal(chat.apiKey, 'sk-custom-123')
      assert.equal(chat.model, 'org/gpt-4o-mini')
      assert.equal(chat.supportsVision, true)
      assert.equal(chat.contextWindow, 65536)

      const worker = getModelSlotConfig(db, 'worker', agentDir)
      assert.equal(worker.baseUrl, 'http://127.0.0.1:11434/v1')
      assert.equal(worker.apiKey, '')
      assert.equal(worker.model, 'qwen2.5-coder')
      assert.equal(worker.supportsVision, false)
      assert.equal(worker.contextWindow, 32768)
      assert.equal(worker.followPrimary, false)

      const memory = getModelSlotConfig(db, 'memory', agentDir)
      assert.equal(memory.baseUrl, 'https://api.custom.example/v1')
      assert.equal(memory.apiKey, 'sk-custom-123')
      assert.equal(memory.model, 'org/gpt-4o-mini')
      assert.equal(memory.supportsVision, false)
      assert.equal(memory.contextWindow, 65536)
      assert.equal(memory.followPrimary, true)
    })
  })
})

describe('detectOpenAiModels', () => {
  test('fetches /models, deduplicates, trims, sorts alphabetically, and omits Authorization when apiKey is empty', async () => {
    const { fetchImpl, calls } = makeMockFetch(() =>
      jsonResponse({
        data: [{ id: '  gpt-4o  ' }, { id: 'claude-3' }, { id: 'gpt-4o' }, { id: '' }],
      })
    )

    const models = await detectOpenAiModels(
      { protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1/', apiKey: '   ' },
      { fetchImpl }
    )
    assert.deepEqual(models, ['claude-3', 'gpt-4o'])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'http://127.0.0.1:11434/v1/models')
    assert.equal(readHeader(calls[0].init.headers, 'Authorization'), undefined)
  })

  test('sends Authorization header when apiKey is set and falls back to { models: [{ name }] }', async () => {
    const { fetchImpl, calls } = makeMockFetch(() =>
      jsonResponse({
        models: [{ name: 'b-model' }, { id: 'a-model' }],
      })
    )

    const models = await detectOpenAiModels(
      { protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-abc' },
      { fetchImpl }
    )
    assert.deepEqual(models, ['a-model', 'b-model'])
    assert.equal(readHeader(calls[0].init.headers, 'Authorization'), 'Bearer sk-abc')
  })

  test('reports clear Chinese errors on non-2xx HTTP status and empty model list', async () => {
    const err401 = makeMockFetch(() => jsonResponse({ error: { message: 'Invalid API key' } }, 401))
    await assert.rejects(
      () =>
        detectOpenAiModels(
          { protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-bad' },
          { fetchImpl: err401.fetchImpl }
        ),
      /HTTP 401：Invalid API key/
    )

    const empty = makeMockFetch(() => jsonResponse({ data: [] }, 200))
    await assert.rejects(
      () =>
        detectOpenAiModels(
          { protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKey: '' },
          { fetchImpl: empty.fetchImpl }
        ),
      /未检测到可用模型/
    )
  })
})

describe('checkModelAvailability', () => {
  const baseConfig = (overrides: Partial<ModelSlotConfig>): ModelSlotConfig => ({
    slot: 'chat',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-secret-key-9999',
    model: 'test-model',
    supportsVision: false,
    contextWindow: 131072,
    ...overrides,
  })

  test('probes chat, ocr, embedding, and rerank endpoints with tailored payloads and returns ok', async () => {
    const { fetchImpl, calls } = makeMockFetch((url) => {
      if (url.endsWith('/chat/completions')) {
        return jsonResponse({ choices: [{ message: { content: 'hi' } }] })
      }
      if (url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: [0.1, 0.2] }] })
      }
      if (url.endsWith('/rerank')) {
        return jsonResponse({ results: [{ index: 0, relevance_score: 0.9 }] })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })

    const chatRes = await checkModelAvailability(baseConfig({ slot: 'chat', model: 'gpt-4o' }), { fetchImpl })
    assert.equal(chatRes.status, 'ok')
    assert.ok(chatRes.latencyMs >= 0)

    const ocrRes = await checkModelAvailability(
      baseConfig({ slot: 'ocr', model: 'deepseek-ocr', supportsVision: true }),
      {
        fetchImpl,
      }
    )
    assert.equal(ocrRes.status, 'ok')

    const embedRes = await checkModelAvailability(baseConfig({ slot: 'embedding', model: 'qwen-embed' }), { fetchImpl })
    assert.equal(embedRes.status, 'ok')

    const rerankRes = await checkModelAvailability(baseConfig({ slot: 'rerank', model: 'qwen-rerank' }), { fetchImpl })
    assert.equal(rerankRes.status, 'ok')

    assert.equal(calls.length, 4)
    assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions')
    const chatBody: unknown = JSON.parse(readBodyText(calls[0].init.body))
    assert.deepEqual(chatBody, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 1,
      temperature: 0,
    })

    assert.equal(calls[1].url, 'https://api.example.com/v1/chat/completions')
    const ocrBody = JSON.parse(readBodyText(calls[1].init.body)) as {
      messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>
    }
    assert.equal(ocrBody.messages[0].content[0].type, 'image_url')
    assert.match(ocrBody.messages[0].content[0].image_url?.url ?? '', /^data:image\/png;base64,/)

    assert.equal(calls[2].url, 'https://api.example.com/v1/embeddings')
    assert.deepEqual(JSON.parse(readBodyText(calls[2].init.body)), { model: 'qwen-embed', input: ['ping'] })

    assert.equal(calls[3].url, 'https://api.example.com/v1/rerank')
    assert.deepEqual(JSON.parse(readBodyText(calls[3].init.body)), {
      model: 'qwen-rerank',
      query: 'ping',
      documents: ['ping'],
      top_n: 1,
    })
  })

  test('returns structured error without throwing on HTTP 401, malformed payload, and timeout/network failure, scrubbing apiKey', async () => {
    const http401 = makeMockFetch(() =>
      jsonResponse({ error: { message: 'Invalid key sk-secret-key-9999 rejected' } }, 401)
    )
    const res401 = await checkModelAvailability(baseConfig({ slot: 'chat' }), { fetchImpl: http401.fetchImpl })
    assert.equal(res401.status, 'error')
    assert.match(res401.message ?? '', /HTTP 401: Invalid key \*\*\* rejected/)
    assert.equal((res401.message ?? '').includes('sk-secret-key-9999'), false)

    const malformed = makeMockFetch(() => jsonResponse({ choices: [] }, 200))
    const resMalformed = await checkModelAvailability(baseConfig({ slot: 'chat' }), { fetchImpl: malformed.fetchImpl })
    assert.equal(resMalformed.status, 'error')
    assert.match(resMalformed.message ?? '', /choices/)

    const malformedEmbed = makeMockFetch(() => jsonResponse({ data: [{ embedding: [] }] }, 200))
    const resEmbed = await checkModelAvailability(baseConfig({ slot: 'embedding' }), {
      fetchImpl: malformedEmbed.fetchImpl,
    })
    assert.equal(resEmbed.status, 'error')
    assert.match(resEmbed.message ?? '', /embedding/)

    const abortErr = makeMockFetch(() => {
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      throw err
    })
    const resTimeout = await checkModelAvailability(baseConfig({ slot: 'rerank' }), { fetchImpl: abortErr.fetchImpl })
    assert.equal(resTimeout.status, 'error')
    assert.equal(resTimeout.message, '请求超时')

    const netErr = makeMockFetch(() => {
      throw new Error('ECONNREFUSED for sk-secret-key-9999')
    })
    const resNet = await checkModelAvailability(baseConfig({ slot: 'ocr' }), { fetchImpl: netErr.fetchImpl })
    assert.equal(resNet.status, 'error')
    assert.match(resNet.message ?? '', /ECONNREFUSED/)
    assert.equal((resNet.message ?? '').includes('sk-secret-key-9999'), false)
  })
})

describe('saveModelSlotConfig, recheckModelSlot & syncConfiguredPiModels', () => {
  test('saves chat & worker configs, projects models.json atomically preserving other providers, persists lastCheck, and triggers onChatModelUpdated', async () => {
    await withTempAgentDir(async (agentDir) => {
      const db = createTestDb()
      writeFileSync(
        join(agentDir, 'models.json'),
        JSON.stringify(
          {
            providers: {
              untouched: {
                name: 'Untouched',
                api: 'openai-completions',
                baseUrl: 'https://untouched.example/v1',
                apiKey: 'sk-keep',
                models: [{ id: 'keep-1', name: 'keep-1' }],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      )

      const { fetchImpl } = makeMockFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }))
      let chatUpdatedCalls = 0

      const chatSaved = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'chat',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1///',
          apiKey: '  sk-chat-key  ',
          model: 'gpt-4o',
          supportsVision: true,
          contextWindow: 128000,
        },
        {
          fetchImpl,
          onChatModelUpdated: async () => {
            chatUpdatedCalls += 1
            return true
          },
        }
      )

      assert.equal(chatUpdatedCalls, 1)
      assert.equal(chatSaved.appliedImmediately, true)
      assert.equal(chatSaved.check.status, 'ok')
      assert.equal(chatSaved.slot.baseUrl, 'https://api.openai.com/v1')
      assert.equal(chatSaved.slot.supportsVision, true)
      assert.equal(chatSaved.slot.contextWindow, 128000)
      assert.equal(chatSaved.slot.lastCheck?.status, 'ok')
      assert.equal(chatSaved.slots.length, 6)

      const routerSetting = db
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, 'router.model'))
        .get()?.value
      assert.equal(routerSetting, 'synova-chat/gpt-4o')

      const workerSaved = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'worker',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.siliconflow.cn/v1',
          apiKey: '',
          model: MODEL_LLM,
          supportsVision: false,
          contextWindow: 131072,
        },
        {
          fetchImpl,
          onChatModelUpdated: async () => {
            chatUpdatedCalls += 1
            return false
          },
        }
      )
      assert.equal(chatUpdatedCalls, 1)
      assert.equal(workerSaved.appliedImmediately, true)
      assert.equal(workerSaved.check.status, 'ok')

      const workerSetting = db
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, 'worker.model'))
        .get()?.value
      assert.equal(workerSetting, `synova-worker/${MODEL_LLM}`)

      const modelsFile = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')) as {
        providers: Record<
          string,
          {
            baseUrl: string
            apiKey: string
            models: Array<{
              id: string
              input: string[]
              contextWindow: number
              maxTokens: number
              reasoning?: boolean
              compat?: Record<string, unknown>
            }>
          }
        >
      }
      assert.equal(modelsFile.providers.untouched?.baseUrl, 'https://untouched.example/v1')
      assert.equal(modelsFile.providers['synova-chat']?.baseUrl, 'https://api.openai.com/v1')
      assert.equal(modelsFile.providers['synova-chat']?.apiKey, 'sk-chat-key')
      assert.deepEqual(modelsFile.providers['synova-chat']?.models[0]?.input, ['text', 'image'])
      assert.equal(modelsFile.providers['synova-chat']?.models[0]?.contextWindow, 128000)
      assert.equal(modelsFile.providers['synova-chat']?.models[0]?.maxTokens, 8192)
      assert.equal(modelsFile.providers['synova-chat']?.models[0]?.reasoning, undefined)
      assert.equal(modelsFile.providers['synova-worker']?.apiKey, 'not-required')
      assert.deepEqual(modelsFile.providers['synova-worker']?.models[0]?.input, ['text'])
      assert.equal(modelsFile.providers['synova-worker']?.models[0]?.reasoning, true)
      assert.equal(modelsFile.providers['synova-worker']?.models[0]?.compat?.supportsDeveloperRole, false)

      const failFetch = makeMockFetch(() => jsonResponse({ error: { message: 'rate limit' } }, 429))
      const rechecked = await recheckModelSlot(db, agentDir, 'chat', { fetchImpl: failFetch.fetchImpl })
      assert.equal(rechecked.check.status, 'error')
      assert.match(rechecked.check.message ?? '', /HTTP 429: rate limit/)
      assert.equal(getModelSlotConfig(db, 'chat', agentDir).lastCheck?.status, 'error')

      const beforeSync = readFileSync(join(agentDir, 'models.json'), 'utf8')
      syncConfiguredPiModels(db, agentDir)
      const afterSync = readFileSync(join(agentDir, 'models.json'), 'utf8')
      assert.equal(afterSync, beforeSync)
    })
  })

  test('syncConfiguredPiModels skips safely on corrupt models.json and getRagRuntimeFromSettings returns saved models', async () => {
    await withTempAgentDir(async (agentDir) => {
      const db = createTestDb()
      const { fetchImpl } = makeMockFetch((url) => {
        if (url.endsWith('/embeddings')) return jsonResponse({ data: [{ embedding: [1, 0] }] })
        if (url.endsWith('/rerank')) return jsonResponse({ results: [{ index: 0, relevance_score: 0.8 }] })
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      })

      await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'embedding',
          protocol: 'openai-compatible',
          baseUrl: 'https://embed.example/v1',
          apiKey: 'sk-embed',
          model: 'text-embedding-3-small',
          supportsVision: true,
          contextWindow: 16384,
        },
        { fetchImpl }
      )
      await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'ocr',
          protocol: 'openai-compatible',
          baseUrl: 'https://ocr.example/v1',
          apiKey: 'sk-ocr',
          model: 'vision-ocr-1',
          supportsVision: false,
          contextWindow: 65536,
        },
        { fetchImpl }
      )

      const embedCfg = getModelSlotConfig(db, 'embedding', agentDir)
      assert.equal(embedCfg.supportsVision, false)
      assert.equal(embedCfg.contextWindow, 8192)

      const ocrCfg = getModelSlotConfig(db, 'ocr', agentDir)
      assert.equal(ocrCfg.supportsVision, true)
      assert.equal(ocrCfg.contextWindow, 65536)

      const runtime = getRagRuntimeFromSettings(db, agentDir)
      assert.equal(runtime.embedding.model, 'text-embedding-3-small')
      assert.equal(runtime.ocr.model, 'vision-ocr-1')

      writeFileSync(join(agentDir, 'models.json'), '{not-json', 'utf8')
      db.insert(settings)
        .values({
          key: 'models.config',
          value: JSON.stringify({
            chat: {
              slot: 'chat',
              protocol: 'openai-compatible',
              baseUrl: 'https://api.openai.com/v1',
              apiKey: 'sk-1',
              model: 'gpt-4o',
              supportsVision: true,
              contextWindow: 128000,
            },
          }),
        })
        .onConflictDoUpdate({
          target: settings.key,
          set: {
            value: JSON.stringify({
              chat: {
                slot: 'chat',
                protocol: 'openai-compatible',
                baseUrl: 'https://api.openai.com/v1',
                apiKey: 'sk-1',
                model: 'gpt-4o',
                supportsVision: true,
                contextWindow: 128000,
              },
            }),
          },
        })
        .run()

      assert.doesNotThrow(() => syncConfiguredPiModels(db, agentDir))
    })
  })

  test('worker and memory follow primary by default, detach on followPrimary: false, and re-attach on followPrimary: true', async () => {
    await withTempAgentDir(async (agentDir) => {
      const db = createTestDb()
      const { fetchImpl } = makeMockFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }))

      const chatSaved = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'chat',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.primary.example/v1',
          apiKey: 'sk-primary',
          model: 'gpt-4.1',
          supportsVision: true,
          contextWindow: 1_000_000,
        },
        { fetchImpl }
      )

      const workerView = chatSaved.slots.find((s) => s.slot === 'worker')
      const memoryView = chatSaved.slots.find((s) => s.slot === 'memory')
      assert.ok(workerView && memoryView)
      assert.equal(workerView.followingPrimary, true)
      assert.equal(workerView.baseUrl, 'https://api.primary.example/v1')
      assert.equal(workerView.apiKey, 'sk-primary')
      assert.equal(workerView.model, 'gpt-4.1')
      assert.equal(workerView.supportsVision, true)
      assert.equal(workerView.contextWindow, 1_000_000)
      assert.equal(workerView.lastCheck?.status, 'ok')

      assert.equal(memoryView.followingPrimary, true)
      assert.equal(memoryView.baseUrl, 'https://api.primary.example/v1')
      assert.equal(memoryView.apiKey, 'sk-primary')
      assert.equal(memoryView.model, 'gpt-4.1')
      assert.equal(memoryView.supportsVision, false)
      assert.equal(memoryView.contextWindow, 1_000_000)
      assert.equal(memoryView.lastCheck?.status, 'ok')

      const workerRef1 = db
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, 'worker.model'))
        .get()?.value
      assert.equal(workerRef1, 'synova-worker/gpt-4.1')

      const modelsFile1: unknown = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8'))
      const synovaWorker =
        typeof modelsFile1 === 'object' &&
        modelsFile1 !== null &&
        'providers' in modelsFile1 &&
        typeof modelsFile1.providers === 'object' &&
        modelsFile1.providers !== null &&
        'synova-worker' in modelsFile1.providers
          ? modelsFile1.providers['synova-worker']
          : undefined
      assert.deepEqual(
        synovaWorker && typeof synovaWorker === 'object' && 'baseUrl' in synovaWorker
          ? synovaWorker.baseUrl
          : undefined,
        'https://api.primary.example/v1'
      )
      const workerModels =
        synovaWorker &&
        typeof synovaWorker === 'object' &&
        'models' in synovaWorker &&
        Array.isArray(synovaWorker.models)
          ? synovaWorker.models
          : []
      const firstWorkerModel: unknown = workerModels[0]
      assert.equal(
        typeof firstWorkerModel === 'object' && firstWorkerModel !== null && 'id' in firstWorkerModel
          ? firstWorkerModel.id
          : undefined,
        'gpt-4.1'
      )
      assert.deepEqual(
        typeof firstWorkerModel === 'object' && firstWorkerModel !== null && 'input' in firstWorkerModel
          ? firstWorkerModel.input
          : undefined,
        ['text', 'image']
      )

      const detached = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'worker',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.worker.example/v1',
          apiKey: 'sk-worker',
          model: 'qwen-coder',
          supportsVision: false,
          contextWindow: 65536,
          followPrimary: false,
        },
        { fetchImpl }
      )
      assert.equal(detached.slot.followingPrimary, false)
      assert.equal(detached.slot.followPrimary, false)
      assert.equal(detached.slot.model, 'qwen-coder')

      await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'chat',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.primary2.example/v1',
          apiKey: 'sk-primary-2',
          model: 'claude-sonnet',
          supportsVision: true,
          contextWindow: 1_048_576,
        },
        { fetchImpl }
      )

      const workerAfterChatUpdate = getModelSlotConfig(db, 'worker', agentDir)
      assert.equal(workerAfterChatUpdate.followPrimary, false)
      assert.equal(workerAfterChatUpdate.baseUrl, 'https://api.worker.example/v1')
      assert.equal(workerAfterChatUpdate.model, 'qwen-coder')
      const workerRef2 = db
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, 'worker.model'))
        .get()?.value
      assert.equal(workerRef2, 'synova-worker/qwen-coder')

      const memoryAfterChatUpdate = getModelSlotConfig(db, 'memory', agentDir)
      assert.equal(memoryAfterChatUpdate.followPrimary, true)
      assert.equal(memoryAfterChatUpdate.baseUrl, 'https://api.primary2.example/v1')
      assert.equal(memoryAfterChatUpdate.model, 'claude-sonnet')
      assert.equal(memoryAfterChatUpdate.contextWindow, 1_048_576)

      const errFetch = makeMockFetch(() => jsonResponse({ error: { message: 'upstream busy' } }, 503))
      const reattached = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'worker',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.worker.example/v1',
          apiKey: 'sk-worker',
          model: 'qwen-coder',
          supportsVision: false,
          contextWindow: 65536,
          followPrimary: true,
        },
        { fetchImpl: errFetch.fetchImpl }
      )
      assert.equal(reattached.slot.followingPrimary, true)
      assert.equal(reattached.slot.baseUrl, 'https://api.primary2.example/v1')
      assert.equal(reattached.slot.apiKey, 'sk-primary-2')
      assert.equal(reattached.slot.model, 'claude-sonnet')
      assert.equal(reattached.slot.supportsVision, true)
      assert.equal(reattached.slot.contextWindow, 1_048_576)
      assert.equal(reattached.slot.lastCheck?.status, 'error')

      const rawConfig: unknown = JSON.parse(
        db.select({ value: settings.value }).from(settings).where(eq(settings.key, 'models.config')).get()?.value ??
          '{}'
      )
      const rawWorker =
        typeof rawConfig === 'object' && rawConfig !== null && 'worker' in rawConfig ? rawConfig.worker : undefined
      assert.ok(typeof rawWorker === 'object' && rawWorker !== null)
      assert.equal('followPrimary' in rawWorker ? rawWorker.followPrimary : undefined, true)
      assert.equal('baseUrl' in rawWorker, false)
      assert.equal('apiKey' in rawWorker, false)
      assert.equal('model' in rawWorker, false)

      const workerRef3 = db
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, 'worker.model'))
        .get()?.value
      assert.equal(workerRef3, 'synova-worker/claude-sonnet')
    })
  })

  test('preserves 1_000_000 and 1_048_576 contextWindow and clamps values above 1_048_576 to default', async () => {
    await withTempAgentDir(async (agentDir) => {
      const db = createTestDb()
      const { fetchImpl } = makeMockFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }))

      const saved1M = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'chat',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-1',
          model: 'long-ctx-1m',
          supportsVision: false,
          contextWindow: 1_000_000,
        },
        { fetchImpl }
      )
      assert.equal(saved1M.slot.contextWindow, 1_000_000)

      const saved1Mi = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'chat',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-1',
          model: 'long-ctx-1mi',
          supportsVision: false,
          contextWindow: 1_048_576,
        },
        { fetchImpl }
      )
      assert.equal(saved1Mi.slot.contextWindow, 1_048_576)

      const clamped = await saveModelSlotConfig(
        db,
        agentDir,
        {
          slot: 'chat',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-1',
          model: 'too-large-ctx',
          supportsVision: false,
          contextWindow: 1_048_577,
        },
        { fetchImpl }
      )
      assert.equal(clamped.slot.contextWindow, 131072)
    })
  })
})
