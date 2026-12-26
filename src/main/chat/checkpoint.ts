import type { ImageContent } from '@earendil-works/pi-ai'
import type { SessionEntry, SessionManager, SessionMessageEntry } from '@earendil-works/pi-coding-agent'
import { imagesOf, isInternalUserMessage, stripUserMetaBlocks, textOf } from './pi-shared.ts'

export const CHECKPOINT_ENTRY_TYPE = 'synova:checkpoint'

export type CheckpointStoppedDuring = 'stream' | 'tool' | 'crash'

export interface PausedCheckpointEntryData {
  kind: 'paused'
  preTurnEntryId: string | null
  pausedLeafId: string | null
  stoppedDuring: CheckpointStoppedDuring
  partialChars: number
  createdAt: string
}

export interface RolledBackCheckpointEntryData {
  kind: 'rolled_back'
  targetEntryId: string | null
  fromEntryId: string | null
  createdAt: string
}

export type CheckpointEntryData = PausedCheckpointEntryData | RolledBackCheckpointEntryData

export interface ActivePauseCheckpoint extends PausedCheckpointEntryData {
  entryId: string
}

export type ResumePlan =
  | {
      action: 'continue_prompt'
      hasPartialText: boolean
      omittedEntryIds: string[]
    }
  | {
      action: 'resend_last_user'
      lastUserEntryId: string
      lastUserParentId: string | null
      lastUserText: string
      lastUserImages?: ImageContent[]
      omittedEntryIds: string[]
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCheckpointData(value: unknown): CheckpointEntryData | null {
  if (!isRecord(value)) return null
  if (value.kind === 'paused') {
    const preTurnEntryId =
      typeof value.preTurnEntryId === 'string' || value.preTurnEntryId === null ? value.preTurnEntryId : undefined
    const pausedLeafId =
      typeof value.pausedLeafId === 'string' || value.pausedLeafId === null ? value.pausedLeafId : undefined
    const stoppedDuring =
      value.stoppedDuring === 'stream' || value.stoppedDuring === 'tool' || value.stoppedDuring === 'crash'
        ? value.stoppedDuring
        : undefined
    const partialChars =
      typeof value.partialChars === 'number' && Number.isFinite(value.partialChars) ? value.partialChars : 0
    const createdAt = typeof value.createdAt === 'string' ? value.createdAt : undefined
    if (preTurnEntryId === undefined || pausedLeafId === undefined || !stoppedDuring || !createdAt) return null
    return { kind: 'paused', preTurnEntryId, pausedLeafId, stoppedDuring, partialChars, createdAt }
  }
  if (value.kind === 'rolled_back') {
    const targetEntryId =
      typeof value.targetEntryId === 'string' || value.targetEntryId === null ? value.targetEntryId : undefined
    const fromEntryId =
      typeof value.fromEntryId === 'string' || value.fromEntryId === null ? value.fromEntryId : undefined
    const createdAt = typeof value.createdAt === 'string' ? value.createdAt : undefined
    if (targetEntryId === undefined || fromEntryId === undefined || !createdAt) return null
    return { kind: 'rolled_back', targetEntryId, fromEntryId, createdAt }
  }
  return null
}

/** 写入暂停存档点（追加为 custom 条目，不参与模型上下文，落盘存活） */
export function appendPauseCheckpoint(
  sessionManager: SessionManager,
  input: Omit<PausedCheckpointEntryData, 'kind' | 'createdAt'> & { createdAt?: string }
): ActivePauseCheckpoint {
  const data: PausedCheckpointEntryData = {
    kind: 'paused',
    preTurnEntryId: input.preTurnEntryId,
    pausedLeafId: input.pausedLeafId,
    stoppedDuring: input.stoppedDuring,
    partialChars: Math.max(0, input.partialChars),
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
  const entryId = sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, data)
  return { entryId, ...data }
}

/**
 * 读取当前分支尾部是否处于有效的暂停存档态。
 * 从叶节点回溯：若在遇到 paused 条目之前先遇到任意消息、压缩/分支摘要或 rolled_back，
 * 说明该暂停点已被后续对话或回退消费，返回 null。
 */
export function readActivePauseCheckpoint(sessionManager: SessionManager): ActivePauseCheckpoint | null {
  const branch = sessionManager.getBranch()
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]
    if (!entry) continue
    if (entry.type === 'custom' && entry.customType === CHECKPOINT_ENTRY_TYPE) {
      const parsed = parseCheckpointData(entry.data)
      if (!parsed) continue
      if (parsed.kind === 'paused') return { entryId: entry.id, ...parsed }
      return null
    }
    if (
      entry.type === 'message' ||
      entry.type === 'custom_message' ||
      entry.type === 'compaction' ||
      entry.type === 'branch_summary'
    ) {
      return null
    }
  }
  return null
}

