import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import {
  DEFAULT_CHAT_INPUT_CAPABILITIES,
  DEFAULT_SANDBOX_MODE,
  DEFAULT_SEND_SHORTCUT,
  DEFAULT_THINKING_TIER,
  MODEL_SLOT_IDS,
  type ChatStatusResponse,
  type ModelCheckRequest,
  type ModelCheckResponse,
  type ModelCheckResult,
  type ModelDetectRequest,
  type ModelDetectResponse,
  type ModelSaveResponse,
  type ModelSlotId,
  type ModelSlotInput,
  type ModelSlotView,
  type ModelsListResponse,
} from '../../../shared/protocol.ts'
import { useChatStore } from './chat-store.ts'
import { useModelsStore } from './models-store.ts'

const originalWindow = globalThis.window

function makeSlot(slot: ModelSlotId, overrides?: Partial<ModelSlotView>): ModelSlotView {
  const labels: Record<ModelSlotId, string> = {
    chat: '主模型',
    worker: '后台任务',
    memory: '长期记忆',
    embedding: '向量嵌入',
    rerank: '检索重排',
    ocr: '文档 OCR',
  }
  const probeKinds: Record<ModelSlotId, ModelSlotView['probeKind']> = {
    chat: 'chat',
    worker: 'chat',
    memory: 'chat',
    embedding: 'embedding',
    rerank: 'rerank',
    ocr: 'ocr',
  }
  const canFollowPrimary = slot === 'worker' || slot === 'memory'
  return {
    slot,
    label: labels[slot],
    probeKind: probeKinds[slot],
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: `${slot}-model`,
    supportsVision: slot === 'ocr',
    contextWindow: slot === 'embedding' || slot === 'rerank' ? 8192 : 131072,
    supportsVisionOption: slot === 'chat' || slot === 'worker',
    supportsContextWindowOption: slot !== 'embedding' && slot !== 'rerank',
    canFollowPrimary,
    followingPrimary: canFollowPrimary,
    ...overrides,
  }
}

function makeAllSlots(overrides?: Partial<Record<ModelSlotId, Partial<ModelSlotView>>>): ModelSlotView[] {
  return MODEL_SLOT_IDS.map((id) => makeSlot(id, overrides?.[id]))
}

function makeChatStatus(overrides?: Partial<ChatStatusResponse>): ChatStatusResponse {
  return {
    sessionId: 'sess-1',
    thinkingTier: DEFAULT_THINKING_TIER,
    availableTiers: ['low', 'high', 'max'],
    context: { tokens: 120, window: 200000, acpEnabled: true },
    uiBlocksEnabled: true,
    sendShortcut: DEFAULT_SEND_SHORTCUT,
    sandboxMode: DEFAULT_SANDBOX_MODE,
    systemPrompt: '',
    inputCapabilities: { ...DEFAULT_CHAT_INPUT_CAPABILITIES, modalities: ['text', 'image'] },
    ...overrides,
  }
}

function setMockWindow(value: unknown): void {
  Object.defineProperty(globalThis, 'window', {
    value,
    configurable: true,
    writable: true,
  })
}

function stubWindow(overrides: {
  listModelConfigs?: () => Promise<ModelsListResponse>
  saveModelConfig?: (input: ModelSlotInput) => Promise<ModelSaveResponse>
  detectProviderModels?: (request: ModelDetectRequest) => Promise<ModelDetectResponse>
  checkModelConfig?: (request: ModelCheckRequest) => Promise<ModelCheckResponse>
  getChatStatus?: () => Promise<ChatStatusResponse>
}): void {
  setMockWindow({
    api: {
      listModelConfigs: overrides.listModelConfigs ?? (async () => ({ slots: makeAllSlots() })),
      saveModelConfig:
        overrides.saveModelConfig ??
        (async (input) => {
          const check: ModelCheckResult = {
            status: 'ok',
            checkedAt: '2026-12-26T00:00:00.000Z',
            latencyMs: 123,
          }
          const updated = makeSlot(input.slot, { ...input, lastCheck: check })
          return {
            slot: updated,
            slots: makeAllSlots({ [input.slot]: updated }),
            check,
            appliedImmediately: true,
          }
        }),
      detectProviderModels: overrides.detectProviderModels ?? (async () => ({ models: ['gpt-4o', 'gpt-4o-mini'] })),
      checkModelConfig:
        overrides.checkModelConfig ??
        (async ({ slot }) => {
          const check: ModelCheckResult = {
            status: 'ok',
            checkedAt: '2026-12-26T00:00:00.000Z',
            latencyMs: 88,
          }
          const updated = makeSlot(slot, { lastCheck: check })
          return {
            slot: updated,
            slots: makeAllSlots({ [slot]: updated }),
            check,
          }
        }),
      getChatStatus: overrides.getChatStatus ?? (async () => makeChatStatus()),
    },
  })
}

beforeEach(() => {
  useModelsStore.setState({
    slots: [],
    loading: false,
    error: null,
    savingSlot: null,
    checkingSlot: null,
    detecting: false,
    detectedModels: [],
    detectError: null,
  })
  useChatStore.setState({
    context: { tokens: 0, window: 0, acpEnabled: false },
    inputCapabilities: DEFAULT_CHAT_INPUT_CAPABILITIES,
  })
})

afterEach(() => {
  setMockWindow(originalWindow)
})

