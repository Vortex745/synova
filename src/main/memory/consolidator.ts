import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryTopicSummary } from '../../shared/protocol.ts'
import type { ChatCompleteRequest } from '../rag/siliconflow.ts'
import { textOf, unwrapUserMessageTexts } from '../chat/pi-shared.ts'
import {
  MEMORY_FILE_NAME,
  backupMemoryFile,
  listTopics,
  reconcileTopicIndex,
  withMemoryCommitLock,
  writeAtomically,
} from './store.ts'

export { MEMORY_FILE_NAME }

// 长期记忆整理器（无 electron 依赖，node --test 直跑）：
// 启动/手动触发时扫描 pi 会话 jsonl 增量 → 一次 chatComplete 浓缩 → 原子写 MEMORY.md。
// 记忆边界按 Anthropic《Components of Agent Memory》：只记"不重新推导就无法恢复"的信息
// （用户画像、偏好、决定、教训），不记当前会话能随时重新读出的临时状态与流水账。

export interface MemoryChatClient {
  chatComplete(req: ChatCompleteRequest): Promise<string>
}

// 续读账本：offsets 记每个会话 jsonl 已读到的字节，updatedAt 是上次整理成功时间
export interface MemoryMeta {
  offsets: Record<string, number>
  updatedAt: string | null
}

export interface ConsolidationResult {
  kind: 'ok' | 'no-change'
  content: string
  updatedAt: string | null
}

const MEMORY_META_NAME = 'memory.meta.json'
// 摘录预算：单文件取尾部，总量超限丢最旧会话（最新会话的信息价值最高）
const PER_FILE_CHARS = 12000
const TOTAL_CHARS = 48000
// 注入预算（Claude Code 同款）：MEMORY.md 只取前 200 行 / 25KB 进系统上下文
const CONTEXT_MAX_LINES = 200
const CONTEXT_MAX_CHARS = 25 * 1024
const MEMORY_MAX_RESPONSE_CHARS = 65536
const TOOL_RESULT_EXCERPT_CHARS = 200
const TRUNCATION_GUARD_MIN_CHARS = 200
const TRUNCATION_GUARD_RATIO = 0.3

export function readMemoryMeta(agentDir: string): MemoryMeta {
  const file = join(agentDir, MEMORY_META_NAME)
  if (!existsSync(file)) return { offsets: {}, updatedAt: null }
  try {
    const meta = JSON.parse(readFileSync(file, 'utf8')) as Partial<MemoryMeta>
    // 坏 meta 回落全量重读（安全方向：只多读，不漏读）；偏移值逐个校验，坏值当没读过
    const offsets: Record<string, number> = {}
    if (typeof meta.offsets === 'object' && meta.offsets !== null) {
      for (const [name, value] of Object.entries(meta.offsets)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) offsets[name] = value
      }
    }
    return { offsets, updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : null }
  } catch {
    return { offsets: {}, updatedAt: null }
  }
}

// 会话快照：agentDir 下每个 jsonl 的字节大小（启动判断零成本，只做 fs.stat）
export function snapshotSessions(agentDir: string): Record<string, number> {
  if (!existsSync(agentDir)) return {}
  const snapshot: Record<string, number> = {}
  for (const name of readdirSync(agentDir)) {
    if (!name.endsWith('.jsonl')) continue
    const target = join(agentDir, name)
    const stat = statSync(target)
    if (stat.isFile()) snapshot[name] = stat.size
  }
  return snapshot
}

// 按快照与账本算待读区间；文件变小（被重建）偏移归零全量重读。null = 无新增
function pendingReads(
  snapshot: Record<string, number>,
  meta: MemoryMeta
): Record<string, { from: number; to: number }> | null {
  const reads: Record<string, { from: number; to: number }> = {}
  for (const [name, size] of Object.entries(snapshot)) {
    const prev = meta.offsets[name] ?? 0
    const from = size < prev ? 0 : prev
    if (size > from) reads[name] = { from, to: size }
  }
  return Object.keys(reads).length > 0 ? reads : null
}

// 有效账本：MEMORY.md 缺失（被删）时偏移归零——旧内容必须能全量重读回来。
// 判断与续读共用这一个口径，hasNewContent 与 runConsolidation 不会各说各话
function effectiveMeta(agentDir: string): MemoryMeta {
  const meta = readMemoryMeta(agentDir)
  if (readMemoryFileText(agentDir) === '' && Object.keys(meta.offsets).length > 0) {
    return { offsets: {}, updatedAt: null }
  }
  return meta
}

