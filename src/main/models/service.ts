import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  MODEL_SLOT_IDS,
  type ModelCheckRequest,
  type ModelCheckResponse,
  type ModelCheckResult,
  type ModelDetectRequest,
  type ModelProbeKind,
  type ModelProtocol,
  type ModelSaveResponse,
  type ModelSlotConfig,
  type ModelSlotId,
  type ModelSlotInput,
  type ModelSlotView,
} from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import { settings } from '../db/schema.ts'
import { createLogger } from '../logger.ts'
import { MODEL_EMBED, MODEL_LLM, MODEL_OCR, MODEL_RERANK, SILICONFLOW_BASE_URL } from '../rag/config.ts'
import { createSiliconFlowClient, readRagApiKey, type SiliconFlowClient } from '../rag/siliconflow.ts'

const modelsLog = createLogger('models')

const MODELS_CONFIG_SETTING_KEY = 'models.config'
const ROUTER_MODEL_SETTING_KEY = 'router.model'
const WORKER_MODEL_SETTING_KEY = 'worker.model'

const DEFAULT_DETECT_TIMEOUT_MS = 10_000
const DEFAULT_CHECK_TIMEOUT_MS = 15_000
const ERROR_MESSAGE_MAX_CHARS = 240

const TINY_TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGP4TyJgGNUwqmH4agAAr639H708R/EAAAAASUVORK5CYII='

const SILICONFLOW_THINKING_COMPAT = {
  thinkingFormat: 'qwen',
  supportsReasoningEffort: false,
  thinkingTokenBudgetField: 'thinking_budget',
  supportsDeveloperRole: false,
} as const

export interface ModelSlotSpec {
  slot: ModelSlotId
  label: string
  probeKind: ModelProbeKind
  piRole: 'router' | 'worker' | null
  piProviderId: 'synova-chat' | 'synova-worker' | null
  piProviderName: string | null
  canFollowPrimary: boolean
  supportsVisionOption: boolean
  supportsContextWindowOption: boolean
  defaultModel: string
  defaultVision: boolean
  defaultContextWindow: number
}

export const MODEL_SLOT_SPECS: Record<ModelSlotId, ModelSlotSpec> = {
  chat: {
    slot: 'chat',
    label: '主模型',
    probeKind: 'chat',
    piRole: 'router',
    piProviderId: 'synova-chat',
    piProviderName: 'Synova Chat',
    canFollowPrimary: false,
    supportsVisionOption: true,
    supportsContextWindowOption: true,
    defaultModel: MODEL_LLM,
    defaultVision: false,
    defaultContextWindow: 131072,
  },
  worker: {
    slot: 'worker',
    label: '后台任务',
    probeKind: 'chat',
    piRole: 'worker',
    piProviderId: 'synova-worker',
    piProviderName: 'Synova Worker',
    canFollowPrimary: true,
    supportsVisionOption: true,
    supportsContextWindowOption: true,
    defaultModel: MODEL_LLM,
    defaultVision: false,
    defaultContextWindow: 131072,
  },
  memory: {
    slot: 'memory',
    label: '长期记忆',
    probeKind: 'chat',
    piRole: null,
    piProviderId: null,
    piProviderName: null,
    canFollowPrimary: true,
    supportsVisionOption: false,
    supportsContextWindowOption: true,
    defaultModel: MODEL_LLM,
    defaultVision: false,
    defaultContextWindow: 131072,
  },
  embedding: {
    slot: 'embedding',
    label: '向量嵌入',
    probeKind: 'embedding',
    piRole: null,
    piProviderId: null,
    piProviderName: null,
    canFollowPrimary: false,
    supportsVisionOption: false,
    supportsContextWindowOption: false,
    defaultModel: MODEL_EMBED,
    defaultVision: false,
    defaultContextWindow: 8192,
  },
  rerank: {
    slot: 'rerank',
    label: '检索重排',
    probeKind: 'rerank',
    piRole: null,
    piProviderId: null,
    piProviderName: null,
    canFollowPrimary: false,
    supportsVisionOption: false,
    supportsContextWindowOption: false,
    defaultModel: MODEL_RERANK,
    defaultVision: false,
    defaultContextWindow: 8192,
  },
  ocr: {
    slot: 'ocr',
    label: '文档 OCR',
    probeKind: 'ocr',
    piRole: null,
    piProviderId: null,
    piProviderName: null,
    canFollowPrimary: false,
    supportsVisionOption: false,
    supportsContextWindowOption: true,
    defaultModel: MODEL_OCR,
    defaultVision: true,
    defaultContextWindow: 32768,
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function clampContextWindow(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const intVal = Math.trunc(value)
  if (intVal < MODEL_CONTEXT_WINDOW_MIN || intVal > MODEL_CONTEXT_WINDOW_MAX) return fallback
  return intVal
}

function parseProtocol(value: unknown): ModelProtocol {
  return value === 'openai-compatible' ? value : 'openai-compatible'
}

function parseCheckResult(raw: unknown): ModelCheckResult | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.status !== 'ok' && raw.status !== 'error') return undefined
  if (typeof raw.checkedAt !== 'string' || !raw.checkedAt) return undefined
  if (typeof raw.latencyMs !== 'number' || !Number.isFinite(raw.latencyMs) || raw.latencyMs < 0) return undefined
  const message = typeof raw.message === 'string' && raw.message.trim().length > 0 ? raw.message : undefined
  return {
    status: raw.status,
    checkedAt: raw.checkedAt,
    latencyMs: Math.round(raw.latencyMs),
    ...(message ? { message } : {}),
  }
}