describe('useModelsStore', () => {
  test('load populates all 6 slots and handles IPC errors cleanly', async () => {
    stubWindow({})

    await useModelsStore.getState().load()

    const loaded = useModelsStore.getState()
    assert.equal(loaded.loading, false)
    assert.equal(loaded.error, null)
    assert.deepEqual(
      loaded.slots.map((s) => s.slot),
      ['chat', 'worker', 'memory', 'embedding', 'rerank', 'ocr']
    )

    stubWindow({
      listModelConfigs: async () => {
        throw new Error("Error invoking remote method 'models:list': Error: 读取配置失败")
      },
    })

    await useModelsStore.getState().load()

    const failed = useModelsStore.getState()
    assert.equal(failed.loading, false)
    assert.equal(failed.error, '读取配置失败')
  })

  test('detectModels populates detectedModels, surfaces errors, and resetDetection clears them', async () => {
    const requests: ModelDetectRequest[] = []
    stubWindow({
      detectProviderModels: async (req) => {
        requests.push(req)
        return { models: ['deepseek-chat', 'gpt-4o'] }
      },
    })

    const okResult = await useModelsStore.getState().detectModels({
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-123',
    })

    assert.deepEqual(okResult, { ok: true, models: ['deepseek-chat', 'gpt-4o'] })
    assert.equal(requests.length, 1)
    assert.equal(useModelsStore.getState().detecting, false)
    assert.deepEqual(useModelsStore.getState().detectedModels, ['deepseek-chat', 'gpt-4o'])
    assert.equal(useModelsStore.getState().detectError, null)

    stubWindow({
      detectProviderModels: async () => {
        throw new Error("Error invoking remote method 'models:detect': Error: 获取模型列表超时")
      },
    })

    const errResult = await useModelsStore.getState().detectModels({
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-123',
    })

    assert.deepEqual(errResult, { ok: false, error: '获取模型列表超时' })
    assert.equal(useModelsStore.getState().detecting, false)
    assert.deepEqual(useModelsStore.getState().detectedModels, [])
    assert.equal(useModelsStore.getState().detectError, '获取模型列表超时')

    useModelsStore.getState().resetDetection()
    assert.deepEqual(useModelsStore.getState().detectedModels, [])
    assert.equal(useModelsStore.getState().detectError, null)
  })

  test('save updates slots, returns check result, and hydrates chat status only for chat slot', async () => {
    let hydrateCalls = 0
    stubWindow({
      getChatStatus: async () => {
        hydrateCalls += 1
        return makeChatStatus({
          context: { tokens: 10, window: 200000, acpEnabled: true },
          inputCapabilities: { ...DEFAULT_CHAT_INPUT_CAPABILITIES, modalities: ['text', 'image'] },
        })
      },
    })

    const chatResult = await useModelsStore.getState().save({
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-chat',
      model: 'gpt-4o',
      supportsVision: true,
      contextWindow: 200000,
    })

    assert.equal(chatResult.ok, true)
    assert.equal(chatResult.check.status, 'ok')
    assert.equal(chatResult.check.latencyMs, 123)
    assert.equal(useModelsStore.getState().savingSlot, null)
    const chatSlot = useModelsStore.getState().slots.find((s) => s.slot === 'chat')
    assert.equal(chatSlot?.model, 'gpt-4o')
    assert.equal(chatSlot?.supportsVision, true)
    assert.equal(chatSlot?.contextWindow, 200000)

    await Promise.resolve()
    assert.equal(hydrateCalls, 1)
    assert.equal(useChatStore.getState().context.window, 200000)
    assert.deepEqual(useChatStore.getState().inputCapabilities.modalities, ['text', 'image'])

    const embeddingResult = await useModelsStore.getState().save({
      slot: 'embedding',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-embed',
      model: 'text-embedding-3-large',
      supportsVision: false,
      contextWindow: 8192,
    })

    assert.equal(embeddingResult.ok, true)
    await Promise.resolve()
    assert.equal(hydrateCalls, 1)
    const embedSlot = useModelsStore.getState().slots.find((s) => s.slot === 'embedding')
    assert.equal(embedSlot?.model, 'text-embedding-3-large')
  })

  test('recheck updates slot check status and handles failures cleanly', async () => {
    const failedCheck: ModelCheckResult = {
      status: 'error',
      checkedAt: '2026-12-26T00:05:00.000Z',
      latencyMs: 245,
      message: 'HTTP 401: Unauthorized',
    }
    stubWindow({
      checkModelConfig: async ({ slot }) => {
        const updated = makeSlot(slot, { lastCheck: failedCheck })
        return {
          slot: updated,
          slots: makeAllSlots({ [slot]: updated }),
          check: failedCheck,
        }
      },
    })

    const result = await useModelsStore.getState().recheck('ocr')
    assert.equal(result.ok, true)
    assert.equal(result.check.status, 'error')
    assert.equal(result.check.message, 'HTTP 401: Unauthorized')
    assert.equal(useModelsStore.getState().checkingSlot, null)
    const ocrSlot = useModelsStore.getState().slots.find((s) => s.slot === 'ocr')
    assert.deepEqual(ocrSlot?.lastCheck, failedCheck)

    stubWindow({
      checkModelConfig: async () => {
        throw new Error("Error invoking remote method 'models:check': Error: 网络不可达")
      },
    })

    const errResult = await useModelsStore.getState().recheck('ocr')
    assert.deepEqual(errResult, { ok: false, error: '网络不可达' })
    assert.equal(useModelsStore.getState().checkingSlot, null)
    assert.equal(useModelsStore.getState().error, '网络不可达')
  })
})
