import type { UiBlockResult } from './ui-blocks.ts'

export const CHAT_SEND_CHANNEL = 'chat:send'
export const CHAT_CHUNK_CHANNEL = 'chat:chunk'
export const CHAT_NOTICE_CHANNEL = 'chat:notice'

// 受控 UI 块：流式期间围栏闭合后立即推 ready/error 事件，渲染层按 messageId:blockIndex 查表渲染
export const CHAT_UI_CHANNEL = 'chat:ui'

export type ChatUiEvent = UiBlockResult & { messageId: string }

export const CHAT_INPUT_MODALITIES = ['text', 'image'] as const
export type ChatInputModality = (typeof CHAT_INPUT_MODALITIES)[number]

export const CHAT_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type ChatImageMimeType = (typeof CHAT_IMAGE_MIME_TYPES)[number]

export const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const CHAT_IMAGE_DEFAULT_MAX_PER_MESSAGE = 5
export const CHAT_TEXT_FILE_MAX_BYTES = 128 * 1024
export const CHAT_TEXT_FILE_MAX_PER_MESSAGE = 5
export const CHAT_LARGE_PASTE_CHAR_THRESHOLD = 2000
export const CHAT_LARGE_PASTE_LINE_THRESHOLD = 30
export const CHAT_LARGE_PASTE_MAX_CHARS = 100_000

export const CHAT_STAGE_IMAGE_CHANNEL = 'chat:stage-image'
export const CHAT_UNSTAGE_IMAGE_CHANNEL = 'chat:unstage-image'
export const CHAT_READ_TEXT_FILE_CHANNEL = 'chat:read-text-file'
export const CHAT_PICK_ATTACHMENT_CHANNEL = 'chat:pick-attachment'

export interface ChatInputCapabilities {
  modalities: ChatInputModality[]
  maxImagesPerMessage: number
  maxImageBytes: number
  maxTextFilesPerMessage: number
  maxTextFileBytes: number
  modelName?: string
}

export const DEFAULT_CHAT_INPUT_CAPABILITIES: ChatInputCapabilities = {
  modalities: ['text'],
  maxImagesPerMessage: CHAT_IMAGE_DEFAULT_MAX_PER_MESSAGE,
  maxImageBytes: CHAT_IMAGE_MAX_BYTES,
  maxTextFilesPerMessage: CHAT_TEXT_FILE_MAX_PER_MESSAGE,
  maxTextFileBytes: CHAT_TEXT_FILE_MAX_BYTES,
}

export interface StagedImagePreview {
  id: string
  fileName: string
  mimeType: ChatImageMimeType
  byteSize: number
  width: number
  height: number
  thumbnailDataUrl: string
  dataUrl?: string
}

export interface ChatImageAttachment {
  mimeType: string
  dataUrl: string
  fileName?: string
  width?: number
  height?: number
}

export interface ChatTextFileAttachment {
  id: string
  fileName: string
  byteSize: number
  lineCount: number
  content: string
}

export interface ChatTextFileSummary {
  fileName: string
  byteSize: number
  lineCount: number
  content: string
}

export type ChatStageImageRequest =
  | { kind: 'path'; filePath: string; sessionId?: string }
  | { kind: 'bytes'; bytes: Uint8Array; mimeType?: string; fileName?: string; sessionId?: string }

export interface ChatUnstageImageRequest {
  id?: string
  sessionId?: string
}

export interface ChatReadTextFileRequest {
  filePath: string
}

export interface ChatPickAttachmentRequest {
  sessionId?: string
}

export type PickedAttachmentItem =
  | { kind: 'pdf'; jobId: string; fileName: string; sessionId?: string }
  | { kind: 'image'; image: StagedImagePreview }
  | { kind: 'text-file'; file: ChatTextFileAttachment }

export interface ChatPickAttachmentResponse {
  items: PickedAttachmentItem[]
  errors?: string[]
}

export interface ChatPdfAttachment {
  docId: string
  fileName: string
  pageCount: number
  status?: 'ok' | 'needs-review' | 'unverified'
}

export interface ChatSendRequest {
  text: string
  skillIds?: string[]
  attachments?: ChatPdfAttachment[]
  imageIds?: string[]
  textFiles?: ChatTextFileAttachment[]
  /** 客户端预分配的回复关联编号：Router 用同一编号发 chunk，旧调用方省略时由 Router 生成 */
  clientMessageId?: string
  /** 目标会话编号：主进程核对当前绑定会话一致后才发送 */
  targetSessionId?: string
}

export interface ChatSendResponse {
  messageId: string
  /** 仅 SYNOVA_BENCH=1 离线基准时返回：主进程写确认回包的墙钟毫秒，用于精确测量主进程确认延迟 */
  serverAckWall?: number
}

// 终态语义：done=true 时携带；缺省视为 'stop'。'aborted' 仅用于用户叫停（chat:stop），不是模型错误
export type ChatStopReason = 'stop' | 'error' | 'aborted'

export interface ChatChunkEvent {
  messageId: string
  delta: string
  done: boolean
  stopReason?: ChatStopReason
}

// 低频结构化流事件（工具生命周期），与 chat:chunk 分离——delta 绝不双发，两通道节奏不同。
// key 由主进程指派且对同一工具调用的 start/end 稳定一致（取 `${messageId}:${toolCall id}`，
// id 在 start 的 partial item 与 end 的 toolCall 上同值），渲染层只按 key 懒 upsert 就地更新，不做 key 猜测
export const CHAT_STREAM_CHANNEL = 'chat:stream'

export interface ChatToolStreamEvent {
  kind: 'tool'
  key: string
  phase: 'start' | 'update' | 'end'
  toolName?: string
  callId?: string
  // 人可读的工具名称与简洁参数预览（不重复工具名、不暴露原始 JSON 数组）
  displayTitle?: string
  detail?: string
  // 单行摘要（保留向后兼容）
  summary?: string
  input?: string
  output?: string
  // 真实执行结果（来自 tool_execution_end）与耗时
  status?: 'success' | 'error'
  durationMs?: number
}

export type ChatStreamEvent = ChatToolStreamEvent