function getSettingRaw(db: AppDb, key: string): string | undefined {
  return db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value
}

function setSettingRaw(db: AppDb, key: string, value: string): void {
  db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run()
}

function readStoredModelsMap(db: AppDb): Partial<Record<ModelSlotId, Record<string, unknown>>> {
  const raw = getSettingRaw(db, MODELS_CONFIG_SETTING_KEY)
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const out: Partial<Record<ModelSlotId, Record<string, unknown>>> = {}
    for (const slot of MODEL_SLOT_IDS) {
      const entry = parsed[slot]
      if (isRecord(entry)) out[slot] = entry
    }
    return out
  } catch {
    return {}
  }
}

function writeStoredModelsMap(
  db: AppDb,
  map: Partial<Record<ModelSlotId, ModelSlotConfig | Record<string, unknown>>>
): void {
  setSettingRaw(db, MODELS_CONFIG_SETTING_KEY, JSON.stringify(map))
}

function normalizeSupportsVision(spec: ModelSlotSpec, raw: unknown): boolean {
  if (spec.slot === 'ocr') return true
  if (!spec.supportsVisionOption) return spec.defaultVision
  return typeof raw === 'boolean' ? raw : spec.defaultVision
}

function hydrateFromStored(slot: ModelSlotId, raw: Record<string, unknown>, fallbackApiKey: string): ModelSlotConfig {
  const spec = MODEL_SLOT_SPECS[slot]
  const baseUrl =
    typeof raw.baseUrl === 'string' && raw.baseUrl.trim().length > 0
      ? normalizeBaseUrl(raw.baseUrl)
      : SILICONFLOW_BASE_URL
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : fallbackApiKey
  const model = typeof raw.model === 'string' && raw.model.trim().length > 0 ? raw.model.trim() : spec.defaultModel
  const supportsVision = normalizeSupportsVision(spec, raw.supportsVision)
  const contextWindow = spec.supportsContextWindowOption
    ? clampContextWindow(raw.contextWindow, spec.defaultContextWindow)
    : spec.defaultContextWindow
  const lastCheck = parseCheckResult(raw.lastCheck)
  return {
    slot,
    protocol: parseProtocol(raw.protocol),
    baseUrl,
    apiKey,
    model,
    supportsVision,
    contextWindow,
    ...(lastCheck ? { lastCheck } : {}),
  }
}

