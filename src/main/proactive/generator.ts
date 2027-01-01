// Isolated proactive message generator. Zero Electron or IM imports.

import type { MemoryChatClient } from '../memory/consolidator.ts'

export interface ProactiveGenerationItem {
  title: string
  changeSummary: string
  tense: 'preview' | 'current'
  allowModelSkip: boolean
  payloadJson?: string
}

export interface ProactiveGenerationInput {
  items: ProactiveGenerationItem[]
  allowModelSkip: boolean
  memorySnapshotText?: string
  recentDialogue: Array<{ role: 'user' | 'assistant'; text: string }>
  responsePreferences?: string
  recentSentSummaries: string[]
  maxChunkChars: number
  nowIso: string
  timeZone?: string
}

export type ProactiveGenerationOutput =
  | { action: 'send'; title: string; message: string; reason: string }
  | { action: 'skip'; title: string; reason: string }

export class ProactiveGeneratorError extends Error {
  readonly retryable: boolean
  constructor(message: string, options: { retryable: boolean }) {
    super(message)
    this.name = 'ProactiveGeneratorError'
    this.retryable = options.retryable
  }
}

const MAX_MEMORY_CONTEXT_CHARS = 4000
const MAX_DIALOGUE_ITEMS = 10
const MAX_RECENT_SUMMARY_ITEMS = 10

const GENERATOR_SYSTEM_PROMPT = `你是 Synova 的主动问候文案生成器。根据给定事件与上下文，生成一条自然、克制、有分寸的主动消息，或仅在明确允许跳过时决定跳过。

严格规则：
1. 仅输出合法 JSON：
   - 发送：{"action":"send","title":"简短标题","message":"2 到 4 句自然的话","reason":"简短理由"}
   - 跳过（仅当 allowModelSkip=true 时允许）：{"action":"skip","title":"简短标题","reason":"跳过原因"}
2. 若 allowModelSkip=false，action 必须为 "send"，不得跳过。
3. 正文保持 2 到 4 句自然、简短、真诚的话，不要像系统通知或模板公告，不要使用 Markdown 标题、代码块或项目符号列表。
4. 严格遵守每条事件的 tense 字段：
   - preview：事件即将到来（如明天/今晚稍后/接下来），用预告口吻，不要说成已经发生或正在度过当天。
   - current：事件就在今天或正在发生，用当下口吻。
5. 若事件包含 toneHint（例如 peaceful），务必遵循对应语气（如平和、轻柔、克制，避免过度欢快或喧闹）。
6. 严禁调用工具、提出执行命令、声称已修改记忆或承诺后台动作。
7. 避免重复 recentSentSummaries 中已经说过的主题或措辞；若提供了 responsePreferences，请尊重用户偏好。
8. message 不得为空、不得超过 maxChunkChars 字符、不得是原始 JSON 字符串。
9. 除该 JSON 对象外不要输出任何解释文字。`

function extractToneHint(payloadJson?: string): string | undefined {
  if (!payloadJson) return undefined
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const hint = (parsed as { toneHint?: unknown }).toneHint
    return typeof hint === 'string' && hint.trim() ? hint.trim() : undefined
  } catch {
    return undefined
  }
}

function looksLikeRawJson(text: string): boolean {
  const trimmed = text.trim()
  if (!(trimmed.startsWith('{') && trimmed.endsWith('}')) && !(trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return false
  }
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

function parseGeneratorJson(raw: string): Record<string, unknown> {
  let cleaned = raw.trim()
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned)
  if (fenceMatch) cleaned = fenceMatch[1]!.trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw new ProactiveGeneratorError('Proactive generator returned malformed JSON', { retryable: true })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProactiveGeneratorError('Proactive generator output must be a JSON object', { retryable: true })
  }
  return parsed as Record<string, unknown>
}

function buildUserPayload(input: ProactiveGenerationInput): string {
  const items = input.items.map((item) => {
    const toneHint = extractToneHint(item.payloadJson)
    return {
      title: item.title,
      changeSummary: item.changeSummary,
      tense: item.tense,
      allowModelSkip: item.allowModelSkip,
      ...(toneHint ? { toneHint } : {}),
    }
  })

  const payload: Record<string, unknown> = {
    nowIso: input.nowIso,
    ...(input.timeZone ? { timeZone: input.timeZone } : {}),
    allowModelSkip: input.allowModelSkip,
    maxChunkChars: input.maxChunkChars,
    events: items,
    recentDialogue: input.recentDialogue.slice(-MAX_DIALOGUE_ITEMS),
    recentSentSummaries: input.recentSentSummaries.slice(0, MAX_RECENT_SUMMARY_ITEMS),
  }

  if (input.memorySnapshotText && input.memorySnapshotText.trim()) {
    payload.memorySnapshot = input.memorySnapshotText.trim().slice(0, MAX_MEMORY_CONTEXT_CHARS)
  }
  if (input.responsePreferences && input.responsePreferences.trim()) {
    payload.responsePreferences = input.responsePreferences.trim()
  }

  return JSON.stringify(payload)
}

export async function generateProactiveMessage(params: {
  client: MemoryChatClient
  model: string
  input: ProactiveGenerationInput
  signal?: AbortSignal
}): Promise<ProactiveGenerationOutput> {
  const { client, model, input, signal } = params
  if (input.items.length === 0) {
    throw new ProactiveGeneratorError('No proactive items provided', { retryable: false })
  }

  const raw = await client.chatComplete({
    model,
    messages: [
      { role: 'system', content: GENERATOR_SYSTEM_PROMPT },
      { role: 'user', content: buildUserPayload(input) },
    ],
    temperature: 0.7,
    ...(signal ? { signal } : {}),
  })

  const parsed = parseGeneratorJson(raw)
  const fallbackTitle = input.items[0]!.title
  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : fallbackTitle
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : ''

  if (parsed.action === 'skip') {
    if (!input.allowModelSkip) {
      throw new ProactiveGeneratorError('Model attempted to skip a non-skippable proactive group', { retryable: true })
    }
    return { action: 'skip', title, reason }
  }

  if (parsed.action !== 'send') {
    throw new ProactiveGeneratorError(`Invalid proactive generator action: ${String(parsed.action)}`, {
      retryable: true,
    })
  }

  const message = typeof parsed.message === 'string' ? parsed.message.trim() : ''
  if (!message) {
    throw new ProactiveGeneratorError('Proactive generator returned empty message', { retryable: true })
  }
  if (message.length > input.maxChunkChars) {
    throw new ProactiveGeneratorError(
      `Proactive message exceeded maxChunkChars (${message.length} > ${input.maxChunkChars})`,
      { retryable: true }
    )
  }
  if (looksLikeRawJson(message)) {
    throw new ProactiveGeneratorError('Proactive generator returned raw JSON as message body', { retryable: true })
  }

  return { action: 'send', title, message, reason }
}
