import { eq } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { settings } from '../db/schema.ts'
import { VAULT_KEYS, getVault } from '../secrets/vault.ts'
import { SILICONFLOW_BASE_URL } from './config.ts'

// SiliconFlow HTTP 客户端（零依赖，fetch 注入便于测试）：camelCase 入参 → snake_case API 字段
// 503 共试 3 次、429 共试 4 次（递增退避，429 退避 ×10——TPM 窗口按分钟滚动，503 过载恢复快）；其余非 2xx 或重试耗尽 → 带 status+path+响应体的 Error

export type ChatContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: ChatContent
}

export interface NoulQuestion {
  type: 'noul'
  instructions: string
}

export interface ChoiceQuestion {
  type: 'choice'
  instructions: string
  criteria: Record<string, string> | string[]
}

export type SystemOneQuestion = NoulQuestion | ChoiceQuestion

export type SystemOneAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice?: unknown }
  | Record<string, unknown>

export interface SystemOneRequest {
  model: string
  state: unknown
  questions: Record<string, SystemOneQuestion>
}

export interface ChatCompleteRequest {
  model: string
  messages: ChatMessage[]
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
}

export interface EmbedRequest {
  model: string
  input: string[]
}

export interface RerankRequest {
  model: string
  query: string
  documents: string[]
  topN: number
}

export interface RerankResult {
  index: number
  score: number
}

export interface SiliconFlowClient {
  chatComplete(req: ChatCompleteRequest): Promise<string>
  systemOne(req: SystemOneRequest): Promise<Record<string, SystemOneAnswer>>
  embed(req: EmbedRequest): Promise<number[][]>
  rerank(req: RerankRequest): Promise<RerankResult[]>
}

const RETRYABLE_STATUSES = new Set([429, 503])

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new DOMException(
    typeof signal.reason === 'string' ? signal.reason : 'The operation was aborted.',
    'AbortError'
  )
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(toAbortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(toAbortError(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createSiliconFlowClient(opts: {
  apiKey: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  retryDelayMs?: number
  maxRetries?: number
}): SiliconFlowClient {
  const baseUrl = (opts.baseUrl ?? SILICONFLOW_BASE_URL).replace(/\/+$/, '')
  const doFetch = opts.fetchImpl ?? fetch
  const retryDelayMs = opts.retryDelayMs ?? 1000
  const maxTotalAttempts = opts.maxRetries === undefined ? undefined : Math.max(1, Math.floor(opts.maxRetries) + 1)

  const requestJson = async (path: string, body: unknown, signal?: AbortSignal): Promise<unknown> => {
    let lastError = ''
    let lastStatus = 0
    // 默认 503 过载恢复快共试 3 次、429 按分钟滚动共试 4 次且退避 ×10；显式 maxRetries=0 时仅发 1 次请求
    const loopLimit = maxTotalAttempts ?? 4
    for (let attempt = 0; attempt < loopLimit; attempt++) {
      if (signal?.aborted) throw toAbortError(signal)
      if (attempt > 0) {
        const allowed = maxTotalAttempts ?? (lastStatus === 429 ? 4 : 3)
        if (attempt >= allowed) break
        await sleepWithSignal(retryDelayMs * attempt * (lastStatus === 429 ? 10 : 1), signal)
      }
      if (signal?.aborted) throw toAbortError(signal)
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`
      const response = await doFetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      })
      const bodyText = await response.text()
      if (response.ok) return JSON.parse(bodyText) as unknown
      lastStatus = response.status
      lastError = `SiliconFlow ${response.status} ${path}: ${bodyText.slice(0, 200)}`
      if (!RETRYABLE_STATUSES.has(response.status)) throw new Error(lastError)
    }
    throw new Error(lastError)
  }

  return {
    async chatComplete(req: ChatCompleteRequest): Promise<string> {
      const body: Record<string, unknown> = { model: req.model, messages: req.messages }
      if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens
      if (req.temperature !== undefined) body.temperature = req.temperature
      const data = await requestJson('/chat/completions', body, req.signal)
      const content = (data as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content
      if (typeof content !== 'string') {
        throw new Error('SiliconFlow chat response missing choices[0].message.content')
      }
      return content
    },

    async systemOne(req: SystemOneRequest): Promise<Record<string, SystemOneAnswer>> {
      const data = await requestJson('/systemone', { model: req.model, state: req.state, questions: req.questions })
      const answers = (data as { answers?: unknown }).answers
      if (answers === null || typeof answers !== 'object') {
        throw new Error('SiliconFlow systemone response missing answers')
      }
      return answers as Record<string, SystemOneAnswer>
    },

    // 外部数据在客户端边界一次解析：索引顺序对齐输入顺序，坏向量直接抛错
    async embed(req: EmbedRequest): Promise<number[][]> {
      const data = await requestJson('/embeddings', { model: req.model, input: req.input })
      const items = (data as { data?: unknown }).data
      if (!Array.isArray(items) || items.length !== req.input.length) {
        throw new Error('SiliconFlow embeddings response has unexpected item count')
      }
      const sorted = [...items].sort((a, b) => itemIndex(a) - itemIndex(b))
      return sorted.map((item) => {
        const embedding = (item as { embedding?: unknown }).embedding
        if (!Array.isArray(embedding) || embedding.some((value) => typeof value !== 'number')) {
          throw new Error('SiliconFlow embeddings response has malformed vector')
        }
        return embedding as number[]
      })
    },

    async rerank(req: RerankRequest): Promise<RerankResult[]> {
      const data = await requestJson('/rerank', {
        model: req.model,
        query: req.query,
        documents: req.documents,
        top_n: req.topN,
      })
      const results = (data as { results?: unknown }).results
      if (!Array.isArray(results)) throw new Error('SiliconFlow rerank response missing results')
      const parsed = results.flatMap((item) => {
        const index = (item as { index?: unknown }).index
        const score = (item as { relevance_score?: unknown }).relevance_score
        if (typeof index !== 'number' || typeof score !== 'number') return []
        return [{ index, score }]
      })
      if (results.length > 0 && parsed.length === 0) {
        throw new Error('SiliconFlow rerank response has no usable results')
      }
      return parsed
    },
  }
}

function itemIndex(item: unknown): number {
  const index = (item as { index?: unknown }).index
  return typeof index === 'number' ? index : 0
}

export function readRagApiKey(db: AppDb): string {
  const fromVault = getVault(db).get(VAULT_KEYS.ragApiKey)?.trim()
  if (fromVault) return fromVault
  const row = db.select({ value: settings.value }).from(settings).where(eq(settings.key, 'rag.apiKey')).get()
  return row?.value?.trim() || process.env.SILICONFLOW_API_KEY?.trim() || ''
}

export function createRagClientFromSettings(db: AppDb): SiliconFlowClient {
  return createSiliconFlowClient({ apiKey: readRagApiKey(db) })
}