function hydrateFromPiModelsJson(db: AppDb, slot: 'chat' | 'worker', agentDir: string): ModelSlotConfig | null {
  const spec = MODEL_SLOT_SPECS[slot]
  const settingKey = slot === 'chat' ? ROUTER_MODEL_SETTING_KEY : WORKER_MODEL_SETTING_KEY
  const modelRef = getSettingRaw(db, settingKey)?.trim()
  if (!modelRef) return null

  const slashIdx = modelRef.indexOf('/')
  if (slashIdx <= 0 || slashIdx === modelRef.length - 1) return null
  const providerId = modelRef.slice(0, slashIdx)
  const modelId = modelRef.slice(slashIdx + 1)

  const modelsPath = join(agentDir, 'models.json')
  if (!existsSync(modelsPath)) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(modelsPath, 'utf8'))
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.providers)) return null

  const provider = parsed.providers[providerId]
  if (!isRecord(provider)) return null
  if (typeof provider.baseUrl !== 'string' || provider.baseUrl.trim().length === 0) return null

  const models = Array.isArray(provider.models) ? provider.models : []
  const matchedModel = models.find((item) => isRecord(item) && item.id === modelId)
  const modelEntry = isRecord(matchedModel) ? matchedModel : null

  const rawApiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : ''
  const apiKey = rawApiKey === 'not-required' ? '' : rawApiKey
  const inputModalities = modelEntry && Array.isArray(modelEntry.input) ? modelEntry.input : null
  const supportsVision = inputModalities ? inputModalities.includes('image') : spec.defaultVision
  const contextWindow = modelEntry
    ? clampContextWindow(modelEntry.contextWindow, spec.defaultContextWindow)
    : spec.defaultContextWindow

  return {
    slot,
    protocol: 'openai-compatible',
    baseUrl: normalizeBaseUrl(provider.baseUrl),
    apiKey,
    model: modelId,
    supportsVision,
    contextWindow,
  }
}

function pickLatestCheck(
  primaryCheck: ModelCheckResult | undefined,
  storedCheck: ModelCheckResult | undefined
): ModelCheckResult | undefined {
  if (!storedCheck) return primaryCheck
  if (!primaryCheck) return storedCheck
  const storedMs = Date.parse(storedCheck.checkedAt)
  const primaryMs = Date.parse(primaryCheck.checkedAt)
  if (Number.isFinite(storedMs) && Number.isFinite(primaryMs)) {
    return storedMs >= primaryMs ? storedCheck : primaryCheck
  }
  return storedCheck.checkedAt >= primaryCheck.checkedAt ? storedCheck : primaryCheck
}

function clearFollowingSlotsLastCheck(
  storedMap: Partial<Record<ModelSlotId, ModelSlotConfig | Record<string, unknown>>>
): void {
  for (const id of MODEL_SLOT_IDS) {
    if (!MODEL_SLOT_SPECS[id].canFollowPrimary) continue
    const entry = storedMap[id]
    if (entry && entry.followPrimary === true && 'lastCheck' in entry) {
      storedMap[id] = { slot: id, followPrimary: true }
    }
  }
}

function toSlotView(config: ModelSlotConfig): ModelSlotView {
  const spec = MODEL_SLOT_SPECS[config.slot]
  return {
    ...config,
    label: spec.label,
    probeKind: spec.probeKind,
    supportsVisionOption: spec.supportsVisionOption,
    supportsContextWindowOption: spec.supportsContextWindowOption,
    canFollowPrimary: spec.canFollowPrimary,
    followingPrimary: spec.canFollowPrimary && config.followPrimary === true,
  }
}

export function getModelSlotConfig(db: AppDb, slot: ModelSlotId, agentDir?: string): ModelSlotConfig {
  const spec = MODEL_SLOT_SPECS[slot]
  const storedMap = readStoredModelsMap(db)
  const stored = storedMap[slot]

  if (spec.canFollowPrimary) {
    if (stored && stored.followPrimary === false) {
      return {
        ...hydrateFromStored(slot, stored, readRagApiKey(db)),
        followPrimary: false,
      }
    }

    if (!stored && slot === 'worker' && agentDir) {
      const workerRef = getSettingRaw(db, WORKER_MODEL_SETTING_KEY)?.trim()
      const routerRef = getSettingRaw(db, ROUTER_MODEL_SETTING_KEY)?.trim()
      const managedWorkerPrefix = `${MODEL_SLOT_SPECS.worker.piProviderId}/`
      if (workerRef && workerRef !== routerRef && !workerRef.startsWith(managedWorkerPrefix)) {
        const hydrated = hydrateFromPiModelsJson(db, 'worker', agentDir)
        if (hydrated) {
          return {
            ...hydrated,
            followPrimary: false,
          }
        }
      }
    }

    const primary = getModelSlotConfig(db, 'chat', agentDir)
    const storedCheck = stored ? parseCheckResult(stored.lastCheck) : undefined
    const lastCheck = pickLatestCheck(primary.lastCheck, storedCheck)
    return {
      slot,
      protocol: primary.protocol,
      baseUrl: primary.baseUrl,
      apiKey: primary.apiKey,
      model: primary.model,
      supportsVision: spec.supportsVisionOption ? primary.supportsVision : spec.defaultVision,
      contextWindow: primary.contextWindow,
      followPrimary: true,
      ...(lastCheck ? { lastCheck } : {}),
    }
  }

  if (stored) {
    return hydrateFromStored(slot, stored, readRagApiKey(db))
  }

  if (slot === 'chat' && agentDir) {
    const hydrated = hydrateFromPiModelsJson(db, 'chat', agentDir)
    if (hydrated) return hydrated
  }

  return {
    slot,
    protocol: 'openai-compatible',
    baseUrl: SILICONFLOW_BASE_URL,
    apiKey: readRagApiKey(db),
    model: spec.defaultModel,
    supportsVision: spec.defaultVision,
    contextWindow: spec.defaultContextWindow,
  }
}