export function hasNewContent(agentDir: string): boolean {
  return pendingReads(snapshotSessions(agentDir), effectiveMeta(agentDir)) !== null
}

// 彻底删除会话后同步清理 memory.meta.json 中该文件偏移，避免孤儿键常驻
export function removeMemoryMetaOffsetSync(agentDir: string, fileName: string): boolean {
  const file = join(agentDir, MEMORY_META_NAME)
  if (!fileName || !existsSync(file)) return false
  const meta = readMemoryMeta(agentDir)
  if (!(fileName in meta.offsets)) return false
  const nextOffsets = { ...meta.offsets }
  delete nextOffsets[fileName]
  writeAtomically(file, JSON.stringify({ offsets: nextOffsets, updatedAt: meta.updatedAt }))
  return true
}

export async function removeMemoryMetaOffset(agentDir: string, fileName: string): Promise<boolean> {
  if (!fileName || !existsSync(join(agentDir, MEMORY_META_NAME))) return false
  return withMemoryCommitLock(agentDir, () => removeMemoryMetaOffsetSync(agentDir, fileName))
}

function readMemoryFileText(agentDir: string): string {
  const file = join(agentDir, MEMORY_FILE_NAME)
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

// 自由格式 XML 边界整理提示词（A2）：取消固定四节模板与 # 既有记忆包装头，杜绝标签回流
const CONSOLIDATION_SYSTEM_PROMPT = `你是长期记忆整理器。输入用 XML 标签包裹：<existing_memory>（既有记忆）、<topic_files>（现有专题文件列表）、<new_transcript>（本轮新增对话摘录）。输出更新后的完整 MEMORY.md 正文（Markdown）。
按内容自由组织 ## 小节，只保留高频全局核心信息：已被验证的事实、用户偏好、关键决定、验证过的经验教训。目标不超过 120 行。
新信息与旧结论冲突时，只保留当前生效的结论，彻底删除被推翻的旧表述（不要用括号附注旧做法）。
丢弃闲聊、一次性计算、临时界面状态与任务中间流水账。
若 <topic_files> 非空，在文末列出 "- memory/<文件名>：<一句话说明>"；禁止编造 <topic_files> 中未列出的文件。
没有新增有效信息时，原样输出 <existing_memory> 的内容。
直接输出 Markdown 正文，禁止输出代码块围栏、解释文字或任何 XML 标签。`

function buildMessages(
  prior: string,
  transcript: string,
  topics: MemoryTopicSummary[]
): ChatCompleteRequest['messages'] {
  const topicText =
    topics.length > 0
      ? topics.map((topic) => `- memory/${topic.name}：${topic.summary || topic.name}`).join('\n')
      : '（无）'
  return [
    { role: 'system', content: CONSOLIDATION_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        '<existing_memory>',
        prior || '（尚无记忆）',
        '</existing_memory>',
        '',
        '<topic_files>',
        topicText,
        '</topic_files>',
        '',
        '<new_transcript>',
        transcript,
        '</new_transcript>',
      ].join('\n'),
    },
  ]
}

// jsonl 行 → "用户：…/助手：…/工具结果：…/工具报错：…" 摘录。防御式解析：坏行跳过不炸
function extractTranscriptText(raw: string): string {
  const lines: string[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: { type?: string; message?: { role?: string; content?: unknown; isError?: boolean } }
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (entry?.type !== 'message') continue
    const { role, content, isError } = entry.message ?? {}
    if (role === 'user') {
      for (const part of unwrapUserMessageTexts(textOf({ role, content }))) {
        lines.push(`用户：${part}`)
      }
      continue
    }
    if (role === 'assistant') {
      const text = textOf({ role, content }).trim()
      if (text) lines.push(`助手：${text}`)
      continue
    }
    if (role === 'toolResult') {
      const excerpt = textOf({ role, content }).replace(/\s+/g, ' ').trim().slice(0, TOOL_RESULT_EXCERPT_CHARS)
      if (excerpt) lines.push(`${isError ? '工具报错' : '工具结果'}：${excerpt}`)
    }
  }
  return lines.join('\n')
}