// Worker 内 pi-subagent 的步骤流：start/update/end 按键（taskId+callId）就地合并。
// seq 每任务单调递增（不密集），渲染层丢弃终态后的事件；主进程在渲染层就绪前直接丢弃不缓冲
// （抽屉回放走会话 JSONL，实况步骤不需要补发）
export const CHAT_SUBAGENT_STEP_CHANNEL = 'chat:subagent-step'

export interface ChatSubagentProgress {
  currentTool?: string
  currentToolArgs?: string
  recentOutput?: string[]
  toolCount?: number
  tokens?: number
  turnCount?: number
  status?: string
}

export interface ChatSubagentStepEvent {
  taskId: string
  seq: number
  callId: string
  phase: 'start' | 'update' | 'end'
  agent: string
  task?: string
  progress?: ChatSubagentProgress
  finalOutput?: string
  sessionFile?: string
  isError?: boolean
  durationMs?: number
}

export const CHAT_SUBAGENT_DETAIL_CHANNEL = 'chat:get-subagent-detail'

export interface ChatSubagentDetailRequest {
  taskId: string
  callId: string
}

export interface ChatSubagentDetailStep {
  id: string
  kind: 'tool' | 'thinking'
  label: string
  toolName?: string
  input?: string
  output?: string
  isError?: boolean
}

export interface ChatSubagentDetailResponse {
  agent: string
  task: string
  finalOutput?: string
  // 子会话不可用（文件缺失/未写完/越界）时为空数组，UI 回落实况进展
  steps: ChatSubagentDetailStep[]
}

// Worker 执行活动预览：每任务一行有界单行（≤120 字符），非转录。
// seq 每任务单调递增（不密集），渲染层丢弃 seq <= 已见值；主进程在渲染层就绪前直接丢弃不缓冲；
// 任务终态事件到达时渲染层清空对应条目
export const CHAT_TASK_ACTIVITY_CHANNEL = 'chat:task-activity'

export interface ChatTaskActivityEvent {
  taskId: string
  seq: number
  kind: 'tool' | 'text'
  label: string
  sessionId?: string
}

// extension-warning：MCP 配置/连接与 skills 校验的诊断（Router 启动期或扩展运行期），不中断会话
export type ChatNoticeKind = 'model-not-configured' | 'router-error' | 'extension-warning'

export interface ChatNoticeEvent {
  kind: ChatNoticeKind
  message: string
}

export const CHAT_TASK_EVENT_CHANNEL = 'chat:task-event'

// 任务事件行：queued=已落库等待执行位，running=Worker 已开始，done/failed/aborted/interrupted=终态
export type ChatTaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'aborted' | 'interrupted'

export interface ChatTaskEvent {
  taskId: string
  title: string
  status: ChatTaskStatus
  report?: string
  /** 任务中断或叫停且磁盘存在可恢复会话文件时为 true */
  resumable?: boolean
  sessionId?: string
}

export interface ChatTaskSnapshot {
  taskId: string
  title: string
  status: ChatTaskStatus
  report?: string
  sessionId?: string
  resumable?: boolean
  created: string
}

export const CHAT_CHECKPOINT_CHANNEL = 'chat:checkpoint'
export const CHAT_RESUME_CHECKPOINT_CHANNEL = 'chat:resume-checkpoint'
export const CHAT_ROLLBACK_CHECKPOINT_CHANNEL = 'chat:rollback-checkpoint'
export const CHAT_RESUME_TASK_CHANNEL = 'chat:resume-task'
export const CHAT_CANCEL_TASK_CHANNEL = 'chat:cancel-task'

export interface ChatCheckpointState {
  entryId: string
  stoppedDuring: 'stream' | 'tool' | 'crash'
  partialChars: number
  createdAt: string
}

export interface ChatCheckpointEvent {
  checkpoint: ChatCheckpointState | null
}

export interface ChatRollbackCheckpointResponse {
  restoredDraft?: string
}

export interface ChatResumeTaskRequest {
  taskId: string
}

export interface ChatResumeTaskResponse {
  ok: boolean
  message: string
}

export interface ChatCancelTaskRequest {
  taskId: string
}

export type ChatCancelTaskResponse = ChatResumeTaskResponse

export const CHAT_COMPACTION_CHANNEL = 'chat:compaction'

// 上下文压缩事件行：start=开始压缩，end=压缩终态（tokensBefore=压缩前上下文 token 估算；error=失败/中止原因）
// 同一对 start/end 共用一个 seq，渲染层按 seq 就地替换
export interface ChatCompactionEvent {
  seq: number
  phase: 'start' | 'end'
  tokensBefore?: number
  error?: string
}

export const CHAT_HISTORY_CHANNEL = 'chat:history'

// 恢复的历史消息（主进程在渲染层就绪后一次性推送）；summary=true 表示压缩/分支摘要条目，非逐字原文
export interface ChatHistoryMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  summary?: boolean
  // 助手消息终态（历史恢复时保留 aborted/error 语义，正常结束缺省视为 stop）
  stopReason?: ChatStopReason
  // 恢复的助手消息里若含 thinking 块，作为独立的思考行展示（内容不与正文混排）
  thinking?: string
  // 助手消息里的 ```ui 围栏编译结果（主进程预编译；无 ui 块时不带该字段）
  uiBlocks?: UiBlockResult[]
  // 用户消息附带的已导入 PDF（与正文同源持久化，历史恢复时还原卡片）
  attachments?: ChatPdfAttachment[]
  // 用户消息显式引用的技能名（从 <skill name="..."> 恢复，用于在气泡内按行内胶囊还原展示）
  skills?: string[]
  // 用户消息附带的多模态图片与纯文本/代码文件
  images?: ChatImageAttachment[]
  textFiles?: ChatTextFileSummary[]
}

export interface ChatHistoryEvent {
  sessionId?: string
  messages: ChatHistoryMessage[]
  // reset=true 表示主进程刚重建了空会话，渲染层应清空时间线而不是合并
  reset?: boolean
  /** 当前会话的任务快照（全部未完成项及最近 20 条终态），按 taskId 合并 */
  tasks?: ChatTaskSnapshot[]
  /** 切换确认取消追问后按序保留的内存草稿原文（单次消费） */
  draft?: string
}