export function listModelSlots(db: AppDb, agentDir?: string): ModelSlotView[] {
  return MODEL_SLOT_IDS.map((slot) => toSlotView(getModelSlotConfig(db, slot, agentDir)))
}

function isSiliconFlowDeepSeek(config: Pick<ModelSlotConfig, 'baseUrl' | 'model'>): boolean {
  try {
    const host = new URL(config.baseUrl).hostname.toLowerCase()
    if (host !== 'api.siliconflow.cn' && !host.endsWith('.siliconflow.cn') && !host.endsWith('.siliconflow.com')) {
      return false
    }
  } catch {
    return false
  }
  const model = config.model.toLowerCase()
  return model.includes('deepseek') && !model.includes('ocr')
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, content, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {}
    throw err
  }
}

export function syncPiModelsJson(db: AppDb, agentDir: string, slotsToSync?: readonly ('chat' | 'worker')[]): void {
  const storedMap = readStoredModelsMap(db)
  const targetSet = new Set<'chat' | 'worker'>()

  if (slotsToSync) {
    for (const slot of slotsToSync) targetSet.add(slot)
  } else {
    if (storedMap.chat !== undefined) targetSet.add('chat')
    if (storedMap.worker !== undefined) targetSet.add('worker')
  }

  if (targetSet.has('chat') && getModelSlotConfig(db, 'worker', agentDir).followPrimary === true) {
    targetSet.add('worker')
  }

  const targetSlots = (['chat', 'worker'] as const).filter((slot) => targetSet.has(slot))
  if (targetSlots.length === 0) return

  const modelsPath = join(agentDir, 'models.json')
  const currentText = existsSync(modelsPath) ? readFileSync(modelsPath, 'utf8') : undefined
  let file: Record<string, unknown> = {}
  if (currentText !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(currentText)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new Error(`models.json 格式损坏，无法同步模型配置：${reason}`, { cause: err })
    }
    if (!isRecord(parsed)) {
      throw new Error('models.json 顶层内容必须是 JSON 对象，无法同步模型配置')
    }
    file = { ...parsed }
  }

  const providers: Record<string, unknown> = isRecord(file.providers) ? { ...file.providers } : {}
  file.providers = providers

  for (const slot of targetSlots) {
    const spec = MODEL_SLOT_SPECS[slot]
    if (!spec.piProviderId || !spec.piProviderName) continue
    const config = getModelSlotConfig(db, slot, agentDir)
    const maxTokens = Math.min(8192, Math.max(1024, Math.floor(config.contextWindow / 4)))
    providers[spec.piProviderId] = {
      name: spec.piProviderName,
      api: 'openai-completions',
      baseUrl: config.baseUrl,
      apiKey: config.apiKey || 'not-required',
      models: [
        {
          id: config.model,
          name: config.model,
          input: config.supportsVision ? ['text', 'image'] : ['text'],
          contextWindow: config.contextWindow,
          maxTokens,
          ...(isSiliconFlowDeepSeek(config) ? { reasoning: true, compat: SILICONFLOW_THINKING_COMPAT } : {}),
        },
      ],
    }

    const settingKey = slot === 'chat' ? ROUTER_MODEL_SETTING_KEY : WORKER_MODEL_SETTING_KEY
    setSettingRaw(db, settingKey, `${spec.piProviderId}/${config.model}`)
  }

  const serialized = JSON.stringify(file, null, 2)
  if (serialized !== currentText) {
    mkdirSync(agentDir, { recursive: true })
    writeFileAtomic(modelsPath, serialized)
  }
}