/**
 * 在回退前提取被中止回合中用户输入的原话（跳过内部注入前缀并剥离显式技能展开块），
 * 用于回退后填回前端输入框草稿。
 */
export function extractTurnUserPrompt(
  sessionManager: SessionManager,
  preTurnEntryId: string | null,
  fromLeafId?: string | null
): string | undefined {
  const branch = sessionManager.getBranch(fromLeafId ?? undefined)
  const startIndex = preTurnEntryId === null ? 0 : branch.findIndex((entry) => entry.id === preTurnEntryId) + 1
  if (preTurnEntryId !== null && startIndex <= 0) return undefined
  for (let i = startIndex; i < branch.length; i++) {
    const entry = branch[i]
    if (!entry || entry.type !== 'message') continue
    if (entry.message.role !== 'user') continue
    const raw = textOf(entry.message)
    if (isInternalUserMessage(raw)) continue
    const cleaned = stripUserMetaBlocks(raw).trim()
    if (cleaned.length > 0 && !isInternalUserMessage(cleaned)) return cleaned
  }
  return undefined
}

/**
 * 持久化回退到指定节点：先移动内存 leafId，再立刻追加一条 rolled_back custom 条目把新叶节点写入 .jsonl。
 * 这样即使不马上发送新消息就重启应用，SessionManager.open() 仍会停在回退后的分支上。
 */
export function rollbackToEntry(
  sessionManager: SessionManager,
  targetEntryId: string | null
): { rollbackEntryId: string; fromEntryId: string | null } {
  const fromEntryId = sessionManager.getLeafId()
  if (targetEntryId === null) {
    sessionManager.resetLeaf()
  } else {
    sessionManager.branch(targetEntryId)
  }
  const data: RolledBackCheckpointEntryData = {
    kind: 'rolled_back',
    targetEntryId,
    fromEntryId,
    createdAt: new Date().toISOString(),
  }
  const rollbackEntryId = sessionManager.appendCustomEntry(CHECKPOINT_ENTRY_TYPE, data)
  return { rollbackEntryId, fromEntryId }
}

function getToolCallIds(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const part of content) {
    if (isRecord(part) && part.type === 'toolCall' && typeof part.id === 'string') {
      ids.push(part.id)
    }
  }
  return ids
}

function isMessageEntry(entry: SessionEntry): entry is SessionMessageEntry {
  return entry.type === 'message'
}

/**
 * 清洗即将续跑的会话尾部，确保发给上游模型时满足协议一致性：
 * 1. 未配对的 toolCall（崩溃中断）→ 用 appendContextEdit(id, null) 持久省略该 assistant 与其残缺 toolResult。
 * 2. 无可见正文的 aborted/error assistant → 同样用 appendContextEdit(id, null) 省略。
 * 3. 若清洗后尾部落在 user 消息 → 返回 resend_last_user，由调用方 branch 到父节点重发以避免连续双 user。
 * 4. 其余情况（带半截正文的 assistant、完整配对的 toolResult、正常结束的 assistant）→ 返回 continue_prompt。
 */