export const CHAT_NEW_SESSION_CHANNEL = 'chat:new-session'
export const CHAT_STOP_CHANNEL = 'chat:stop'

// 会话列表与切换：modified 是 ISO 字符串（Date 不进协议）；current 标记打在每个 summary 上，不另发 currentId
export const CHAT_LIST_SESSIONS_CHANNEL = 'chat:list-sessions'
export const CHAT_SESSIONS_CHANGED_CHANNEL = 'chat:sessions-changed'

export interface ChatSessionsChangedEvent {
  switchToSessionId?: string
}

export interface ChatSessionSummary {
  id: string
  title: string
  messageCount: number
  modified: string
  current: boolean
  channel?: ImChannel
}

export interface ChatListSessionsResponse {
  sessions: ChatSessionSummary[]
}

// 切换会话：切到当前会话 no-op；未命中（会话文件被删等）走 invoke reject，不重建 Router
export const CHAT_SWITCH_SESSION_CHANNEL = 'chat:switch-session'

export interface ChatSwitchSessionRequest {
  id: string
}

// 删除会话（延迟真删 + 限时撤销）：主进程将 .jsonl 原子移入暂存区并立即清理 FTS5 索引，超时/退出时彻底删除
export const CHAT_DELETE_SESSION_CHANNEL = 'chat:delete-session'
export const CHAT_UNDO_DELETE_SESSION_CHANNEL = 'chat:undo-delete-session'

export interface ChatDeleteSessionRequest {
  id: string
}

export interface ChatSwitchSessionResponse {
  switched: boolean
  /** switched=false 时返回：切换将取消的桌面待处理追问条数 */
  pendingCount?: number
}

export interface ChatDeleteSessionResponse {
  deleted: boolean
  wasCurrent: boolean
  undoMs: number
  /** 删除前已中止的该会话排队/运行任务标题 */
  affectedTasks?: string[]
}

export interface ChatUndoDeleteSessionRequest {
  id: string
}

export interface ChatUndoDeleteSessionResponse {
  restored: boolean
  switched: boolean
}

// 重新生成：无请求体，resolve 值为新 assistant messageId；忙碌/无可重发时 invoke reject
export const CHAT_REGENERATE_CHANNEL = 'chat:regenerate'

// Router 模型模式（fake=脚本化假模型，real=OpenAI 兼容 provider）：协议层为唯一定义点
export type AgentMode = 'fake' | 'real'

// SDK 边界档位：与 pi-agent-core 的 ThinkingLevel 同名同值，协议层为唯一定义点。
// 产品档位见下方 THINKING_TIERS；SDK 会按模型能力 clamp 到 availableLevels 内。
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

// 产品档位：UI 与 app.db 的唯一真相源。SDK 的 max/xhigh 需要模型声明 thinkingLevelMap 才可用，
// 且预算会被 clampThinkingLevel/clampReasoning 折回 high，所以三档落在 SDK 的 low/medium/high 上，
// 由 Router 的自定义 thinkingBudgets 拉开实际预算。
export const THINKING_TIERS = ['low', 'high', 'max'] as const
export type ThinkingTier = (typeof THINKING_TIERS)[number]
export const DEFAULT_THINKING_TIER: ThinkingTier = 'high'

export const SEND_SHORTCUTS = ['enter', 'ctrl-enter'] as const
export type SendShortcut = (typeof SEND_SHORTCUTS)[number]
export const DEFAULT_SEND_SHORTCUT: SendShortcut = 'enter'
export const CHAT_SET_SEND_SHORTCUT_CHANNEL = 'chat:set-send-shortcut'

export const SANDBOX_MODES = ['review', 'full-access'] as const
export type SandboxMode = (typeof SANDBOX_MODES)[number]
export const DEFAULT_SANDBOX_MODE: SandboxMode = 'review'
export const CHAT_SET_SANDBOX_MODE_CHANNEL = 'chat:set-sandbox-mode'
export const CHAT_APPROVAL_EVENT_CHANNEL = 'chat:approval-event'
export const CHAT_RESOLVE_APPROVAL_CHANNEL = 'chat:resolve-approval'

export type ImChannel = 'wechat' | 'qq'
export type ApprovalSource = 'desktop' | ImChannel | 'automation'

export type SandboxApprovalStatus = 'pending' | 'approved' | 'rejected' | 'aborted' | 'timed_out'
export type SandboxRiskLevel = 'high' | 'critical'
export type SandboxApprovalDecision = 'allow' | 'deny'

export interface ChatApprovalRequestEvent {
  id: string
  taskId: string
  taskTitle: string
  toolName: string
  risk: SandboxRiskLevel
  summary: string
  commandOrPath: string
  reason: string
  status: SandboxApprovalStatus
  createdAt: string
  sessionId?: string
  source?: ApprovalSource
  shortCode?: string
  expiresAt?: string
}

export interface ChatSetSandboxModeRequest {
  mode: SandboxMode
}

export interface ChatSetSandboxModeResponse {
  mode: SandboxMode
}

export interface ChatResolveApprovalRequest {
  id: string
  decision: SandboxApprovalDecision
}

export interface ChatResolveApprovalResponse {
  resolved: boolean
}

export function parseSandboxMode(value: string | undefined): SandboxMode {
  return SANDBOX_MODES.find((mode) => mode === value) ?? DEFAULT_SANDBOX_MODE
}

export const SYSTEM_PROMPT_MAX_LENGTH = 8000
export const CHAT_SET_SYSTEM_PROMPT_CHANNEL = 'chat:set-system-prompt'