export function syncConfiguredPiModels(db: AppDb, agentDir: string): void {
  try {
    syncPiModelsJson(db, agentDir)
  } catch (err) {
    modelsLog.warn('startup syncConfiguredPiModels skipped:', err)
  }
}

function scrubSecret(message: string, apiKey: string): string {
  const secret = apiKey.trim()
  if (secret.length < 4) return message
  return message.split(secret).join('***')
}

function extractRemoteErrorDetail(bodyText: string, apiKey: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed) return ''
  let detail = ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === 'string') {
        detail = parsed.error.message
      } else if (typeof parsed.message === 'string') {
        detail = parsed.message
      } else if (typeof parsed.detail === 'string') {
        detail = parsed.detail
      } else if (typeof parsed.error === 'string') {
        detail = parsed.error
      }
    }
  } catch {
    detail = trimmed
  }
  const normalized = scrubSecret(detail.replace(/\s+/g, ' ').trim(), apiKey)
  return normalized.slice(0, ERROR_MESSAGE_MAX_CHARS)
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return err.name === 'AbortError' || err.name === 'TimeoutError'
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export async function detectOpenAiModels(
  request: ModelDetectRequest,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<string[]> {
  const fetchImpl = options?.fetchImpl ?? fetch
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS
  const baseUrl = normalizeBaseUrl(request.baseUrl)
  const apiKey = request.apiKey.trim()

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  let response: Response
  try {
    response = await fetchWithTimeout(fetchImpl, `${baseUrl}/models`, { method: 'GET', headers }, timeoutMs)
  } catch (err) {
    if (isAbortError(err)) {
      throw new Error('获取模型列表超时，请检查接口地址或网络连接', { cause: err })
    }
    const detail = scrubSecret(err instanceof Error ? err.message : String(err), apiKey)
    throw new Error(`获取模型列表失败：${detail}`, { cause: err })
  }

  const bodyText = await response.text()
  if (!response.ok) {
    const detail = extractRemoteErrorDetail(bodyText, apiKey)
    throw new Error(`获取模型列表失败（HTTP ${response.status}${detail ? `：${detail}` : ''}）`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    throw new Error('接口返回的模型列表不是合法 JSON')
  }

  if (!isRecord(parsed)) {
    throw new Error('接口返回的模型列表格式无效')
  }

  const ids = new Set<string>()
  if (Array.isArray(parsed.data)) {
    for (const item of parsed.data) {
      if (isRecord(item) && typeof item.id === 'string' && item.id.trim().length > 0) {
        ids.add(item.id.trim())
      }
    }
  } else if (Array.isArray(parsed.models)) {
    for (const item of parsed.models) {
      if (isRecord(item)) {
        const candidate = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : undefined
        if (candidate && candidate.trim().length > 0) ids.add(candidate.trim())
      }
    }
  } else {
    throw new Error('接口返回的模型列表格式无效（缺少 data 或 models 数组）')
  }

  const models = Array.from(ids).sort((a, b) => a.localeCompare(b))
  if (models.length === 0) {
    throw new Error('未检测到可用模型，请手动填写模型名称')
  }
  return models
}

function buildProbeRequest(config: ModelSlotConfig, probeKind: ModelProbeKind): { path: string; body: unknown } {
  switch (probeKind) {
    case 'chat':
      return {
        path: '/chat/completions',
        body: {
          model: config.model,
          messages: [{ role: 'user', content: 'Hi' }],
          max_tokens: 1,
          temperature: 0,
        },
      }
    case 'ocr':
      return {
        path: '/chat/completions',
        body: {
          model: config.model,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: TINY_TEST_PNG_DATA_URL } },
                { type: 'text', text: 'OCR' },
              ],
            },
          ],
          max_tokens: 1,
        },
      }
    case 'embedding':
      return {
        path: '/embeddings',
        body: {
          model: config.model,
          input: ['ping'],
        },
      }
    case 'rerank':
    default:
      return {
        path: '/rerank',
        body: {
          model: config.model,
          query: 'ping',
          documents: ['ping'],
          top_n: 1,
        },
      }
  }
}

