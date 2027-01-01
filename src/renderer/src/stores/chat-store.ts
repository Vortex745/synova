import { create } from 'zustand'
import { toast } from '@/components/motion/toast'
// 相对路径 + 显式 .ts 扩展名：本文件被 node --test 直接跑（值导入要能被原生 ESM 解析）
import {
  DEFAULT_CHAT_INPUT_CAPABILITIES,
  DEFAULT_SANDBOX_MODE,
  type ChatApprovalRequestEvent,
  type ChatCheckpointEvent,
  type ChatCheckpointState,
  type ChatChunkEvent,
  type ChatCompactionEvent,
  type ChatContextStatus,
  type ChatHistoryEvent,
  type ChatImageAttachment,
  type ChatInputCapabilities,
  type ChatNoticeEvent,
  type ChatNoticeKind,
  type ChatPdfAttachment,
  type ChatSetSystemPromptResponse,
  type ChatStatusResponse,
  type ChatStopReason,
  type ChatStreamEvent,
  type ChatSubagentProgress,
  type ChatSubagentStepEvent,
  type ChatTaskActivityEvent,
  type ChatTaskEvent,
  type ChatTaskSnapshot,
  type ChatTaskStatus,
  type ChatTextFileAttachment,
  type ChatTextFileSummary,
  type ChatThinkingEvent,
  type ChatUiEvent,
  type SandboxApprovalDecision,
  type SandboxMode,
  type SendShortcut,
  type ThinkingTier,
} from '../../../shared/protocol.ts'
import { uiBlockKey, type UiBlockResult, type UiJsonValue } from '../../../shared/ui-blocks.ts'
import { skillNamesFromIds } from '../components/chat/skill-slash.ts'

export interface ChatSendRichPayload {
  imageIds?: string[]
  images?: ChatImageAttachment[]
  textFiles?: ChatTextFileAttachment[]
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  streaming: boolean
  // 压缩/分支摘要条目（重启恢复时来自 pi 会话），非逐字原文
  summary?: boolean
  // 终态语义随 done chunk 到达；缺省渲染层视为 'stop'
  stopReason?: ChatStopReason
  // 用户消息附带的已导入 PDF（静态展示，与正文同源持久化）
  attachments?: ChatPdfAttachment[]
  // 用户消息显式引用的技能名（与输入框同形态渲染为行内技能标签）
  skills?: string[]
  // 用户消息附带的多模态图片与纯文本/代码文件
  images?: ChatImageAttachment[]
  textFiles?: ChatTextFileSummary[]
}

// 工具生命周期行：start=正在调用，end 到达时就地替换为终态（key 由主进程指派，start/end 稳定一致）
export type ToolLine =
  | {
      key: string
      phase: 'start'
      input?: string
      output?: string
      toolName?: string
      displayTitle?: string
      detail?: string
      summary?: string
    }
  | {
      key: string
      phase: 'end'
      input?: string
      toolName?: string
      displayTitle?: string
      detail?: string
      summary?: string
      status: 'success' | 'error'
      output?: string
      durationMs?: number
    }

// 任务事件行：一个任务一行，状态就地更新（不逐 token）
// 子代理运行（Worker 内 pi-subagent 的一次调用）：start/update/end 按 key 合并成一条，progress 逐次覆盖合并
export interface SubagentRun {
  seq: number
  key: string
  taskId: string
  callId: string
  agent: string
  task?: string
  phase: 'running' | 'done' | 'failed'
  progress?: ChatSubagentProgress
  finalOutput?: string
  isError?: boolean
  updatedAt: number
}

interface DelegationChip {
  key: string
  text: string
  tone: 'running' | 'done' | 'failed'
}

function subagentRunKey(taskId: string, callId: string): string {
  return `${taskId}:${callId}`
}

// 头部子代理指示：运行中有优先（单个给 agent 名，多个给计数）；否则展示最近一次终态，直到下一次用户发送
export function selectDelegationChip(state: {
  subagentRunsByKey: Record<string, SubagentRun>
  recentSubagentKey: string | null
}): DelegationChip | null {
  const running = Object.values(state.subagentRunsByKey).filter((run) => run.phase === 'running')
  if (running.length > 0) {
    const latest = running.reduce((a, b) => (b.updatedAt >= a.updatedAt ? b : a))
    return {
      key: latest.key,
      tone: 'running',
      text: running.length === 1 ? `正在调用 ${latest.agent} 子智能体` : `${running.length} 个子智能体运行中`,
    }
  }
  const recent = state.recentSubagentKey ? state.subagentRunsByKey[state.recentSubagentKey] : undefined
  if (!recent) return null
  const failed = recent.phase === 'failed'
  return {
    key: recent.key,
    tone: failed ? 'failed' : 'done',
    text: failed ? `子智能体失败 · ${recent.agent}` : `子智能体已完成 · ${recent.agent}`,
  }
}

export interface TaskLine {
  taskId: string
  title: string
  status: ChatTaskStatus
  time: string
  resumable?: boolean
  report?: string
}

export interface PendingReplyEntry {
  userMessageId: string
  sessionId: string | null
  confirmed: boolean
}

function withoutPendingReply(
  pending: Record<string, PendingReplyEntry>,
  id: string | null | undefined
): Record<string, PendingReplyEntry> {
  if (!id || !(id in pending)) return pending
  const next = { ...pending }
  delete next[id]
  return next
}

function nextWaitingFlag(pending: Record<string, PendingReplyEntry>): boolean {
  return Object.keys(pending).length > 0
}