export function sanitizeResumableTail(sessionManager: SessionManager): ResumePlan {
  const omittedEntryIds: string[] = []

  // 循环直到尾部稳定（最多迭代当前投影长度次，防止死循环）
  for (let guard = 0; guard < 16; guard++) {
    const projected = sessionManager.buildSessionProjection().entries.filter((item) => item.messages.length > 0)
    if (projected.length === 0) {
      return { action: 'continue_prompt', hasPartialText: false, omittedEntryIds }
    }

    // 收集末尾连续的 toolResult（若有）
    let idx = projected.length - 1
    const trailingToolResults: Array<{ entryId: string; toolCallId?: string }> = []
    while (idx >= 0) {
      const item = projected[idx]
      if (!item) break
      const msg = item.messages[0]
      if (msg && msg.role === 'toolResult') {
        const toolCallId =
          isRecord(msg) && typeof (msg as { toolCallId?: unknown }).toolCallId === 'string'
            ? (msg as { toolCallId: string }).toolCallId
            : undefined
        trailingToolResults.push({ entryId: item.sourceEntry.id, toolCallId })
        idx -= 1
      } else {
        break
      }
    }

    const tailItem = idx >= 0 ? projected[idx] : undefined
    const tailMsg = tailItem?.messages[0]

    // 存在孤儿 toolResult（前面没有对应 assistant）→ 省略之
    if (trailingToolResults.length > 0 && (!tailMsg || tailMsg.role !== 'assistant')) {
      for (const tr of trailingToolResults) {
        sessionManager.appendContextEdit(tr.entryId, null)
        omittedEntryIds.push(tr.entryId)
      }
      continue
    }

    if (tailItem && tailMsg && tailMsg.role === 'assistant') {
      const toolCallIds = getToolCallIds(tailMsg.content)
      if (toolCallIds.length > 0) {
        const resultIds = new Set(
          trailingToolResults.map((r) => r.toolCallId).filter((id): id is string => Boolean(id))
        )
        const allPaired = toolCallIds.every((id) => resultIds.has(id))
        if (allPaired) {
          // 工具调用与结果完整配对，末尾是 toolResult，可直接发续跑 user 指令
          return { action: 'continue_prompt', hasPartialText: false, omittedEntryIds }
        }
        // 未配对的 toolCall 会被上游模型拒绝：连同残缺的 toolResult 一起省略
        sessionManager.appendContextEdit(tailItem.sourceEntry.id, null)
        omittedEntryIds.push(tailItem.sourceEntry.id)
        for (const tr of trailingToolResults) {
          sessionManager.appendContextEdit(tr.entryId, null)
          omittedEntryIds.push(tr.entryId)
        }
        continue
      }

      const stopReason = isRecord(tailMsg) ? (tailMsg as { stopReason?: unknown }).stopReason : undefined
      const visibleText = textOf({ role: 'assistant', content: tailMsg.content }).trim()
      if ((stopReason === 'aborted' || stopReason === 'error') && visibleText.length === 0) {
        sessionManager.appendContextEdit(tailItem.sourceEntry.id, null)
        omittedEntryIds.push(tailItem.sourceEntry.id)
        continue
      }
      return {
        action: 'continue_prompt',
        hasPartialText: stopReason === 'aborted' && visibleText.length > 0,
        omittedEntryIds,
      }
    }

    if (tailItem && tailMsg && tailMsg.role === 'user' && isMessageEntry(tailItem.sourceEntry)) {
      const lastUserImages = imagesOf({ role: 'user', content: tailMsg.content })
      return {
        action: 'resend_last_user',
        lastUserEntryId: tailItem.sourceEntry.id,
        lastUserParentId: tailItem.sourceEntry.parentId,
        lastUserText: textOf({ role: 'user', content: tailMsg.content }),
        ...(lastUserImages.length > 0 ? { lastUserImages } : {}),
        omittedEntryIds,
      }
    }

    return { action: 'continue_prompt', hasPartialText: false, omittedEntryIds }
  }

  return { action: 'continue_prompt', hasPartialText: false, omittedEntryIds }
}

/** 读取会话中第一条正常用户消息（供老库缺少 prompt 列时兜底） */
export function extractFirstUserPrompt(sessionManager: SessionManager): string | undefined {
  for (const entry of sessionManager.getBranch()) {
    if (entry.type !== 'message' || entry.message.role !== 'user') continue
    const raw = textOf(entry.message)
    const cleaned = stripUserMetaBlocks(raw).trim()
    if (cleaned.length > 0 && !isInternalUserMessage(cleaned)) return cleaned
  }
  return undefined
}