function validateProbeResponse(probeKind: ModelProbeKind, data: unknown): string | null {
  if (!isRecord(data)) return '响应体不是合法的 JSON 对象'
  switch (probeKind) {
    case 'chat':
    case 'ocr':
      return Array.isArray(data.choices) && data.choices.length > 0 ? null : '响应格式不符合预期（缺少 choices）'
    case 'embedding': {
      const first = Array.isArray(data.data) ? data.data[0] : undefined
      const embedding = isRecord(first) ? first.embedding : undefined
      return Array.isArray(embedding) && embedding.length > 0 ? null : '响应格式不符合预期（缺少 embedding 向量）'
    }
    case 'rerank':
    default:
      return Array.isArray(data.results) ? null : '响应格式不符合预期（缺少 results）'
  }
}

export async function checkModelAvailability(
  config: ModelSlotConfig,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<ModelCheckResult> {
  const startedAt = Date.now()
  const fetchImpl = options?.fetchImpl ?? fetch
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  const spec = MODEL_SLOT_SPECS[config.slot]
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const apiKey = config.apiKey.trim()

  const finish = (status: 'ok' | 'error', message?: string): ModelCheckResult => ({
    status,
    checkedAt: new Date().toISOString(),
    latencyMs: Math.max(0, Date.now() - startedAt),
    ...(message ? { message } : {}),
  })

  try {
    const { path, body } = buildProbeRequest(config, spec.probeKind)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`

    const response = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}${path}`,
      { method: 'POST', headers, body: JSON.stringify(body) },
      timeoutMs
    )
    const bodyText = await response.text()
    if (!response.ok) {
      const detail = extractRemoteErrorDetail(bodyText, apiKey)
      return finish('error', detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      return finish('error', '响应体不是合法的 JSON')
    }

    const validationError = validateProbeResponse(spec.probeKind, parsed)
    if (validationError) return finish('error', validationError)
    return finish('ok')
  } catch (err) {
    if (isAbortError(err)) return finish('error', '请求超时')
    const detail = scrubSecret(err instanceof Error ? err.message : String(err), apiKey)
    return finish('error', detail.slice(0, ERROR_MESSAGE_MAX_CHARS) || '网络请求失败')
  }
}

function isSameModelConfig(a: ModelSlotConfig, b: ModelSlotConfig): boolean {
  return (
    a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl &&
    a.apiKey === b.apiKey &&
    a.model === b.model &&
    a.supportsVision === b.supportsVision &&
    a.contextWindow === b.contextWindow &&
    (a.followPrimary === true) === (b.followPrimary === true)
  )
}

export async function saveModelSlotConfig(
  db: AppDb,
  agentDir: string,
  input: ModelSlotInput,
  options?: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    onChatModelUpdated?: () => Promise<boolean>
  }
): Promise<ModelSaveResponse> {
  const spec = MODEL_SLOT_SPECS[input.slot]

  if (spec.canFollowPrimary && input.followPrimary === true) {
    const storedMap = readStoredModelsMap(db)
    storedMap[input.slot] = { slot: input.slot, followPrimary: true }
    writeStoredModelsMap(db, storedMap)

    if (input.slot === 'worker') {
      syncPiModelsJson(db, agentDir, ['worker'])
    }

    const effective = getModelSlotConfig(db, input.slot, agentDir)
    const check = await checkModelAvailability(effective, options)
    const latestStored = getModelSlotConfig(db, input.slot, agentDir)
    let persistedConfig: ModelSlotConfig = latestStored
    if (isSameModelConfig(latestStored, effective)) {
      persistedConfig = { ...latestStored, lastCheck: check }
      const nextMap = readStoredModelsMap(db)
      nextMap[input.slot] = { slot: input.slot, followPrimary: true, lastCheck: check }
      writeStoredModelsMap(db, nextMap)
    }

    return {
      slot: toSlotView(persistedConfig),
      slots: listModelSlots(db, agentDir),
      check,
      appliedImmediately: true,
    }
  }

  const normalized: ModelSlotConfig = {
    slot: input.slot,
    protocol: parseProtocol(input.protocol),
    baseUrl: normalizeBaseUrl(input.baseUrl),
    apiKey: input.apiKey.trim(),
    model: input.model.trim(),
    supportsVision: normalizeSupportsVision(spec, input.supportsVision),
    contextWindow: spec.supportsContextWindowOption
      ? clampContextWindow(input.contextWindow, spec.defaultContextWindow)
      : spec.defaultContextWindow,
    ...(spec.canFollowPrimary ? { followPrimary: false } : {}),
  }

  const storedMap = readStoredModelsMap(db)
  storedMap[input.slot] = { ...normalized }
  if (input.slot === 'chat') clearFollowingSlotsLastCheck(storedMap)
  writeStoredModelsMap(db, storedMap)

  if (input.slot === 'chat' || input.slot === 'worker') {
    syncPiModelsJson(db, agentDir, [input.slot])
  }

  let appliedImmediately = true
  if (input.slot === 'chat' && options?.onChatModelUpdated) {
    appliedImmediately = await options.onChatModelUpdated()
  }

  const check = await checkModelAvailability(normalized, options)
  const latestStored = getModelSlotConfig(db, input.slot, agentDir)
  let persistedConfig: ModelSlotConfig = latestStored
  if (isSameModelConfig(latestStored, normalized)) {
    persistedConfig = { ...normalized, lastCheck: check }
    const nextMap = readStoredModelsMap(db)
    nextMap[input.slot] = { ...persistedConfig }
    if (input.slot === 'chat') clearFollowingSlotsLastCheck(nextMap)
    writeStoredModelsMap(db, nextMap)
  }

  return {
    slot: toSlotView(persistedConfig),
    slots: listModelSlots(db, agentDir),
    check,
    appliedImmediately,
  }
}