function errorMessageText(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function showPendingSwitchConfirm(count: number, runConfirmed: () => Promise<unknown>): void {
  toast(`切换会话将取消 ${count} 条待处理追问，原文会保留在原会话草稿`, {
    kind: 'action',
    durationMs: 10000,
    sheen: false,
    action: {
      label: '取消追问并切换',
      testId: 'confirm-switch-cancel-pending',
      onClick: async () => {
        try {
          await runConfirmed()
        } catch (err: unknown) {
          toast(errorMessageText(err, '切换失败') || '切换失败', {
            kind: 'status',
            tone: 'error',
            durationMs: 4000,
            sheen: false,
          })
        }
      },
    },
  })
}

// Worker 活动预览：每任务一条有界单行（非转录），seq 单调递增
export interface TaskActivity {
  seq: number
  kind: 'tool' | 'text'
  label: string
}

// 上下文压缩行：start=进行中，end 到达时按 seq 就地替换为终态
export interface CompactionLine {
  seq: number
  phase: 'start' | 'end'
  tokensBefore?: number
  error?: string
}

// 思考行：start=流式进行中，delta 只追加单行文本，end=终态。
// 与正文分平面，绝不写进 messagesById（思考不是回答）。
export interface ThinkingLine {
  key: string
  phase: 'start' | 'end'
  text: string
  startedAt?: number
  durationMs?: number
}

// 任一平面说「有运行中的流」：流式 assistant、进行中的工具、进行中的思考。
// 判活用 streaming 布尔而非 stopReason 缺省——历史恢复的 assistant 消息无 stopReason 但不在流式，
// done chunk 也可能不带 stopReason；两者都不能算活。
export function selectStreamingActive(state: ChatState): boolean {
  for (const message of Object.values(state.messagesById)) {
    if (message.role === 'assistant' && message.streaming) return true
  }
  for (const line of Object.values(state.toolLinesByKey)) {
    if (line.phase === 'start') return true
  }
  for (const line of Object.values(state.thinkingByKey)) {
    if (line.phase === 'start') return true
  }
  return false
}

// 时间线结构 ref：内容分平面存放（高频 chunk 只写单条内容，结构 ref 引用稳定）
export type TimelineRef =
  | { kind: 'message'; id: string }
  | { kind: 'tool'; key: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'approval'; id: string }
  | { kind: 'compaction'; seq: number }
  | { kind: 'thinking'; key: string }

function nowTime(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function snapshotToTaskLine(snap: ChatTaskSnapshot): TaskLine {
  const parsed = Date.parse(snap.created)
  const time = Number.isNaN(parsed)
    ? nowTime()
    : new Date(parsed).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  return {
    taskId: snap.taskId,
    title: snap.title,
    status: snap.status,
    time,
    resumable: snap.status === 'aborted' || snap.status === 'interrupted' ? Boolean(snap.resumable) : false,
    ...(snap.report !== undefined ? { report: snap.report } : {}),
  }
}

function taskLinesFromSnapshots(
  snapshots: ChatTaskSnapshot[] | undefined,
  sessionId?: string
): Record<string, TaskLine> {
  const out: Record<string, TaskLine> = {}
  for (const snap of snapshots ?? []) {
    if (sessionId && snap.sessionId !== sessionId) continue
    out[snap.taskId] = snapshotToTaskLine(snap)
  }
  return out
}

function anchorMessageIdOf(key: string): string | null {
  const sep = key.indexOf(':')
  return sep > 0 ? key.slice(0, sep) : null
}

// 顺序不变量：思考行与工具行永远排在所属 assistant 消息之前（提问 → 思考 → 工具 → 回答）。
// key 由主进程按 `${anchorMessageId}:${suffix}` 指派；消息行尚未出现时追加到末尾，
// 若消息行已存在（如同一回合先输出中间文本再调用工具，或事件交错到达），插到它前面；
// 思考行晚于同回合工具行到达时同时排在工具行之前，不拆散连续工具组。
function insertBeforeAnchor(
  refs: TimelineRef[],
  ref: Extract<TimelineRef, { kind: 'thinking' | 'tool' }>
): TimelineRef[] {
  const messageId = anchorMessageIdOf(ref.key)
  if (!messageId) return [...refs, ref]
  const index = refs.findIndex((item) => {
    if (item.kind === 'message' && item.id === messageId) return true
    if (ref.kind === 'thinking' && item.kind === 'tool' && anchorMessageIdOf(item.key) === messageId) return true
    return false
  })
  return index < 0 ? [...refs, ref] : [...refs.slice(0, index), ref, ...refs.slice(index)]
}

// 时间线 key：App 的 React key 与线程 FLIP 行注册共用
export function timelineKey(entry: TimelineRef): string {
  if (entry.kind === 'message') return entry.id
  if (entry.kind === 'tool') return entry.key
  if (entry.kind === 'task') return entry.taskId
  if (entry.kind === 'approval') return `approval-${entry.id}`
  if (entry.kind === 'thinking') return entry.key
  return `compaction-${entry.seq}`
}

// 消息分组（第 1 节）：相邻同角色气泡成组，驱动组角收紧与 4/16px 节奏。
// 纯函数：同一角色的相邻消息 first→mid→last，孤行为 single；摘要行与非消息行不参与
export type GroupPos = 'single' | 'first' | 'mid' | 'last' | null

export function groupPositions(refs: TimelineRef[], messagesById: Record<string, ChatMessage>): GroupPos[] {
  const roleOf = (ref: TimelineRef): 'user' | 'assistant' | null => {
    if (ref.kind !== 'message') return null
    const message = messagesById[ref.id]
    return message && !message.summary ? message.role : null
  }
  return refs.map((ref, i) => {
    const role = roleOf(ref)
    if (!role) return null
    const prevSame = i > 0 && roleOf(refs[i - 1]!) === role
    const nextSame = i < refs.length - 1 && roleOf(refs[i + 1]!) === role
    if (prevSame && nextSame) return 'mid'
    if (nextSame) return 'first'
    if (prevSame) return 'last'
    return 'single'
  })
}

export interface DeletedMessageSnapshot {
  id: string
  message: ChatMessage
  removedRefs: Array<{ index: number; ref: TimelineRef }>
  thinkingByKey: Record<string, ThinkingLine>
  toolLinesByKey: Record<string, ToolLine>
  uiBlocksByKey: Record<string, UiBlockResult>
  uiStateByKey: Record<string, Record<string, UiJsonValue>>
}

interface ChatState {
  currentSessionId: string | null
  timelineRefs: TimelineRef[]
  messagesById: Record<string, ChatMessage>
  toolLinesByKey: Record<string, ToolLine>
  subagentRunsByKey: Record<string, SubagentRun>
  recentSubagentKey: string | null
  detailSubagentKey: string | null
  taskLinesById: Record<string, TaskLine>
  approvalsById: Record<string, ChatApprovalRequestEvent>
  compactionsBySeq: Record<number, CompactionLine>
  activityByTaskId: Record<string, TaskActivity>
  thinkingByKey: Record<string, ThinkingLine>
  // 受控 UI 块：按 `${messageId}:${blockIndex}` 存放编译结果，与消息/时间线 refs 分平面
  uiBlocksByKey: Record<string, UiBlockResult>
  // 受控 UI 块交互状态：独立于编译结果，跨 streaming→ready 更新与 Markdown 模式切换保留用户操作
  uiStateByKey: Record<string, Record<string, UiJsonValue>>
  // 受控 UI 块开关（默认开启，侧边栏开关可关闭并持久化到主进程）
  uiBlocksEnabled: boolean
  sendShortcut: SendShortcut
  sandboxMode: SandboxMode
  systemPrompt: string
  thinkingTier: ThinkingTier
  availableTiers: ThinkingTier[]
  inputCapabilities: ChatInputCapabilities
  // 模型侧会话上下文用量；window=0 表示未知（进度条隐藏），acpEnabled=false 时压缩入口不可用
  context: ChatContextStatus
  // 模型未配置横幅：独立于普通警告，避免被扩展警告覆盖
  setupNotice: string | null
  notice: { kind: Exclude<ChatNoticeKind, 'model-not-configured'>; message: string } | null
  // 等待回复中（发送/重新生成后、首个 chunk 前）：水纹点阵挂时间线末尾
  awaitingReply: boolean
  /** 按预分配回复编号跟踪的待首段等待项：确认回包、其它回复首段、普通通知都不误清其它项 */
  pendingReplies: Record<string, PendingReplyEntry>
  // 暂停存档点：主对话中止且空闲时有值，新发送/续写/回退/切会话时清零
  checkpoint: ChatCheckpointState | null
  // 回退草稿注入：由 rollbackCheckpoint 写入，Composer 消费后清零
  draftInjection: { seq: number; text: string } | null
  // 首次 chat:history 到达前为 false：空会话首屏要等历史落定再显示，避免启动闪一下英雄区
  historyLoaded: boolean
  /** 历史恢复批次计数：时间线据此抑制整批入场动画 */
  historyRevision: number
  sendMessage: (
    text: string,
    skillIds?: string[],
    attachments?: ChatPdfAttachment[],
    rich?: ChatSendRichPayload
  ) => void
  resumeCheckpoint: () => Promise<void>
  rollbackCheckpoint: () => Promise<void>
  resumeTask: (taskId: string) => Promise<void>
  cancelTask: (taskId: string) => Promise<void>
  switchSession: (id: string) => Promise<void>
  startNewSession: () => Promise<void>
  consumeDraftInjection: (seq: number) => void
  hydrateStatus: () => Promise<ChatStatusResponse | null>
  changeThinkingTier: (tier: ThinkingTier) => void
  changeUiBlocksEnabled: (enabled: boolean) => void
  changeSendShortcut: (shortcut: SendShortcut) => void
  changeSandboxMode: (mode: SandboxMode) => Promise<void>
  resolveApproval: (id: string, decision: SandboxApprovalDecision) => Promise<void>
  saveSystemPrompt: (prompt: string) => Promise<ChatSetSystemPromptResponse>
  patchUiBlockState: (blockKey: string, patch: Record<string, UiJsonValue>) => void
  /** 手动压缩：主进程注入固定指令，由模型调用 ACP compress；失败走提示气泡 */
  requestCompression: () => void
  dismissNotice: () => void
  applyChatChunk: (event: ChatChunkEvent) => void
  applyChatThinking: (event: ChatThinkingEvent) => void
  applyChatStream: (event: ChatStreamEvent) => void
  applyChatSubagentStep: (event: ChatSubagentStepEvent) => void
  openSubagentDetail: (key: string) => void
  closeSubagentDetail: () => void
  dismissRecentSubagent: () => void
  applyChatTaskActivity: (event: ChatTaskActivityEvent) => void
  applyChatNotice: (event: ChatNoticeEvent) => void
  applyChatTaskEvent: (event: ChatTaskEvent) => void
  applyChatApprovalEvent: (event: ChatApprovalRequestEvent) => void
  applyChatCompaction: (event: ChatCompactionEvent) => void
  applyChatHistory: (event: ChatHistoryEvent) => void
  applyChatContext: (status: ChatContextStatus) => void
  applyChatUi: (event: ChatUiEvent) => void
  applyChatCheckpoint: (event: ChatCheckpointEvent) => void
  dropLastAssistantTurn: () => void
  deleteMessage: (id: string) => DeletedMessageSnapshot | null
  restoreDeletedMessage: (snapshot: DeletedMessageSnapshot) => boolean
}

export const useChatStore = create<ChatState>((set, get) => ({
  currentSessionId: null,
  timelineRefs: [],
  messagesById: {},
  toolLinesByKey: {},
  taskLinesById: {},
  approvalsById: {},
  compactionsBySeq: {},
  subagentRunsByKey: {},
  recentSubagentKey: null,
  detailSubagentKey: null,
  activityByTaskId: {},
  thinkingByKey: {},
  uiBlocksByKey: {},
  uiStateByKey: {},
  uiBlocksEnabled: true,
  sendShortcut: 'enter',
  sandboxMode: DEFAULT_SANDBOX_MODE,
  systemPrompt: '',
  thinkingTier: 'high',
  availableTiers: [],
  inputCapabilities: DEFAULT_CHAT_INPUT_CAPABILITIES,
  context: { tokens: 0, window: 0, acpEnabled: false },
  setupNotice: null,
  notice: null,
  awaitingReply: false,
  pendingReplies: {},
  checkpoint: null,
  draftInjection: null,
  historyLoaded: false,
  historyRevision: 0,
  sendMessage: (text, skillIds, attachments, rich) => {
    const id = crypto.randomUUID()
    const replyId = crypto.randomUUID()
    const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined
    const cleanSkills = skillNamesFromIds(skillIds)
    const cleanImageIds = rich?.imageIds && rich.imageIds.length > 0 ? rich.imageIds : undefined
    const cleanImages = rich?.images && rich.images.length > 0 ? rich.images : undefined
    const cleanTextFiles = rich?.textFiles && rich.textFiles.length > 0 ? rich.textFiles : undefined
    const sendOptions = {
      ...(cleanImageIds ? { imageIds: cleanImageIds } : {}),
      ...(cleanTextFiles ? { textFiles: cleanTextFiles } : {}),
      clientMessageId: replyId,
      ...(get().currentSessionId ? { targetSessionId: get().currentSessionId! } : {}),
    }
    const targetSessionId = get().currentSessionId
    set((state) => ({
      timelineRefs: [...state.timelineRefs, { kind: 'message', id }],
      pendingReplies: {
        ...state.pendingReplies,
        [replyId]: { userMessageId: id, sessionId: targetSessionId, confirmed: false },
      },
      messagesById: {
        ...state.messagesById,
        [id]: {
          id,
          role: 'user',
          content: text,
          streaming: false,
          ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
          ...(cleanSkills.length > 0 ? { skills: cleanSkills } : {}),
          ...(cleanImages ? { images: cleanImages } : {}),
          ...(cleanTextFiles ? { textFiles: cleanTextFiles } : {}),
        },
      },
      recentSubagentKey: null,
      awaitingReply: true,
      checkpoint: null,
    }))
    void window.api
      .sendChatMessage(text, skillIds, cleanAttachments, sendOptions)
      .then(() =>
        set((state) => {
          const entry = state.pendingReplies[replyId]
          if (!entry) return state
          return {
            pendingReplies: { ...state.pendingReplies, [replyId]: { ...entry, confirmed: true } },
          }
        })
      )
      .catch((err: unknown) => {
        set((state) => {
          const nextPending = withoutPendingReply(state.pendingReplies, replyId)
          return { pendingReplies: nextPending, awaitingReply: nextWaitingFlag(nextPending) }
        })
        toast(`发送失败：${errorMessageText(err, '发送失败')}`, {
          kind: 'status',
          tone: 'error',
          durationMs: 4500,
          sheen: false,
        })
      })
  },
  resumeCheckpoint: async () => {
    set({ awaitingReply: true, checkpoint: null })
    try {
      await window.api.resumeChatCheckpoint()
    } catch (err: unknown) {
      set((state) => ({ awaitingReply: nextWaitingFlag(state.pendingReplies) }))
      toast(errorMessageText(err, '继续失败') || '继续失败', {
        kind: 'status',
        tone: 'error',
        durationMs: 4000,
        sheen: false,
      })
    }
  },
  rollbackCheckpoint: async () => {
    try {
      const { restoredDraft } = await window.api.rollbackChatCheckpoint()
      if (restoredDraft) {
        set((state) => ({
          checkpoint: null,
          draftInjection: { seq: (state.draftInjection?.seq ?? 0) + 1, text: restoredDraft },
        }))
      } else {
        set({ checkpoint: null })
      }
      toast('已回退到暂停前', { kind: 'status', tone: 'success', durationMs: 2000, sheen: true })
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : '回退失败'
      const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      toast(message || '回退失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
    }
  },
  resumeTask: async (taskId) => {
    try {
      const result = await window.api.resumeTask(taskId)
      if (!result.ok) {
        toast(result.message || '续跑任务失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
      }
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : '续跑任务失败'
      const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      toast(message || '续跑任务失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
    }
  },
  cancelTask: async (taskId) => {
    try {
      const result = await window.api.cancelTask(taskId)
      if (!result.ok) {
        toast(result.message || '取消任务失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
      }
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : '取消任务失败'
      const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      toast(message || '取消任务失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
    }
  },
  switchSession: async (id) => {
    try {
      const res = await window.api.switchChatSession(id)
      if (!res.switched && res.pendingCount && res.pendingCount > 0) {
        showPendingSwitchConfirm(res.pendingCount, () => window.api.switchChatSession(id, true))
      }
    } catch (err: unknown) {
      toast(errorMessageText(err, '切换会话失败') || '切换会话失败', {
        kind: 'status',
        tone: 'error',
        durationMs: 4000,
        sheen: false,
      })
    }
  },
  startNewSession: async () => {
    try {
      const res = await window.api.newChatSession()
      if (!res.switched && res.pendingCount && res.pendingCount > 0) {
        showPendingSwitchConfirm(res.pendingCount, () => window.api.newChatSession(true))
      }
    } catch (err: unknown) {
      toast(errorMessageText(err, '新建会话失败') || '新建会话失败', {
        kind: 'status',
        tone: 'error',
        durationMs: 4000,
        sheen: false,
      })
    }
  },
  consumeDraftInjection: (seq) =>
    set((state) => (state.draftInjection?.seq === seq ? { draftInjection: null } : state)),
  // 归口 store 动作以绑定当前 store 实例身份：开发态 chat-store 热重载后，App 凭 [hydrateStatus] 依赖自动回捞档位与设置
  hydrateStatus: async () => {
    try {
      const status = await window.api.getChatStatus()
      set((prev) => {
        const nextApprovals = { ...prev.approvalsById }
        const nextRefs = [...prev.timelineRefs]
        for (const item of status.pendingApprovals ?? []) {
          const exists = Boolean(nextApprovals[item.id])
          nextApprovals[item.id] = item
          if (!exists) nextRefs.push({ kind: 'approval', id: item.id })
        }
        return {
          currentSessionId: status.sessionId ?? prev.currentSessionId,
          thinkingTier: status.thinkingTier,
          availableTiers: status.availableTiers,
          context: status.context,
          uiBlocksEnabled: status.uiBlocksEnabled,
          sendShortcut: status.sendShortcut,
          sandboxMode: status.sandboxMode ?? prev.sandboxMode,
          approvalsById: nextApprovals,
          timelineRefs: nextRefs,
          systemPrompt: status.systemPrompt ?? prev.systemPrompt,
          checkpoint: status.checkpoint ?? null,
          inputCapabilities: status.inputCapabilities ?? prev.inputCapabilities,
        }
      })
      return status
    } catch {
      return null
    }
  },
  changeSandboxMode: async (mode) => {
    const previous = get().sandboxMode
    set({ sandboxMode: mode })
    try {
      const result = await window.api.setSandboxMode(mode)
      set({ sandboxMode: result.mode })
      toast(result.mode === 'full-access' ? '已开启完全访问模式' : '已切换为审查模式', {
        kind: 'status',
        tone: result.mode === 'full-access' ? 'warning' : 'success',
        durationMs: 2200,
        sheen: false,
      })
    } catch (err: unknown) {
      set({ sandboxMode: previous })
      const raw = err instanceof Error ? err.message : '切换权限模式失败'
      const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      toast(message || '切换权限模式失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
    }
  },
  resolveApproval: async (id, decision) => {
    try {
      await window.api.resolveApproval(id, decision)
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : '提交审批结果失败'
      const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      toast(message || '提交审批结果失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
    }
  },
  // 档位切换：主进程回执是 clamp 后的真实值，用它校准 UI（要 max 但模型只到 medium 时显示 high）；
  // 失败回落 getChatStatus 重取真实状态
  changeThinkingTier: (tier) => {
    set({ thinkingTier: tier })
    window.api
      .setThinkingTier(tier)
      .then((r) => useChatStore.setState({ thinkingTier: r.thinkingTier, availableTiers: r.availableTiers }))
      .catch(() => {
        window.api
          .getChatStatus()
          .then((s) => {
            useChatStore.setState({ thinkingTier: s.thinkingTier, availableTiers: s.availableTiers })
          })
          .catch(() => {})
      })
  },
  requestCompression: () => {
    window.api.compressContext().catch((err: unknown) => {
      const raw = err instanceof Error ? err.message : '压缩请求失败'
      const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      toast(message, { kind: 'status', tone: 'error', durationMs: 4500, sheen: false })
    })
  },
  dismissNotice: () => set({ notice: null }),
  // UI 块开关：乐观写入，主进程回执校准；失败回落 getChatStatus 恢复真实值
  changeUiBlocksEnabled: (enabled) => {
    set({ uiBlocksEnabled: enabled })
    window.api
      .setUiBlocksEnabled(enabled)
      .then((r) => useChatStore.setState({ uiBlocksEnabled: r.enabled }))
      .catch(() => {
        window.api
          .getChatStatus()
          .then((s) => useChatStore.setState({ uiBlocksEnabled: s.uiBlocksEnabled }))
          .catch(() => {})
      })
  },
  // 发送快捷键：乐观写入，主进程回执校准；失败回落 getChatStatus 恢复真实值
  changeSendShortcut: (shortcut) => {
    set({ sendShortcut: shortcut })
    window.api
      .setSendShortcut(shortcut)
      .then((r) => useChatStore.setState({ sendShortcut: r.shortcut }))
      .catch(() => {
        window.api
          .getChatStatus()
          .then((s) => useChatStore.setState({ sendShortcut: s.sendShortcut }))
          .catch(() => {})
      })
  },
  saveSystemPrompt: async (prompt) => {
    const result = await window.api.setSystemPrompt(prompt)
    set({ systemPrompt: result.systemPrompt })
    return result
  },
  patchUiBlockState: (blockKey, patch) => {
    if (Object.keys(patch).length === 0) return
    set((state) => ({
      uiStateByKey: {
        ...state.uiStateByKey,
        [blockKey]: { ...state.uiStateByKey[blockKey], ...patch },
      },
    }))
  },
  applyChatContext: (status) => set({ context: status }),
  applyChatCheckpoint: (event) => set({ checkpoint: event.checkpoint }),
  // UI 块结果按 `${messageId}:${blockIndex}` 写入独立平面，不触碰 messagesById/timelineRefs/uiStateByKey
  applyChatUi: (event) => {
    const result: UiBlockResult =
      event.status === 'error'
        ? { blockIndex: event.blockIndex, status: 'error', error: event.error }
        : {
            blockIndex: event.blockIndex,
            status: event.status,
            tree: event.tree,
            ...(event.state ? { state: event.state } : {}),
            ...(event.derived ? { derived: event.derived } : {}),
          }
    set((state) => ({
      uiBlocksByKey: { ...state.uiBlocksByKey, [uiBlockKey(event.messageId, event.blockIndex)]: result },
    }))
  },
  // chunk 高频路径只写 messagesById 单 entry，不触碰 timelineRefs；未知 id 才追加 ref（懒 upsert，
  applyChatChunk: (event) => {
    set((state) => {
      const prev = state.messagesById[event.messageId]
      const entry: ChatMessage = prev
        ? {
            ...prev,
            content: prev.content + event.delta,
            streaming: !event.done,
            stopReason: event.done ? event.stopReason : prev.stopReason,
          }
        : {
            id: event.messageId,
            role: 'assistant',
            content: event.delta,
            streaming: !event.done,
            stopReason: event.done ? event.stopReason : undefined,
          }
      // 回合错误已直接落在助手消息行上，同步清掉同回合的 router-error 顶部横幅避免重复；
      // 收到正常回复块时清掉模型未配置横幅
      const clearTurnErrorNotice = event.done && event.stopReason === 'error' && state.notice?.kind === 'router-error'
      const clearSetupNotice = (!event.done || event.stopReason !== 'error') && state.setupNotice !== null
      const nextPending = withoutPendingReply(state.pendingReplies, event.messageId)
      return {
        timelineRefs: prev ? state.timelineRefs : [...state.timelineRefs, { kind: 'message', id: event.messageId }],
        messagesById: { ...state.messagesById, [event.messageId]: entry },
        pendingReplies: nextPending,
        awaitingReply: nextWaitingFlag(nextPending),
        ...(clearTurnErrorNotice ? { notice: null } : {}),
        ...(clearSetupNotice ? { setupNotice: null } : {}),
      }
    })
  },
  // 思考 delta 与 chunk 同为高频：只写 thinkingByKey 的单条 entry，不触碰 timelineRefs（懒 upsert）。
  // start/end 就地替换同一 key，终态行仍保留完整文本供回看。
  // 顺序不变量：思考行永远排在它所属 assistant 消息之前（提问 → 思考 → 回答）。正常流式下
  // thinking 事件先到、消息 ref 还不存在，直接追加即可；若消息行先到（事件交错），插到它前面。
  applyChatThinking: (event) =>
    set((state) => {
      const prev = state.thinkingByKey[event.key]
      const now = Date.now()
      const startedAt = prev?.startedAt ?? (event.phase === 'end' ? undefined : now)
      const durationMs =
        event.phase === 'end'
          ? (prev?.durationMs ?? (startedAt !== undefined ? Math.max(0, now - startedAt) : undefined))
          : undefined
      const line: ThinkingLine = {
        key: event.key,
        phase: event.phase === 'end' ? 'end' : 'start',
        text: (prev?.text ?? '') + (event.delta ?? ''),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      }
      const timelineRefs = prev
        ? state.timelineRefs
        : insertBeforeAnchor(state.timelineRefs, { kind: 'thinking', key: event.key })
      const nextPending = withoutPendingReply(state.pendingReplies, anchorMessageIdOf(event.key))
      return {
        timelineRefs,
        thinkingByKey: { ...state.thinkingByKey, [event.key]: line },
        pendingReplies: nextPending,
        awaitingReply: nextWaitingFlag(nextPending),
      }
    }),
  // 工具事件按主进程指派的 key 懒 upsert，start 可多次刷新摘要，end 就地替换为真实终态；
  // 顺序不变量同思考行：即使同一回合先输出了中间正文再调用新工具，工具行仍插在所属消息之前并与前置工具连续成组。
  applyChatStream: (event) =>
    set((state) => {
      const prev = state.toolLinesByKey[event.key]
      if (event.phase === 'update' && prev?.phase !== 'start') return state
      const input = event.input ?? prev?.input
      const output = event.output ?? prev?.output
      const toolName = event.toolName ?? prev?.toolName
      const displayTitle = event.displayTitle ?? prev?.displayTitle
      const detail = event.detail ?? prev?.detail
      const summary = event.summary ?? prev?.summary
      const line: ToolLine =
        event.phase !== 'end'
          ? {
              key: event.key,
              phase: 'start',
              ...(input ? { input } : {}),
              ...(output ? { output } : {}),
              ...(toolName ? { toolName } : {}),
              ...(displayTitle ? { displayTitle } : {}),
              ...(detail ? { detail } : {}),
              ...(summary ? { summary } : {}),
            }
          : {
              key: event.key,
              phase: 'end',
              ...(toolName ? { toolName } : {}),
              ...(displayTitle ? { displayTitle } : {}),
              ...(detail ? { detail } : {}),
              ...(summary ? { summary } : {}),
              status: event.status ?? 'success',
              ...(input ? { input } : {}),
              ...(output ? { output } : {}),
              ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
            }
      const nextPending =
        event.phase === 'start'
          ? withoutPendingReply(state.pendingReplies, anchorMessageIdOf(event.key))
          : state.pendingReplies
      return {
        timelineRefs: prev
          ? state.timelineRefs
          : insertBeforeAnchor(state.timelineRefs, { kind: 'tool', key: event.key }),
        toolLinesByKey: { ...state.toolLinesByKey, [event.key]: line },
        pendingReplies: nextPending,
        awaitingReply: nextWaitingFlag(nextPending),
      }
    }),
  // 活动预览 seq 门卫：seq <= 已见值丢弃（seq 单调不密集，按比较去重）
  applyChatSubagentStep: (event) =>
    set((state) => {
      const key = subagentRunKey(event.taskId, event.callId)
      const prev = state.subagentRunsByKey[key]
      if (prev && (prev.phase !== 'running' || event.seq <= prev.seq)) return state
      const phase: SubagentRun['phase'] =
        event.phase === 'end' ? (event.isError === true ? 'failed' : 'done') : 'running'
      const task = event.task ?? prev?.task
      const progress = event.progress ?? prev?.progress
      const finalOutput = event.finalOutput ?? prev?.finalOutput
      const isError = event.phase === 'end' ? event.isError === true : prev?.isError
      const run: SubagentRun = {
        seq: event.seq,
        key,
        taskId: event.taskId,
        callId: event.callId,
        agent: event.agent || prev?.agent || '',
        phase,
        ...(task !== undefined ? { task } : {}),
        ...(progress !== undefined ? { progress: { ...prev?.progress, ...event.progress } } : {}),
        ...(finalOutput !== undefined ? { finalOutput } : {}),
        ...(isError !== undefined ? { isError } : {}),
        updatedAt: Date.now(),
      }
      return {
        subagentRunsByKey: { ...state.subagentRunsByKey, [key]: run },
        recentSubagentKey: event.phase === 'end' ? key : state.recentSubagentKey,
      }
    }),
  openSubagentDetail: (key) => set((state) => (state.subagentRunsByKey[key] ? { detailSubagentKey: key } : state)),
  closeSubagentDetail: () => set({ detailSubagentKey: null }),
  dismissRecentSubagent: () => set({ recentSubagentKey: null }),
  // 活动预览 seq 门卫：seq <= 已见值丢弃（seq 单调不密集，按比较去重）

  applyChatTaskActivity: (event) =>
    set((state) => {
      if (event.sessionId && state.currentSessionId && event.sessionId !== state.currentSessionId) return state
      const seen = state.activityByTaskId[event.taskId]
      if (seen && event.seq <= seen.seq) return state
      return {
        activityByTaskId: {
          ...state.activityByTaskId,
          [event.taskId]: { seq: event.seq, kind: event.kind, label: event.label },
        },
      }
    }),
  applyChatNotice: (event) => {
    if (event.kind === 'model-not-configured') {
      set({ setupNotice: event.message })
      return
    }
    set({ notice: { kind: event.kind, message: event.message } })
  },
  applyChatTaskEvent: (event) =>
    set((state) => {
      if (event.sessionId && state.currentSessionId && event.sessionId !== state.currentSessionId) return state
      const prev = state.taskLinesById[event.taskId]
      const resumable = event.status === 'running' || event.status === 'queued' ? false : Boolean(event.resumable)
      const report = event.report ?? prev?.report
      const line: TaskLine = {
        taskId: event.taskId,
        title: event.title,
        status: event.status,
        time: nowTime(),
        resumable,
        ...(report !== undefined ? { report } : {}),
      }
      const activityByTaskId = { ...state.activityByTaskId }
      if (event.status !== 'running') delete activityByTaskId[event.taskId]
      const hasRef =
        prev !== undefined || state.timelineRefs.some((r) => r.kind === 'task' && r.taskId === event.taskId)
      return {
        timelineRefs: hasRef ? state.timelineRefs : [...state.timelineRefs, { kind: 'task', taskId: event.taskId }],
        taskLinesById: { ...state.taskLinesById, [event.taskId]: line },
        activityByTaskId,
      }
    }),
  applyChatApprovalEvent: (event) =>
    set((state) => {
      const prev = state.approvalsById[event.id]
      return {
        timelineRefs: prev ? state.timelineRefs : [...state.timelineRefs, { kind: 'approval', id: event.id }],
        approvalsById: { ...state.approvalsById, [event.id]: event },
      }
    }),
  // 压缩事件落时间线：同一对 start/end 共用 seq，end 到达时就地替换 start 行；未知 seq 追加到末尾
  applyChatCompaction: (event) =>
    set((state) => {
      const prev = state.compactionsBySeq[event.seq]
      const line: CompactionLine = {
        seq: event.seq,
        phase: event.phase,
        tokensBefore: event.tokensBefore,
        error: event.error,
      }
      return {
        timelineRefs: prev ? state.timelineRefs : [...state.timelineRefs, { kind: 'compaction', seq: event.seq }],
        compactionsBySeq: { ...state.compactionsBySeq, [event.seq]: line },
      }
    }),
  applyChatHistory: (event) =>
    set((state) => {
      // reset=true：主进程刚重建了空会话，旧会话内容全属上一段对话，全平面清空不合并；
      // 仍在等待用户拍板的后台 Worker 审批保留在时间线里，防止切会话导致后台任务永久挂起
      if (event.reset === true) {
        const pendingApprovals: Record<string, ChatApprovalRequestEvent> = {}
        const pendingApprovalRefs: TimelineRef[] = []
        for (const ref of state.timelineRefs) {
          if (ref.kind !== 'approval') continue
          const item = state.approvalsById[ref.id]
          if (item && item.status === 'pending') {
            pendingApprovals[item.id] = item
            pendingApprovalRefs.push(ref)
          }
        }
        return {
          currentSessionId: event.sessionId ?? state.currentSessionId,
          timelineRefs: [
            ...pendingApprovalRefs,
            ...(event.tasks ?? [])
              .filter((snap) => !event.sessionId || snap.sessionId === event.sessionId)
              .map((snap) => ({ kind: 'task' as const, taskId: snap.taskId })),
          ],
          messagesById: {},
          toolLinesByKey: {},
          taskLinesById: taskLinesFromSnapshots(event.tasks, event.sessionId),
          approvalsById: pendingApprovals,
          compactionsBySeq: {},
          subagentRunsByKey: {},
          recentSubagentKey: null,
          detailSubagentKey: null,
          activityByTaskId: {},
          thinkingByKey: {},
          uiBlocksByKey: {},
          uiStateByKey: {},
          awaitingReply: false,
          pendingReplies: {},
          checkpoint: null,
          historyLoaded: true,
        }
      }
      // 丢弃来自旧会话的迟到非 reset 历史（例如连续切会话时的在途回包）
      if (event.sessionId && state.currentSessionId && event.sessionId !== state.currentSessionId) {
        return state
      }
      // 历史早于一切在线内容，整体前置；历史到达前已产生的条目（按消息 id 与思考 key 去重）保留在其后。
      // 带思考块的历史消息额外生成一条终态思考行，排在消息之前（提问 → 思考 → 回答）
      const known = new Set(event.messages.map((m) => m.id))
      const history: Record<string, ChatMessage> = {}
      const restoredThinking: Record<string, ThinkingLine> = {}
      const restoredUiBlocks: Record<string, UiBlockResult> = {}
      const refs: TimelineRef[] = []
      for (const m of event.messages) {
        if (m.thinking) {
          const key = `${m.id}:history`
          restoredThinking[key] = { key, phase: 'end', text: m.thinking }
          refs.push({ kind: 'thinking', key })
        }
        if (m.uiBlocks) {
          for (const block of m.uiBlocks) restoredUiBlocks[uiBlockKey(m.id, block.blockIndex)] = block
        }
        history[m.id] = {
          id: m.id,
          role: m.role,
          content: m.content,
          streaming: false,
          summary: m.summary,
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
          ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
          ...(m.skills && m.skills.length > 0 ? { skills: m.skills } : {}),
          ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
          ...(m.textFiles && m.textFiles.length > 0 ? { textFiles: m.textFiles } : {}),
        }
        refs.push({ kind: 'message', id: m.id })
      }
      const knownThinking = new Set(Object.keys(restoredThinking))
      const mergedRefs = [
        ...refs,
        ...state.timelineRefs.filter(
          (ref) =>
            !(ref.kind === 'message' && known.has(ref.id)) && !(ref.kind === 'thinking' && knownThinking.has(ref.key))
        ),
      ]
      const nextTaskLines: Record<string, TaskLine> = { ...state.taskLinesById }
      for (const snap of event.tasks ?? []) {
        if (event.sessionId && snap.sessionId !== event.sessionId) continue
        const prevLine = nextTaskLines[snap.taskId]
        if (
          prevLine &&
          prevLine.status !== 'queued' &&
          prevLine.status !== 'running' &&
          (snap.status === 'queued' || snap.status === 'running')
        ) {
          continue
        }
        nextTaskLines[snap.taskId] = snapshotToTaskLine(snap)
      }
      const presentTaskIds = new Set(
        mergedRefs.filter((r) => r.kind === 'task').map((r) => (r.kind === 'task' ? r.taskId : ''))
      )
      for (const taskId of Object.keys(nextTaskLines)) {
        if (!presentTaskIds.has(taskId)) {
          mergedRefs.push({ kind: 'task', taskId })
          presentTaskIds.add(taskId)
        }
      }
      return {
        currentSessionId: event.sessionId ?? state.currentSessionId,
        timelineRefs: mergedRefs,
        taskLinesById: nextTaskLines,
        messagesById: { ...state.messagesById, ...history },
        thinkingByKey: { ...state.thinkingByKey, ...restoredThinking },
        uiBlocksByKey: { ...state.uiBlocksByKey, ...restoredUiBlocks },
        ...(event.draft ? { draftInjection: { seq: (state.draftInjection?.seq ?? 0) + 1, text: event.draft } } : {}),
        historyLoaded: true,
        historyRevision: state.historyRevision + 1,
      }
    }),
  // 重新生成成功后的回撤：丢弃最后一个 assistant 回合（消息 + 其思考/工具行），
  // 让 regenerateChat 新回合的 chunk 懒 upsert 到原位置之后。任务/压缩行按 taskId/seq
  // 归属不到消息，原样保留；无 assistant 消息时 no-op。回撤即进入等待态（点阵）。
  dropLastAssistantTurn: () =>
    set((state) => {
      let lastId: string | null = null
      for (let i = state.timelineRefs.length - 1; i >= 0; i--) {
        const ref = state.timelineRefs[i]
        if (ref.kind !== 'message') continue
        const message = state.messagesById[ref.id]
        if (message && message.role === 'assistant' && !message.summary) {
          lastId = ref.id
          break
        }
      }
      if (!lastId) return state
      const droppedId = lastId
      const belongsToTurn = (key: string) => key.startsWith(`${droppedId}:`)
      const messagesById = { ...state.messagesById }
      delete messagesById[droppedId]
      const thinkingByKey = { ...state.thinkingByKey }
      for (const key of Object.keys(thinkingByKey)) if (belongsToTurn(key)) delete thinkingByKey[key]
      const toolLinesByKey = { ...state.toolLinesByKey }
      for (const key of Object.keys(toolLinesByKey)) if (belongsToTurn(key)) delete toolLinesByKey[key]
      const uiBlocksByKey = { ...state.uiBlocksByKey }
      for (const key of Object.keys(uiBlocksByKey)) if (belongsToTurn(key)) delete uiBlocksByKey[key]
      const uiStateByKey = { ...state.uiStateByKey }
      for (const key of Object.keys(uiStateByKey)) if (belongsToTurn(key)) delete uiStateByKey[key]
      return {
        timelineRefs: state.timelineRefs.filter(
          (ref) =>
            !(ref.kind === 'message' && ref.id === droppedId) &&
            !(ref.kind === 'thinking' && belongsToTurn(ref.key)) &&
            !(ref.kind === 'tool' && belongsToTurn(ref.key))
        ),
        messagesById,
        thinkingByKey,
        toolLinesByKey,
        uiBlocksByKey,
        uiStateByKey,
        awaitingReply: true,
      }
    }),
  // UI 删除（用户裁决的语义：pi 会话上下文保留该消息）：移除消息与其思考/工具行并返回快照供撤销恢复，
  // 任务/压缩行归属不到消息，原样保留；无此消息时返回 null
  deleteMessage: (id) => {
    const state = get()
    const message = state.messagesById[id]
    if (!message) return null
    const belongsTo = (key: string) => key.startsWith(`${id}:`)
    const removedRefs: Array<{ index: number; ref: TimelineRef }> = []
    const nextRefs: TimelineRef[] = []
    state.timelineRefs.forEach((ref, index) => {
      const match =
        (ref.kind === 'message' && ref.id === id) ||
        (ref.kind === 'thinking' && belongsTo(ref.key)) ||
        (ref.kind === 'tool' && belongsTo(ref.key))
      if (match) removedRefs.push({ index, ref })
      else nextRefs.push(ref)
    })

    const messagesById = { ...state.messagesById }
    delete messagesById[id]
    const thinkingByKey = { ...state.thinkingByKey }
    const removedThinking: Record<string, ThinkingLine> = {}
    for (const key of Object.keys(thinkingByKey)) {
      if (belongsTo(key)) {
        removedThinking[key] = thinkingByKey[key]!
        delete thinkingByKey[key]
      }
    }
    const toolLinesByKey = { ...state.toolLinesByKey }
    const removedTools: Record<string, ToolLine> = {}
    for (const key of Object.keys(toolLinesByKey)) {
      if (belongsTo(key)) {
        removedTools[key] = toolLinesByKey[key]!
        delete toolLinesByKey[key]
      }
    }
    const uiBlocksByKey = { ...state.uiBlocksByKey }
    const removedUiBlocks: Record<string, UiBlockResult> = {}
    for (const key of Object.keys(uiBlocksByKey)) {
      if (belongsTo(key)) {
        removedUiBlocks[key] = uiBlocksByKey[key]!
        delete uiBlocksByKey[key]
      }
    }
    const uiStateByKey = { ...state.uiStateByKey }
    const removedUiState: Record<string, Record<string, UiJsonValue>> = {}
    for (const key of Object.keys(uiStateByKey)) {
      if (belongsTo(key)) {
        removedUiState[key] = uiStateByKey[key]!
        delete uiStateByKey[key]
      }
    }

    set({
      timelineRefs: nextRefs,
      messagesById,
      thinkingByKey,
      toolLinesByKey,
      uiBlocksByKey,
      uiStateByKey,
    })

    return {
      id,
      message,
      removedRefs,
      thinkingByKey: removedThinking,
      toolLinesByKey: removedTools,
      uiBlocksByKey: removedUiBlocks,
      uiStateByKey: removedUiState,
    }
  },
  restoreDeletedMessage: (snapshot) => {
    const state = get()
    if (state.messagesById[snapshot.id]) return false
    const nextRefs = [...state.timelineRefs]
    for (const { index, ref } of snapshot.removedRefs) {
      const targetIndex = Math.min(Math.max(0, index), nextRefs.length)
      nextRefs.splice(targetIndex, 0, ref)
    }
    set({
      timelineRefs: nextRefs,
      messagesById: { ...state.messagesById, [snapshot.id]: snapshot.message },
      thinkingByKey: { ...state.thinkingByKey, ...snapshot.thinkingByKey },
      toolLinesByKey: { ...state.toolLinesByKey, ...snapshot.toolLinesByKey },
      uiBlocksByKey: { ...state.uiBlocksByKey, ...snapshot.uiBlocksByKey },
      uiStateByKey: { ...state.uiStateByKey, ...snapshot.uiStateByKey },
    })
    return true
  },
}))