export function normalizeSystemPrompt(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim()
}
export const SDK_LEVEL_BY_TIER: Record<ThinkingTier, ThinkingLevel> = {
  low: 'low',
  high: 'medium',
  max: 'high',
}
// SDK 档位 → 产品档位（状态回报与会话恢复用）：off/minimal 归 low，medium 归 high，high/xhigh/max 归 max
export function tierForSdkLevel(level: ThinkingLevel): ThinkingTier {
  if (level === 'off' || level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium') return 'high'
  return 'max'
}
// settings 存产品档位名；只有三档，非法值回落默认 high
export function parseThinkingTier(value: string | undefined): ThinkingTier {
  return THINKING_TIERS.find((tier) => tier === value) ?? DEFAULT_THINKING_TIER
}

// 旧键（thinking.level）里的 SDK 档位 → 产品档位：off/minimal/low→low、medium→high、high/xhigh/max→max。
// high 同时是新档位名，旧值迁移只能走这个函数，不能混进 parseThinkingTier（否则旧 high 会被误读成新 high）。
export function tierForLegacyLevel(value: string | undefined): ThinkingTier | undefined {
  const legacy = THINKING_LEVELS.find((level) => level === value)
  return legacy ? tierForSdkLevel(legacy) : undefined
}

export const CHAT_STATUS_CHANNEL = 'chat:get-status'
export const CHAT_SET_THINKING_LEVEL_CHANNEL = 'chat:set-thinking-level'

// 会话上下文用量（模型侧，不含本地历史）：tokens ≈ 最近一次请求的 input+cache+output；
// 恢复会话尚无真实用量时用会话内容估算。window=模型上下文窗口，0 表示未知（UI 隐藏进度条）。
// acpEnabled=false 表示当前会话未加载 ACP（fake 模式、熔断打开或扩展加载失败），此时压缩按钮不可用。
export interface ChatContextStatus {
  tokens: number
  window: number
  acpEnabled: boolean
}

export const CHAT_CONTEXT_CHANNEL = 'chat:context'

// 手动压缩：主进程向 Router 注入固定指令，由模型调用 ACP 的 compress 工具；返回该回合的 messageId
export const CHAT_COMPRESS_CHANNEL = 'chat:compress'

export interface ChatStatusResponse {
  sessionId?: string
  thinkingTier: ThinkingTier
  // 当前模型实际可用、且被产品三档覆盖的档位；少于两个时 UI 隐藏控件
  availableTiers: ThinkingTier[]
  context: ChatContextStatus
  uiBlocksEnabled: boolean
  sendShortcut: SendShortcut
  sandboxMode?: SandboxMode
  pendingApprovals?: ChatApprovalRequestEvent[]
  systemPrompt: string
  checkpoint?: ChatCheckpointState | null
  inputCapabilities?: ChatInputCapabilities
}

export interface ChatSetSystemPromptRequest {
  prompt: string
}

export interface ChatSetSystemPromptResponse {
  systemPrompt: string
  appliedImmediately: boolean
}

export interface ChatSetSendShortcutRequest {
  shortcut: SendShortcut
}

export interface ChatSetSendShortcutResponse {
  shortcut: SendShortcut
}

// 受控 UI 块开关（侧边栏开关，持久化到 app.db settings；默认开启）
export const CHAT_SET_UI_ENABLED_CHANNEL = 'chat:set-ui-enabled'

export interface ChatSetUiEnabledRequest {
  enabled: boolean
}

export interface ChatSetUiEnabledResponse {
  enabled: boolean
}

export interface ChatSetThinkingTierRequest {
  tier: ThinkingTier
}

export interface ChatSetThinkingTierResponse {
  thinkingTier: ThinkingTier
  availableTiers: ThinkingTier[]
}

// 思考内容流：与 chat:chunk 同样高频，但独立通道独立合批，delta 绝不双发。
// key 由主进程指派 = `${anchorMessageId}:t${blockSeq}`（run 内单调），渲染层按 key 懒 upsert 就地追加。
export const CHAT_THINKING_CHANNEL = 'chat:thinking'

export interface ChatThinkingEvent {
  key: string
  phase: 'start' | 'delta' | 'end'
  delta?: string
}

export interface ChatApi {
  sendChatMessage: (
    text: string,
    skillIds?: string[],
    attachments?: ChatPdfAttachment[],
    options?: {
      imageIds?: string[]
      textFiles?: ChatTextFileAttachment[]
      clientMessageId?: string
      targetSessionId?: string
    }
  ) => Promise<ChatSendResponse>
  stageImagePath: (file: File, sessionId?: string) => Promise<StagedImagePreview>
  stageImageBytes: (
    bytes: Uint8Array,
    mimeType?: string,
    fileName?: string,
    sessionId?: string
  ) => Promise<StagedImagePreview>
  unstageImage: (request: ChatUnstageImageRequest) => Promise<void>
  readTextFileAttachment: (file: File) => Promise<ChatTextFileAttachment>
  pickChatAttachments: (sessionId?: string) => Promise<ChatPickAttachmentResponse>
  getChatStatus: () => Promise<ChatStatusResponse>
  setThinkingTier: (tier: ThinkingTier) => Promise<ChatSetThinkingTierResponse>
  setUiBlocksEnabled: (enabled: boolean) => Promise<ChatSetUiEnabledResponse>
  setSendShortcut: (shortcut: SendShortcut) => Promise<ChatSetSendShortcutResponse>
  setSandboxMode: (mode: SandboxMode) => Promise<ChatSetSandboxModeResponse>
  resolveApproval: (id: string, decision: SandboxApprovalDecision) => Promise<ChatResolveApprovalResponse>
  setSystemPrompt: (prompt: string) => Promise<ChatSetSystemPromptResponse>
  newChatSession: (confirmCancelPending?: boolean) => Promise<ChatSwitchSessionResponse>
  stopChat: () => Promise<void>
  listChatSessions: () => Promise<ChatListSessionsResponse>
  switchChatSession: (id: string, confirmCancelPending?: boolean) => Promise<ChatSwitchSessionResponse>
  deleteChatSession: (id: string) => Promise<ChatDeleteSessionResponse>
  undoDeleteChatSession: (id: string) => Promise<ChatUndoDeleteSessionResponse>
  /** 重新生成最后一条回复：重发最后一条 user 原文，返回新 assistant messageId */
  regenerateChat: () => Promise<string>
  /** 从当前暂停存档点继续生成 */
  resumeChatCheckpoint: () => Promise<ChatSendResponse>
  /** 回退到当前暂停存档点对应回合之前，返回被撤回的用户原话供填回草稿 */
  rollbackChatCheckpoint: () => Promise<ChatRollbackCheckpointResponse>
  /** 续跑一个已中止或重启中断的后台 Worker 任务 */
  resumeTask: (taskId: string) => Promise<ChatResumeTaskResponse>
  /** 取消排队中的任务或停止运行中的任务（仅限当前会话） */
  cancelTask: (taskId: string) => Promise<ChatCancelTaskResponse>
  /** 手动压缩：向模型注入一次固定压缩指令，返回该回合的 messageId；ACP 未启用时 reject */
  compressContext: () => Promise<string>
  onChatChunk: (listener: (event: ChatChunkEvent) => void) => () => void
  onChatThinking: (listener: (event: ChatThinkingEvent) => void) => () => void
  onChatStream: (listener: (event: ChatStreamEvent) => void) => () => void
  onChatSubagentStep: (listener: (event: ChatSubagentStepEvent) => void) => () => void
  getSubagentDetail: (taskId: string, callId: string) => Promise<ChatSubagentDetailResponse>
  onChatTaskActivity: (listener: (event: ChatTaskActivityEvent) => void) => () => void
  onChatNotice: (listener: (event: ChatNoticeEvent) => void) => () => void
  onChatTaskEvent: (listener: (event: ChatTaskEvent) => void) => () => void
  onChatCompaction: (listener: (event: ChatCompactionEvent) => void) => () => void
  onChatHistory: (listener: (event: ChatHistoryEvent) => void) => () => void
  onChatContext: (listener: (event: ChatContextStatus) => void) => () => void
  onChatUi: (listener: (event: ChatUiEvent) => void) => () => void
  onChatCheckpoint: (listener: (event: ChatCheckpointEvent) => void) => () => void
  onChatApprovalEvent: (listener: (event: ChatApprovalRequestEvent) => void) => () => void
  onChatSessionsChanged: (listener: (event?: ChatSessionsChangedEvent) => void) => () => void
}

// ---- 前台临时 PDF 上传（Electron 桌面端薄 IPC，仅限当前会话检索，不入永久知识库与长期记忆）----

export const RAG_IMPORT_PICK_CHANNEL = 'rag:import-pick'
export const RAG_IMPORT_FILE_CHANNEL = 'rag:import-file'
export const RAG_DISCARD_TEMP_CHANNEL = 'rag:discard-temp'
export const RAG_IMPORT_EVENT_CHANNEL = 'rag:import-event'

export interface RagImportPickRequest {
  sessionId?: string
}

// jobId '' 表示文件对话框被取消
export interface RagImportPickResponse {
  jobId: string
  fileName?: string
  sessionId?: string
}

export interface RagImportFileRequest {
  filePath: string
  sessionId?: string
}

export interface RagDiscardTempRequest {
  jobId?: string
  docId?: string
}

// 导入流水线事件：parsing → extracting → chunking → indexing → judging → done|failed
export interface RagImportEvent {
  jobId: string
  sessionId?: string
  fileName?: string
  docId?: string
  stage: string
  pageDone?: number
  pageCount?: number
  message?: string
  status?: string
}

export interface KnowledgeUploadApi {
  pickKnowledgePdf: (sessionId?: string) => Promise<RagImportPickResponse>
  importKnowledgePdfPath: (file: File, sessionId?: string) => Promise<RagImportPickResponse>
  discardTemporaryPdf: (request: RagDiscardTempRequest) => Promise<void>
  onKnowledgeImportEvent: (listener: (event: RagImportEvent) => void) => () => void
}

// ---- 独立网页后台（本机 127.0.0.1 免登治理与观测台；页面见 src/renderer/admin.html）----

export interface RagDocInfo {
  id: string
  title: string
  summary: string
  pageCount: number
  chunkCount: number
  status: 'ok' | 'needs-review' | 'unverified' | 'failed'
  formatIssues: string[]
  createdAt: string
}

export interface RagGetDocsResponse {
  docs: RagDocInfo[]
}

export interface RagPassageInfo {
  id: string
  docId: string
  seq: number
  heading: string
  content: string
}

export interface RagGetPassagesResponse {
  doc: RagDocInfo
  passages: RagPassageInfo[]
}

export interface RagImportRecord {
  id: string
  fileName: string
  filePath: string
  status: 'queued' | 'running' | 'done' | 'failed'
  stage: string
  message: string | null
  createdAt: string
  finishedAt: string | null
}

export interface RagGetImportsResponse {
  imports: RagImportRecord[]
}

export interface RagScoredPassage {
  docId: string
  docTitle: string
  heading: string
  content: string
  score: number
}

export interface RagSearchTestOptions {
  topK?: number
  skipRerank?: boolean
  generateAnswer?: boolean
}

export interface RagSearchTestResponse {
  passages: RagScoredPassage[]
  answer: string | null
  elapsedMs: number
  reranked: boolean
}

export interface AdminTaskRecord {
  id: string
  title: string
  status: string
  report: string | null
  created: string
  finished: string | null
}

export interface AdminTasksResponse {
  tasks: AdminTaskRecord[]
}

export interface AdminLogEntry {
  timestamp: string
  level: string
  scope: string
  message: string
  raw: string
}

export interface AdminLogsResponse {
  entries: AdminLogEntry[]
  scopes: string[]
  logFilePath: string
}

export interface AdminMemoryStats {
  memoryBytes: number
  topicCount: number
  indexBytes: number
  indexExists: boolean
  logFilePath: string
}

export interface AdminRagConfigSnapshot {
  embedModel: string
  rerankModel: string
  ocrModel: string
  llmModel: string
  windowChars: number
  windowOverlap: number
  denseCandidates: number
  topR: number
}

export interface AdminOverviewResponse {
  docsCount: number
  needsReviewCount: number
  passagesCount: number
  importsFailedCount: number
  tasksCount: number
  memory: AdminMemoryStats
  ragConfig: AdminRagConfigSnapshot
}

export interface RagApi {
  getOverview: () => Promise<AdminOverviewResponse>
  ragGetDocs: () => Promise<RagGetDocsResponse>
  ragGetPassages: (docId: string) => Promise<RagGetPassagesResponse>
  ragRemoveDoc: (docId: string) => Promise<void>
  ragGetImports: () => Promise<RagGetImportsResponse>
  ragSearchTest: (query: string, options?: RagSearchTestOptions) => Promise<RagSearchTestResponse>
  getTasks: () => Promise<AdminTasksResponse>
  getLogs: (params?: { scope?: string; level?: string; limit?: number }) => Promise<AdminLogsResponse>
  onRagImportEvent: (listener: (event: RagImportEvent) => void) => () => void
}

// ---- 窗口 chrome（无边框自控窗口按钮与状态同步）----

export const WIN_SET_OVERLAY_CHANNEL = 'win:set-overlay'
export const WIN_CONTROL_CHANNEL = 'win:control'
export const WIN_STATE_CHANNEL = 'win:state'

export type WindowOverlayTheme = 'light' | 'dark'
export type WindowControlAction = 'minimize' | 'toggle-maximize' | 'close' | 'state'

export interface WindowSetOverlayThemeRequest {
  theme: WindowOverlayTheme
}

export interface WindowControlRequest {
  action: WindowControlAction
}

export interface WindowStateEvent {
  maximized: boolean
}

export interface WindowApi {
  isWindows?: boolean
  setOverlayTheme: (theme: WindowOverlayTheme) => Promise<void>
  controlWindow: (action: WindowControlAction) => Promise<WindowStateEvent>
  onWindowState: (listener: (event: WindowStateEvent) => void) => () => void
}

// ---- 长期记忆（MEMORY.md）----

export const MEMORY_STATE_CHANNEL = 'memory:get-state'
export const MEMORY_RUN_CHANNEL = 'memory:run'
export const MEMORY_SET_PINNED_CHANNEL = 'memory:set-pinned'
export const MEMORY_READ_TOPIC_CHANNEL = 'memory:read-topic'
export const MEMORY_EVENT_CHANNEL = 'memory:event'

// 整理状态：idle=空闲（无新内容或整理完成），summarizing=整理中，error=上次整理失败（下次成功或重试前保持）
export type MemoryStatus = 'idle' | 'summarizing' | 'error'

export interface MemoryTopicSummary {
  name: string
  summary: string
}

export interface MemoryTopicContent {
  name: string
  content: string
}

export interface MemoryState {
  status: MemoryStatus
  // MEMORY.md 全文（未生成时为空串）
  content: string
  updatedAt: string | null
  topics: MemoryTopicSummary[]
  // 浮动卡片钉住态与位置（viewport 坐标），位置随钉住一起持久化
  pinned: boolean
  pos?: { x: number; y: number }
  // 卡片尺寸随钉住一起持久化
  size?: { w: number; h: number }
  error?: string
}

export interface MemorySetPinnedRequest {
  pinned: boolean
  // 同时携带位置时一并持久化（拖动结束时上报）
  x?: number
  y?: number
  w?: number
  h?: number
}

// 事件只推状态迁移：summarizing（开始整理）、idle（完成或无新增）、error（失败）
export interface MemoryEvent {
  status: MemoryStatus
  updatedAt?: string
  error?: string
}

export interface MemoryApi {
  getMemoryState: () => Promise<MemoryState>
  /** 手动重新整理：整理中调用 reject */
  runMemory: () => Promise<MemoryState>
  readMemoryTopic: (name: string) => Promise<MemoryTopicContent>
  setMemoryPinned: (pinned: boolean, x?: number, y?: number, w?: number, h?: number) => Promise<void>
  onMemoryEvent: (listener: (event: MemoryEvent) => void) => () => void
}

// ---- MCP 服务管理（单一真相源：userData/pi-agent/mcp.json）----

export const MCP_LIST_CHANNEL = 'mcp:list'
export const MCP_SAVE_CHANNEL = 'mcp:save'
export const MCP_TOGGLE_CHANNEL = 'mcp:toggle'
export const MCP_DELETE_CHANNEL = 'mcp:delete'
export const MCP_IMPORT_JSON_CHANNEL = 'mcp:import-json'

export type McpTransportType = 'stdio' | 'http'
export type McpServerStatus = 'connected' | 'disabled' | 'error' | 'pending'

export interface McpServerBase {
  name: string
  description?: string
  timeout?: number
  enabled?: boolean
}

export interface McpStdioServerInput extends McpServerBase {
  type: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface McpHttpServerInput extends McpServerBase {
  type: 'http'
  url: string
  headers?: Record<string, string>
}

export type McpServerInput = McpStdioServerInput | McpHttpServerInput

export type McpServerView = McpServerInput & {
  status: McpServerStatus
  toolCount: number
  error?: string
}

export interface McpListResponse {
  servers: McpServerView[]
  configPath: string
  fileError?: string
}

export interface McpSaveRequest {
  originalName?: string
  server: McpServerInput
}

export interface McpToggleRequest {
  name: string
  enabled: boolean
}

export interface McpDeleteRequest {
  name: string
}

export interface McpImportJsonRequest {
  jsonText: string
  overwrite?: boolean
}

export interface McpMutationResponse {
  servers: McpServerView[]
  appliedImmediately: boolean
}

export interface McpImportJsonResponse {
  imported: string[]
  conflicts?: string[]
  servers: McpServerView[]
  appliedImmediately: boolean
}

export interface McpApi {
  listMcpServers: () => Promise<McpListResponse>
  saveMcpServer: (request: McpSaveRequest) => Promise<McpMutationResponse>
  toggleMcpServer: (request: McpToggleRequest) => Promise<McpMutationResponse>
  deleteMcpServer: (request: McpDeleteRequest) => Promise<McpMutationResponse>
  importMcpJson: (request: McpImportJsonRequest) => Promise<McpImportJsonResponse>
}

// ---- Skills 管理（只读全局 ~/.agents/skills + 本地导入 userData/pi-agent/skills）----

export const SKILLS_LIST_CHANNEL = 'skills:list'
export const SKILLS_TOGGLE_CHANNEL = 'skills:toggle'
export const SKILLS_READ_DETAIL_CHANNEL = 'skills:read-detail'
export const SKILLS_PICK_IMPORT_CHANNEL = 'skills:pick-import'
export const SKILLS_IMPORT_CHANNEL = 'skills:import'
export const SKILLS_DELETE_CHANNEL = 'skills:delete'

export type SkillSource = 'global' | 'imported'

export interface SkillCardView {
  id: string
  name: string
  description: string
  source: SkillSource
  enabled: boolean
  filePath: string
  baseDir: string
}

export interface SkillDetailView {
  id: string
  name: string
  source: SkillSource
  filePath: string
  content: string
  companionFiles: string[]
}

export interface SkillsListResponse {
  skills: SkillCardView[]
  globalDir: string
  globalDirExists: boolean
  importedDir: string
  diagnostics: string[]
}

export interface SkillsToggleRequest {
  id: string
  enabled: boolean
}

export interface SkillsToggleResponse {
  skills: SkillCardView[]
  appliedImmediately: boolean
}

export interface SkillsReadDetailRequest {
  id: string
}

export interface SkillsPickImportRequest {
  mode: 'folder' | 'file'
}

export interface SkillsPickImportResponse {
  canceled: boolean
  sourcePath?: string
}

export interface SkillsImportRequest {
  sourcePath: string
  overwrite?: boolean
}

export interface SkillsImportResponse {
  status: 'imported' | 'conflict'
  name: string
  skills?: SkillCardView[]
  appliedImmediately?: boolean
}

export interface SkillsDeleteRequest {
  id: string
}

export interface SkillsDeleteResponse {
  skills: SkillCardView[]
  appliedImmediately: boolean
}

export interface SkillsApi {
  listSkills: () => Promise<SkillsListResponse>
  toggleSkill: (request: SkillsToggleRequest) => Promise<SkillsToggleResponse>
  readSkillDetail: (id: string) => Promise<SkillDetailView>
  pickSkillImport: (mode: 'folder' | 'file') => Promise<SkillsPickImportResponse>
  importSkill: (request: SkillsImportRequest) => Promise<SkillsImportResponse>
  deleteSkill: (id: string) => Promise<SkillsDeleteResponse>
  resolveSkillDropPath: (file: File) => string
}

export const MODELS_LIST_CHANNEL = 'models:list'
export const MODELS_SAVE_CHANNEL = 'models:save'
export const MODELS_DETECT_CHANNEL = 'models:detect'
export const MODELS_CHECK_CHANNEL = 'models:check'

export const MODEL_SLOT_IDS = ['chat', 'worker', 'memory', 'embedding', 'rerank', 'ocr'] as const
export type ModelSlotId = (typeof MODEL_SLOT_IDS)[number]

export const MODEL_PROTOCOLS = ['openai-compatible'] as const
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number]

export type ModelProbeKind = 'chat' | 'embedding' | 'rerank' | 'ocr'

export const MODEL_CONTEXT_WINDOW_MIN = 1024
export const MODEL_CONTEXT_WINDOW_MAX = 1_048_576

export interface ModelCheckResult {
  status: 'ok' | 'error'
  checkedAt: string
  latencyMs: number
  message?: string
}

export interface ModelSlotConfig {
  slot: ModelSlotId
  protocol: ModelProtocol
  baseUrl: string
  apiKey: string
  model: string
  supportsVision: boolean
  contextWindow: number
  followPrimary?: boolean
  lastCheck?: ModelCheckResult
}

export type ModelSlotView = ModelSlotConfig & {
  label: string
  probeKind: ModelProbeKind
  supportsVisionOption: boolean
  supportsContextWindowOption: boolean
  canFollowPrimary: boolean
  followingPrimary: boolean
}

export interface ModelSlotInput {
  slot: ModelSlotId
  protocol: ModelProtocol
  baseUrl: string
  apiKey: string
  model: string
  supportsVision: boolean
  contextWindow: number
  followPrimary?: boolean
}

export interface ModelDetectRequest {
  protocol: ModelProtocol
  baseUrl: string
  apiKey: string
}

export interface ModelDetectResponse {
  models: string[]
}

export interface ModelCheckRequest {
  slot: ModelSlotId
}

export interface ModelCheckResponse {
  slot: ModelSlotView
  slots: ModelSlotView[]
  check: ModelCheckResult
}

export interface ModelsListResponse {
  slots: ModelSlotView[]
}

export interface ModelSaveResponse {
  slot: ModelSlotView
  slots: ModelSlotView[]
  check: ModelCheckResult
  appliedImmediately: boolean
}

export interface ModelsApi {
  listModelConfigs: () => Promise<ModelsListResponse>
  saveModelConfig: (input: ModelSlotInput) => Promise<ModelSaveResponse>
  detectProviderModels: (request: ModelDetectRequest) => Promise<ModelDetectResponse>
  checkModelConfig: (request: ModelCheckRequest) => Promise<ModelCheckResponse>
}

export const IM_CHANNELS = ['wechat', 'qq'] as const
export const IM_STATUS_CHANNEL = 'im:get-status'
export const IM_SAVE_CONFIG_CHANNEL = 'im:save-config'
export const IM_START_WECHAT_LOGIN_CHANNEL = 'im:start-wechat-login'
export const IM_SUBMIT_WECHAT_VERIFY_CODE_CHANNEL = 'im:submit-wechat-verify-code'
export const IM_LOGOUT_CHANNEL = 'im:logout'
export const IM_APPROVE_PAIRING_CHANNEL = 'im:approve-pairing'
export const IM_REJECT_PAIRING_CHANNEL = 'im:reject-pairing'
export const IM_REMOVE_ALLOWLIST_CHANNEL = 'im:remove-allowlist'
export const IM_STATE_EVENT_CHANNEL = 'im:state'

export type ImConnectionState = 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'relogin_required' | 'error'

export type WechatQrLoginPhase =
  | 'idle'
  | 'requesting'
  | 'qr_ready'
  | 'scanned'
  | 'verify_code_required'
  | 'confirmed'
  | 'expired'
  | 'error'

export interface WechatLoginStateView {
  phase: WechatQrLoginPhase
  qrUrl?: string
  message?: string
  isRetry?: boolean
}

export interface ImChannelRuntimeView {
  channel: ImChannel
  enabled: boolean
  configured: boolean
  state: ImConnectionState
  accountLabel?: string
  lastActiveAt?: string
  error?: string
}

export interface ImPairingView {
  code: string
  channel: ImChannel
  senderId: string
  senderLabel: string
  expiresAt: string
  createdAt: string
}

export interface ImConfigView {
  enabled: boolean
  minimizeToTray: boolean
  requireGroupMention: boolean
  approvalTimeoutSec: number
  rateLimitPerMinute: number
  allowlist: Record<ImChannel, string[]>
  wechat: {
    enabled: boolean
    accountId?: string
    userId?: string
  }
  qq: {
    enabled: boolean
    appId: string
    hasSecret: boolean
  }
}

export interface ImStatusResponse {
  config: ImConfigView
  channels: Record<ImChannel, ImChannelRuntimeView>
  wechatLogin: WechatLoginStateView
  pendingPairings: ImPairingView[]
  activeImSessions: number
}

export interface ImSaveConfigRequest {
  enabled?: boolean
  minimizeToTray?: boolean
  requireGroupMention?: boolean
  approvalTimeoutSec?: number
  rateLimitPerMinute?: number
  wechatEnabled?: boolean
  qqEnabled?: boolean
  qqAppId?: string
  qqAppSecret?: string
}

export interface ImPairingActionRequest {
  code: string
}

export interface ImRemoveAllowlistRequest {
  channel: ImChannel
  senderId: string
}

export interface ImLogoutRequest {
  channel: ImChannel
}

export interface ImSubmitVerifyCodeRequest {
  code: string
}

export interface ImApi {
  getImStatus: () => Promise<ImStatusResponse>
  saveImConfig: (request: ImSaveConfigRequest) => Promise<ImStatusResponse>
  startWechatLogin: () => Promise<ImStatusResponse>
  submitWechatVerifyCode: (code: string) => Promise<void>
  logoutImChannel: (channel: ImChannel) => Promise<ImStatusResponse>
  approveImPairing: (code: string) => Promise<ImStatusResponse>
  rejectImPairing: (code: string) => Promise<ImStatusResponse>
  removeImAllowlistUser: (channel: ImChannel, senderId: string) => Promise<ImStatusResponse>
  onImState: (listener: (state: ImStatusResponse) => void) => () => void
}

// ---- 定时自动化规则与运行记录 ----

export const AUTOMATIONS_LIST_CHANNEL = 'automations:list'
export const AUTOMATIONS_SAVE_CHANNEL = 'automations:save'
export const AUTOMATIONS_DELETE_CHANNEL = 'automations:delete'
export const AUTOMATIONS_TOGGLE_CHANNEL = 'automations:toggle'
export const AUTOMATIONS_RUN_NOW_CHANNEL = 'automations:run-now'
export const AUTOMATIONS_MARK_RUN_READ_CHANNEL = 'automations:mark-run-read'
export const AUTOMATIONS_MARK_ALL_READ_CHANNEL = 'automations:mark-all-read'
export const AUTOMATIONS_ARCHIVE_RUN_CHANNEL = 'automations:archive-run'
export const AUTOMATIONS_OPEN_SESSION_CHANNEL = 'automations:open-session'
export const AUTOMATIONS_STATE_EVENT_CHANNEL = 'automations:state'

export const AUTOMATION_NAME_MAX_LENGTH = 80
export const AUTOMATION_PROMPT_MAX_LENGTH = 8000
export const AUTOMATION_INTERVAL_MIN_MINUTES = 5
export const AUTOMATION_INTERVAL_MAX_MINUTES = 10_080
export const AUTOMATION_MAX_PUSH_TARGETS = 20
export const AUTOMATION_MAX_SESSIONS = 20

export type AutomationSchedule =
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; weekdays: number[]; hour: number; minute: number }
  | { kind: 'monthly'; dayOfMonth: number; hour: number; minute: number }
  | { kind: 'cron'; expression: string }