export async function recheckModelSlot(
  db: AppDb,
  agentDir: string,
  request: ModelCheckRequest | ModelSlotId,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<ModelCheckResponse> {
  const slot = typeof request === 'string' ? request : request.slot
  const spec = MODEL_SLOT_SPECS[slot]
  const current = getModelSlotConfig(db, slot, agentDir)
  const check = await checkModelAvailability(current, options)
  const latestStored = getModelSlotConfig(db, slot, agentDir)
  let persistedConfig: ModelSlotConfig = latestStored
  if (isSameModelConfig(latestStored, current)) {
    persistedConfig = { ...current, lastCheck: check }
    const storedMap = readStoredModelsMap(db)
    if (spec.canFollowPrimary && current.followPrimary === true) {
      storedMap[slot] = { slot, followPrimary: true, lastCheck: check }
    } else {
      storedMap[slot] = { ...persistedConfig }
      if (slot === 'chat') clearFollowingSlotsLastCheck(storedMap)
    }
    writeStoredModelsMap(db, storedMap)
  }

  return {
    slot: toSlotView(persistedConfig),
    slots: listModelSlots(db, agentDir),
    check,
  }
}

export interface RagModelRuntime {
  embedding: { client: SiliconFlowClient; model: string }
  rerank: { client: SiliconFlowClient; model: string }
  ocr: { client: SiliconFlowClient; model: string }
  chat: { client: SiliconFlowClient; model: string }
}

export function getRagRuntimeFromSettings(db: AppDb, agentDir?: string): RagModelRuntime {
  const embedding = getModelSlotConfig(db, 'embedding', agentDir)
  const rerank = getModelSlotConfig(db, 'rerank', agentDir)
  const ocr = getModelSlotConfig(db, 'ocr', agentDir)
  const chat = getModelSlotConfig(db, 'chat', agentDir)
  return {
    embedding: {
      client: createSiliconFlowClient({ baseUrl: embedding.baseUrl, apiKey: embedding.apiKey }),
      model: embedding.model,
    },
    rerank: {
      client: createSiliconFlowClient({ baseUrl: rerank.baseUrl, apiKey: rerank.apiKey }),
      model: rerank.model,
    },
    ocr: {
      client: createSiliconFlowClient({ baseUrl: ocr.baseUrl, apiKey: ocr.apiKey }),
      model: ocr.model,
    },
    chat: {
      client: createSiliconFlowClient({ baseUrl: chat.baseUrl, apiKey: chat.apiKey }),
      model: chat.model,
    },
  }
}