// 按待读区间提取摘录：最新会话优先保留，总量超限丢最旧；
// 被丢弃的会话偏移照样前进（旧流水账按设计不回头补读）
function extractNewContent(agentDir: string, reads: Record<string, { from: number; to: number }>): string {
  const parts: Array<{ mtime: number; text: string }> = []
  for (const [name, range] of Object.entries(reads)) {
    const text = extractTranscriptText(readRange(join(agentDir, name), range.from, range.to))
    parts.push({ mtime: statSync(join(agentDir, name)).mtimeMs, text })
  }
  parts.sort((a, b) => b.mtime - a.mtime)
  const kept: string[] = []
  let total = 0
  for (const part of parts) {
    const text = part.text.length > PER_FILE_CHARS ? part.text.slice(-PER_FILE_CHARS) : part.text
    if (total + text.length > TOTAL_CHARS) break
    kept.push(text)
    total += text.length
  }
  return kept.filter((text) => text.length > 0).join('\n')
}

export async function runConsolidation(options: {
  agentDir: string
  client: MemoryChatClient
  model: string
}): Promise<ConsolidationResult> {
  const { agentDir, client, model } = options
  const meta = effectiveMeta(agentDir)
  const prior = readMemoryFileText(agentDir)
  const snapshot = snapshotSessions(agentDir)
  const reads = pendingReads(snapshot, meta)
  if (reads === null) return { kind: 'no-change', content: prior, updatedAt: meta.updatedAt }
  const transcript = extractNewContent(agentDir, reads)
  // 落账偏移：读过的推进到 EOF，孤儿条目（会话文件已删）清除，未读的保留
  const offsets: Record<string, number> = {}
  for (const name of Object.keys(snapshot)) {
    const end = reads[name]?.to ?? meta.offsets[name]
    if (end !== undefined) offsets[name] = end
  }
  if (transcript === '') {
    await withMemoryCommitLock(agentDir, () => {
      writeAtomically(join(agentDir, MEMORY_META_NAME), JSON.stringify({ offsets, updatedAt: meta.updatedAt }))
    })
    return { kind: 'no-change', content: prior, updatedAt: meta.updatedAt }
  }
  // LLM 网络请求绝不进提交锁，避免长时间阻塞 concurrent memory_write
  const topicsBefore = listTopics(agentDir)
  const reply = (await client.chatComplete({ model, messages: buildMessages(prior, transcript, topicsBefore) })).trim()
  return withMemoryCommitLock(agentDir, () => {
    if (reply.length === 0 || reply.length > MEMORY_MAX_RESPONSE_CHARS) {
      throw new Error(`整理结果非法：长度 ${reply.length}`)
    }
    if (prior.length >= TRUNCATION_GUARD_MIN_CHARS && reply.length < prior.length * TRUNCATION_GUARD_RATIO) {
      throw new Error(`整理结果疑似异常截断：旧长度 ${prior.length}，新长度 ${reply.length}`)
    }
    const finalContent = reconcileTopicIndex(reply, listTopics(agentDir))
    const updatedAt = new Date().toISOString()
    backupMemoryFile(agentDir)
    writeAtomically(join(agentDir, MEMORY_FILE_NAME), finalContent)
    writeAtomically(join(agentDir, MEMORY_META_NAME), JSON.stringify({ offsets, updatedAt }))
    return { kind: 'ok', content: finalContent, updatedAt }
  })
}

// 系统上下文注入用：MEMORY.md 前 200 行 / 25KB（注入层错误会传播到每个会话，必须小）
export function readMemoryForContext(agentDir: string): { path: string; content: string } | undefined {
  const file = join(agentDir, MEMORY_FILE_NAME)
  if (!existsSync(file)) return undefined
  const raw = readFileSync(file, 'utf8')
  if (raw.trim().length === 0) return undefined
  const content = raw.split('\n').slice(0, CONTEXT_MAX_LINES).join('\n').slice(0, CONTEXT_MAX_CHARS)
  return { path: file, content }
}

// fake 整理客户端：SUPER_AGENT_MODE=fake 的离线验收走这条，自由格式示例并保留整理中观测窗口
export function createFakeMemoryClient(delayMs: number, text?: string): MemoryChatClient {
  const reply =
    text ??
    [
      '## 核心背景',
      '- 使用 Synova 桌面端，偏好中文简洁回复。',
      '- 当前处于长期记忆分层改造离线验收（fake 模式，不发起真实网络调用）。',
    ].join('\n')
  return {
    async chatComplete() {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      return reply
    },
  }
}

// 读 [from, to) 字节区间（jsonl 只追加，偏移恒落在完整行边界）
function readRange(path: string, from: number, to: number): string {
  const fd = openSync(path, 'r')
  try {
    const length = to - from
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, from)
    return buffer.toString('utf8', 0, read)
  } finally {
    closeSync(fd)
  }
}