export interface AutomationPushTarget {
  channel: ImChannel
  chatId: string
  chatKind?: 'c2c' | 'group'
  label: string
}

export interface AutomationImDeliveryResult {
  channel: ImChannel
  chatId: string
  label: string
  status: 'sent' | 'failed'
  error?: string
  sentAt: string
}

export type AutomationRunTrigger = 'scheduled' | 'manual'
export type AutomationRunStatus = 'running' | 'done' | 'failed'

export interface AutomationRuleView {
  id: string
  name: string
  prompt: string
  skillIds: string[]
  sessionIds: string[]
  schedule: AutomationSchedule
  pushTargets: AutomationPushTarget[]
  enabled: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  consecutiveFailures: number
  createdAt: string
  updatedAt: string
}

export interface AutomationRunView {
  id: string
  automationId: string
  automationName: string
  sessionId: string | null
  trigger: AutomationRunTrigger
  status: AutomationRunStatus
  summary: string
  error: string | null
  imDelivery: AutomationImDeliveryResult[]
  readAt: string | null
  archivedAt: string | null
  startedAt: string
  finishedAt: string | null
  promotedAt: string | null
}

export interface AutomationSaveInput {
  id?: string
  name: string
  prompt: string
  skillIds?: string[]
  sessionIds?: string[]
  newSessionTitles?: string[]
  schedule: AutomationSchedule
  pushTargets?: AutomationPushTarget[]
  enabled?: boolean
}

export interface AutomationsStateResponse {
  rules: AutomationRuleView[]
  runs: AutomationRunView[]
  unreadCount: number
  pushTargets: AutomationPushTarget[]
  activeRuleCount: number
}

export interface AutomationsOpenSessionResponse {
  sessionId: string
}

export interface AutomationsApi {
  listAutomations: () => Promise<AutomationsStateResponse>
  saveAutomation: (input: AutomationSaveInput) => Promise<AutomationsStateResponse>
  deleteAutomation: (id: string) => Promise<AutomationsStateResponse>
  toggleAutomation: (id: string, enabled: boolean) => Promise<AutomationsStateResponse>
  runAutomationNow: (id: string) => Promise<AutomationsStateResponse>
  markAutomationRunRead: (runId: string) => Promise<AutomationsStateResponse>
  markAllAutomationRunsRead: () => Promise<AutomationsStateResponse>
  archiveAutomationRun: (runId: string, archived: boolean) => Promise<AutomationsStateResponse>
  openAutomationSession: (runId: string) => Promise<AutomationsOpenSessionResponse>
  onAutomationsState: (listener: (state: AutomationsStateResponse) => void) => () => void
}
