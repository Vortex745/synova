import { loadSubagentDetail } from '../tasks/subagent-detail.ts'
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import * as electron from 'electron'
import type { BrowserWindow, FileFilter, OpenDialogOptions } from 'electron'
import type { ImageContent } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import {
  CHAT_APPROVAL_EVENT_CHANNEL,
  CHAT_CHECKPOINT_CHANNEL,
  CHAT_CHUNK_CHANNEL,
  CHAT_COMPACTION_CHANNEL,
  CHAT_COMPRESS_CHANNEL,
  CHAT_CONTEXT_CHANNEL,
  CHAT_DELETE_SESSION_CHANNEL,
  CHAT_HISTORY_CHANNEL,
  CHAT_LIST_SESSIONS_CHANNEL,
  CHAT_NEW_SESSION_CHANNEL,
  CHAT_NOTICE_CHANNEL,
  CHAT_PICK_ATTACHMENT_CHANNEL,
  CHAT_READ_TEXT_FILE_CHANNEL,
  CHAT_REGENERATE_CHANNEL,
  CHAT_RESOLVE_APPROVAL_CHANNEL,
  CHAT_RESUME_CHECKPOINT_CHANNEL,
  CHAT_RESUME_TASK_CHANNEL,
  CHAT_ROLLBACK_CHECKPOINT_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_SET_SANDBOX_MODE_CHANNEL,
  CHAT_SET_SEND_SHORTCUT_CHANNEL,
  CHAT_SET_SYSTEM_PROMPT_CHANNEL,
  CHAT_SET_THINKING_LEVEL_CHANNEL,
  CHAT_SET_UI_ENABLED_CHANNEL,
  CHAT_STAGE_IMAGE_CHANNEL,
  CHAT_STOP_CHANNEL,
  CHAT_STATUS_CHANNEL,
  CHAT_STREAM_CHANNEL,
  CHAT_SUBAGENT_DETAIL_CHANNEL,
  CHAT_SUBAGENT_STEP_CHANNEL,
  CHAT_SWITCH_SESSION_CHANNEL,
  CHAT_TASK_ACTIVITY_CHANNEL,
  CHAT_TASK_EVENT_CHANNEL,
  CHAT_THINKING_CHANNEL,
  CHAT_UI_CHANNEL,
  CHAT_UNDO_DELETE_SESSION_CHANNEL,
  CHAT_UNSTAGE_IMAGE_CHANNEL,
  DEFAULT_CHAT_INPUT_CAPABILITIES,
  type AgentMode,
  type ChatApprovalRequestEvent,
  type ChatCheckpointEvent,
  type ChatChunkEvent,
  type ChatCompactionEvent,
  type ChatContextStatus,
  type ChatDeleteSessionResponse,
  type ChatHistoryMessage,
  type ChatImageMimeType,
  type ChatInputCapabilities,
  type ChatListSessionsResponse,
  type ChatNoticeEvent,
  type ChatPickAttachmentResponse,
  type ChatResolveApprovalResponse,
  type ChatResumeTaskResponse,
  type ChatRollbackCheckpointResponse,
  type ChatSendResponse,
  type ChatSetSandboxModeResponse,
  type ChatSetSendShortcutResponse,
  type ChatSetSystemPromptResponse,
  type ChatSetThinkingTierResponse,
  type ChatSetUiEnabledResponse,
  type ChatStatusResponse,
  type ChatStreamEvent,
  type ChatTaskActivityEvent,
  type ChatTaskEvent,
  type ChatTextFileAttachment,
  type ChatThinkingEvent,
  type ChatUndoDeleteSessionResponse,
  type PickedAttachmentItem,
  type StagedImagePreview,
  SDK_LEVEL_BY_TIER,
  THINKING_TIERS,
  tierForSdkLevel,
} from '../../shared/protocol.ts'
import {
  CHAT_CURRENT_SESSION_KEY,
  CHAT_SEND_SHORTCUT_KEY,
  CHAT_SYSTEM_PROMPT_KEY,
  getSandboxModeSetting,
  getSendShortcutSetting,
  getSetting,
  getSystemPromptSetting,
  getThinkingTierSetting,
  getUiBlocksEnabledSetting,
  openDb,
  ROUTER_MODEL_KEY,
  SANDBOX_MODE_KEY,
  setSetting,
  THINKING_TIER_KEY,
  UI_BLOCKS_ENABLED_KEY,
  WORKER_MODEL_KEY,
} from '../db.ts'
import { searchKnowledgeDigest } from '../rag/retrieval.ts'
import { validateLocalPdfPath } from '../rag/upload-ipc.ts'
import { createLogger } from '../logger.ts'
import { ensureImTables, listImBindings } from '../im/store.ts'
import {
  ensureAutomationsTables,
  listHiddenAutomationSessionIds,
  promoteAutomationSessionsBySessionId,
} from '../automations/store.ts'
import { createApprovalBroker, type ApprovalBroker } from '../sandbox/approval-broker.ts'
import { getRagRuntimeFromSettings } from '../models/service.ts'

const { app, ipcMain } = electron
const chatLog = createLogger('chat')
import { listTasks, recoverInterruptedTasks } from '../tasks/store.ts'
import { createTaskDispatcher, type TaskDispatcher } from '../tasks/dispatcher.ts'
import {
  classifyLocalFilePath,
  createImageStageStore,
  readAndValidateTextFile,
  type ImageThumbnailResult,
} from './attachments.ts'
import { errorMessageOf, extractUserMetaBlocks, formatAttachmentBlocks, formatTextFileBlocks } from './pi-shared.ts'
import type { Router, ThinkingStatus } from './router.ts'
import { createSessionHub, type SessionHub } from './session-hub.ts'
import { createRouterSlot } from './router-slot.ts'
import { createAcpBreaker } from './acp-extension.ts'
import { compileMessageUiBlocks, createUiBlockTracker } from './ui-compiler.ts'
import type { McpRuntimeStatus } from '../mcp/service.ts'
import {
  expandExplicitSkills,
  loadEnabledUserSkills,
  loadWorkerEffectiveSkills,
  resolveGlobalSkillsDir,
} from '../skills/service.ts'
import { pruneTranscriptFromIndex } from '../memory/fts-index.ts'
import { removeMemoryMetaOffset, removeMemoryMetaOffsetSync } from '../memory/consolidator.ts'
import {
  chatDeleteSessionRequestSchema,
  chatPickAttachmentRequestSchema,
  chatReadTextFileRequestSchema,
  chatResolveApprovalRequestSchema,
  chatSubagentDetailRequestSchema,
  chatResumeTaskRequestSchema,
  chatSendRequestSchema,
  chatSetSandboxModeRequestSchema,
  chatSetSendShortcutRequestSchema,
  chatSetSystemPromptRequestSchema,
  chatSetThinkingTierRequestSchema,
  chatSetUiEnabledRequestSchema,
  chatStageImageRequestSchema,
  chatSwitchSessionRequestSchema,
  chatUndoDeleteSessionRequestSchema,
  chatUnstageImageRequestSchema,
  parseIpcRequest,
} from '../ipc-schemas.ts'

const PICKER_TEXT_EXTENSIONS = [
  'txt',
  'md',
  'json',
  'yaml',
  'yml',
  'csv',
  'log',
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'go',
  'rs',
  'java',
  'sql',
  'html',
  'css',
  'xml',
  'sh',
]
const PICKER_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif']

function getNativeImageApi(): typeof electron.nativeImage | undefined {
  return 'nativeImage' in electron ? electron.nativeImage : undefined
}

function getDialogApi(): typeof electron.dialog | undefined {
  return 'dialog' in electron ? electron.dialog : undefined
}

function createElectronThumbnail(bytes: Buffer, mimeType: ChatImageMimeType): ImageThumbnailResult {
  const fallback = (): ImageThumbnailResult => ({
    width: 0,
    height: 0,
    thumbnailDataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
  })
  const nativeImageApi = getNativeImageApi()
  if (!nativeImageApi) return fallback()
  try {
    const img = nativeImageApi.createFromBuffer(bytes)
    if (img.isEmpty()) return fallback()
    const { width, height } = img.getSize()
    const maxEdge = Math.max(width, height)
    const resized = maxEdge > 240 ? (width >= height ? img.resize({ width: 240 }) : img.resize({ height: 240 })) : img
    return {
      width,
      height,
      thumbnailDataUrl: resized.toDataURL(),
    }
  } catch {
    return fallback()
  }
}

function assertImageSupported(router: Router): ChatInputCapabilities {
  const caps = router.getInputCapabilities()
  if (!caps.modalities.includes('image')) {
    const name = caps.modelName
    throw new Error(
      `当前模型${name ? `（${name}）` : ''}不支持图片输入，请在「设置 → 模型」中开启图片识别或更换支持视觉的模型`
    )
  }
  return caps
}

function deriveSessionTitle(session: { name?: string; firstMessage: string; messageCount: number }): string {
  const named = session.name?.trim()
  if (named) return named
  const rawFirstMessage = session.firstMessage === '(no messages)' ? '' : session.firstMessage
  const extracted = extractUserMetaBlocks(rawFirstMessage)
  const cleaned = extracted.text.trim()
  if (cleaned) return cleaned.slice(0, 32)
  if (extracted.textFiles.length > 0) return `[文件] ${extracted.textFiles[0]!.fileName}`.slice(0, 32)
  if (extracted.attachments.length > 0) return `[PDF] ${extracted.attachments[0]!.fileName}`.slice(0, 32)
  if (session.messageCount > 0) return '图片对话'
  return '（空会话）'
}

const DEFAULT_DELETE_UNDO_MS = 5000
const PENDING_DELETE_DIR_NAME = '.pending-delete'

function resolveDeleteUndoMs(): number {
  const raw = process.env.SYNOVA_DELETE_UNDO_MS
  if (raw === undefined || raw === '') return DEFAULT_DELETE_UNDO_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DELETE_UNDO_MS
}

// 路径隔离校验：只允许删除 agentDir 顶层 .jsonl 文件，防路径穿越或符号链接越界
function resolveSafeSessionFile(agentDir: string, filePath: string): { filePath: string; fileName: string } {
  const resolvedDir = resolve(agentDir)
  const resolvedFile = resolve(filePath)
  const dirNorm = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir
  const parentNorm = process.platform === 'win32' ? dirname(resolvedFile).toLowerCase() : dirname(resolvedFile)
  if (parentNorm !== dirNorm || !resolvedFile.endsWith('.jsonl')) {
    throw new Error(`非法会话路径：${filePath}`)
  }
  return { filePath: resolvedFile, fileName: basename(resolvedFile) }
}

const VALID_SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

function validateSessionId(id: string): void {
  if (
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('\0') ||
    !VALID_SESSION_ID_RE.test(id)
  ) {
    throw new Error(`非法会话 ID：${id}`)
  }
}

function cleanupEmptyDir(dir: string): void {
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir)
  } catch {
    // 目录非空或并发占用时忽略
  }
}

function sendToWindow(getWindow: () => BrowserWindow | null, channel: string, payload: unknown): void {
  const win = getWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload)
  }
}

// SDK 状态 → 产品档位状态：只暴露被三档覆盖的可用档位，UI 据此决定是否显示控件
function toTierStatus(
  status: ThinkingStatus
): Omit<ChatStatusResponse, 'context' | 'uiBlocksEnabled' | 'sendShortcut' | 'systemPrompt'> {
  return {
    thinkingTier: tierForSdkLevel(status.thinkingLevel),
    availableTiers: THINKING_TIERS.filter((tier) => status.availableLevels.includes(SDK_LEVEL_BY_TIER[tier])),
  }
}

const EMPTY_CONTEXT: ChatContextStatus = { tokens: 0, window: 0, acpEnabled: false }

// 历史恢复时给助手非摘要消息预编译 ui 块（无块则不加字段）
function attachUiBlocks(messages: ChatHistoryMessage[]): ChatHistoryMessage[] {
  return messages.map((message) => {
    if (message.role !== 'assistant' || message.summary) return message
    const uiBlocks = compileMessageUiBlocks(message.content)
    return uiBlocks.length > 0 ? { ...message, uiBlocks } : message
  })
}

export interface ChatMemoryHooks {
  onTurnSettled?: () => void
  onMemoryChanged?: () => void
  onSessionBoundary?: () => void
  onSessionDeleted?: () => void
  onUserMessage?: () => void
}

export interface ChatIpcExtras {
  enqueuePdfImport?: (filePath: string, sessionId?: string) => string
  onSessionDeletedFinalized?: (sessionId: string) => void
  getImApprovalTimeoutMs?: () => number
}

interface PendingDeleteEntry {
  id: string
  fileName: string
  originalPath: string
  stagedPath: string
  wasCurrent: boolean
  timer: ReturnType<typeof setTimeout>
}

export function registerChatIpc(
  getWindow: () => BrowserWindow | null,
  memoryHooks: ChatMemoryHooks = {},
  extras: ChatIpcExtras = {}
): {
  flushToRenderer: (win: BrowserWindow) => void
  getCurrentSessionId: () => string | undefined
  getMcpRuntimeStatus: () => McpRuntimeStatus
  notifyMcpUpdated: () => Promise<boolean>
  notifySkillsUpdated: () => Promise<boolean>
  notifyModelUpdated: () => Promise<boolean>
  flushPendingDeletes: () => void
  getConfigRevision: () => number
  hasSession: (id: string) => boolean
  createPersistentSession: (title: string) => { id: string; title: string }
  switchToSession: (id: string) => Promise<void>
  sessionHub: SessionHub
  approvalBroker: ApprovalBroker
  dispatcher: TaskDispatcher
  agentDir: string
  db: ReturnType<typeof openDb>
} {
  const imageStageStore = createImageStageStore({ createThumbnail: createElectronThumbnail })
  const pendingNotices: ChatNoticeEvent[] = []
  const pendingTaskEvents: ChatTaskEvent[] = []
  const pendingCompactions: ChatCompactionEvent[] = []
  const pendingApprovalEvents: ChatApprovalRequestEvent[] = []
  let rendererLoaded = false
  let configRevision = 0
  let routerConfigRevision = 0
  let activeRouter: Router | null = null
  const routerSlot = createRouterSlot<Router>()
  const disposeRouter = (router: Router): void => {
    if (activeRouter === router) activeRouter = null
    dispatcher.attachRouter(null)
    sessionHub.releaseDesktopRouter(router)
  }
  // 下一次 createRouter 的会话目标（chat:new-session → new；chat:switch-session → resumeId）；getRouter 取走即清
  let nextRouterTarget: { new: true } | { resumeId: string } | null = null
  // 会话切换/新建串行队列 + 最新生效版本号：连续快速点击切换时，中间过期意图自动跳过，
  // 杜绝并发切换共享同一个 getRouter() 重复推多份历史，或旧会话历史在新会话 reset 后迟到。
  let sessionOpSeq = 0
  let sessionOpChain: Promise<void> = Promise.resolve()
  // 记录最后一次真正推送给渲染层的会话 id：若前一次被取消的切换已在主进程建好了目标 Router
  // 但跳过了推历史，最新一次同目标切换复用该 Router 时仍必须补推一次，防止渲染层停留在旧会话。
  let lastPushedSessionId: string | null = null
  const enqueueSessionTransition = (run: (seq: number) => Promise<void>): Promise<void> => {
    const seq = ++sessionOpSeq
    const next = sessionOpChain.then(
      () => run(seq),
      () => run(seq)
    )
    sessionOpChain = next.catch(() => {})
    return next
  }
  // 流式 ui 块跟踪器：onChunk 喂入 delta/done，闭合围栏立即编译推 chat:ui
  const uiTracker = createUiBlockTracker()

  const db = openDb()
  // 当前存活 Router 创建时使用的 ui 开关值（与 db 设置不一致且 Router 空闲时重建生效）
  let routerUiBlocksEnabled = getUiBlocksEnabledSetting(db)
  let routerSystemPrompt = getSystemPromptSetting(db)
  // agentDir 与会话文件同目录（userData/pi-agent），不写用户 ~/.pi
  const agentDir = join(app.getPath('userData'), 'pi-agent')
  const pendingDeleteDir = join(agentDir, PENDING_DELETE_DIR_NAME)
  const pendingDeletes = new Map<string, PendingDeleteEntry>()

  // 启动清扫：若上次进程在撤销窗口期内异常退出，清理暂存目录残留的已删 .jsonl 与对应偏移
  if (existsSync(pendingDeleteDir)) {
    try {
      for (const name of readdirSync(pendingDeleteDir)) {
        if (!name.endsWith('.jsonl')) continue
        rmSync(join(pendingDeleteDir, name), { force: true })
        removeMemoryMetaOffsetSync(agentDir, name)
      }
      cleanupEmptyDir(pendingDeleteDir)
    } catch (err) {
      chatLog.warn('pending delete sweep failed:', err)
    }
  }

  const commitPendingDelete = (id: string, sync: boolean): void => {
    const entry = pendingDeletes.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    pendingDeletes.delete(id)
    try {
      rmSync(entry.stagedPath, { force: true })
    } catch (err) {
      chatLog.warn('commit delete unlink failed:', err)
    }
    cleanupEmptyDir(pendingDeleteDir)
    try {
      extras.onSessionDeletedFinalized?.(id)
    } catch (err) {
      chatLog.warn('commit delete temp pdf cleanup failed:', err)
    }
    if (sync) {
      try {
        removeMemoryMetaOffsetSync(agentDir, entry.fileName)
      } catch (err) {
        chatLog.warn('commit delete meta cleanup failed:', err)
      }
    } else {
      void removeMemoryMetaOffset(agentDir, entry.fileName).catch((err) => {
        chatLog.warn('commit delete meta cleanup failed:', err)
      })
    }
  }

  const flushPendingDeletes = (): void => {
    for (const id of [...pendingDeletes.keys()]) {
      commitPendingDelete(id, true)
    }
  }
  // 产品只有真实模型一条路；脚本化假模型仅保留给测试与离线验收（SUPER_AGENT_MODE=fake 时启用）
  const agentMode: AgentMode = process.env.SUPER_AGENT_MODE === 'fake' ? 'fake' : 'real'
  // ACP 熔断状态落 app.db settings：加载失败或 context 处理器连续失败时，下个会话直接跳过 ACP，
  // 让 pi 内置压缩接管；冷却到期后半开重试（成功加载即清除）
  const acpGuard = createAcpBreaker({
    get: (key) => getSetting(db, key),
    set: (key, value) => setSetting(db, key, value),
  })

  // 渲染层就绪后事件直发不再入缓冲（缓冲只在启动窗口期存在，有界）；就绪前入缓冲等 flush 补发
  const onNotice = (event: ChatNoticeEvent): void => {
    if (rendererLoaded) {
      sendToWindow(getWindow, CHAT_NOTICE_CHANNEL, event)
      return
    }
    pendingNotices.push(event)
  }

  // 任务落账由 dispatcher 直写 tasks 表（单一写者）；壳层只缓冲/推渲染层，就绪前入缓冲等 flush 补发
  const onTaskEvent = (event: ChatTaskEvent): void => {
    if (rendererLoaded) {
      sendToWindow(getWindow, CHAT_TASK_EVENT_CHANNEL, event)
      return
    }
    pendingTaskEvents.push(event)
  }

  // 与 notice/task-event 同款缓冲：渲染层就绪前压缩事件入缓冲，flush 时补发
  const onCompaction = (event: ChatCompactionEvent): void => {
    if (rendererLoaded) {
      sendToWindow(getWindow, CHAT_COMPACTION_CHANNEL, event)
      return
    }
    pendingCompactions.push(event)
  }

  // 工具生命周期事件直发不缓冲：只产自活跃 run（用户驱动或任务汇报注入后），启动窗口期不存在
  const onStreamEvent = (event: ChatStreamEvent): void => {
    sendToWindow(getWindow, CHAT_STREAM_CHANNEL, event)
  }

  // 思考内容同样只产自活跃 run：与 chunk 一样高频，但独立通道，delta 绝不双发
  const onThinking = (event: ChatThinkingEvent): void => {
    sendToWindow(getWindow, CHAT_THINKING_CHANNEL, event)
  }

  // 上下文用量只产自活跃 run（回合结束后），启动窗口期由 getChatStatus 兜底，不缓冲
  const onContext = (status: ChatContextStatus): void => {
    sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, status)
  }

  // 暂停存档点状态变化：启动恢复时随 flushToRenderer / getChatStatus 同步，运行期直发
  const onCheckpoint = (event: ChatCheckpointEvent): void => {
    sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, event)
  }

  // chunk 先发，再把本次 delta 触发闭合的 ui 块结果经 chat:ui 推出
  const onChunk = (event: ChatChunkEvent): void => {
    sendToWindow(getWindow, CHAT_CHUNK_CHANNEL, event)
    for (const uiEvent of uiTracker.push(event.messageId, event.delta, event.done)) {
      sendToWindow(getWindow, CHAT_UI_CHANNEL, uiEvent)
    }
  }

  // 活动预览就绪前直接丢弃不缓冲：预览是瞬时状态，补发旧预览没有意义（任务终态事件会清行）
  const onTaskActivity = (event: ChatTaskActivityEvent): void => {
    if (rendererLoaded) {
      sendToWindow(getWindow, CHAT_TASK_ACTIVITY_CHANNEL, event)
    }
  }

  // 审批事件：仅桌面来源或当前桌面会话的审批推给渲染层，IM 独立会话由 ImGateway 订阅路由，自动化一律拒绝
  const isDesktopVisibleApproval = (event: ChatApprovalRequestEvent): boolean => {
    if (event.source === 'automation') return false
    if (!event.source || event.source === 'desktop') return true
    const currentId = activeRouter?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
    return Boolean(event.sessionId && currentId && event.sessionId === currentId)
  }

  const onApprovalEvent = (event: ChatApprovalRequestEvent): void => {
    if (!isDesktopVisibleApproval(event)) return
    if (rendererLoaded) {
      sendToWindow(getWindow, CHAT_APPROVAL_EVENT_CHANNEL, event)
      return
    }
    pendingApprovalEvents.push(event)
  }

  const approvalBroker = createApprovalBroker(onApprovalEvent)

  // 任务派发器：dispatch_task 工具的落点，按来源 sessionId 定向回注避免跨会话串台
  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot: join(app.getPath('userData'), 'workspace'),
    agentDir,
    workerMode: agentMode,
    workerModel: getSetting(db, WORKER_MODEL_KEY),
    getWorkerModel: () => getSetting(db, WORKER_MODEL_KEY),
    workerStreamDelayMs: Number(process.env.SUPER_AGENT_WORKER_DELAY ?? process.env.SUPER_AGENT_FAKE_DELAY ?? 0),
    resolveSkills: (taskDir) => loadWorkerEffectiveSkills(db, taskDir, agentDir, resolveGlobalSkillsDir()),
    getSandboxMode: () => getSandboxModeSetting(db),
    requestApproval: approvalBroker.requestApproval,
    getImApprovalTimeoutMs: extras.getImApprovalTimeoutMs,
    resolveRouter: (sessionId) => sessionHub.resolveRouterForSession(sessionId),
    onTaskEvent,
    onNotice,
    getDesktopSessionId: () => activeRouter?.getSessionId(),
    onActivity: onTaskActivity,
    onSubagentStep: (event) => {
      if (rendererLoaded) sendToWindow(getWindow, CHAT_SUBAGENT_STEP_CHANNEL, event)
    },
  })

  // 多会话无头内核：统一托管桌面当前会话与 IM 独立会话（同一 .jsonl 单实例复用、并发上限 + 空闲 LRU）
  const sessionHub = createSessionHub({
    desktopCallbacks: {
      onChunk,
      onNotice,
      onStreamEvent,
      onThinking,
      onCompaction,
      onContext,
      onCheckpoint,
    },
    onTurnSettled: memoryHooks.onTurnSettled,
    getConfigRevision: () => configRevision,
    buildRouterOptions: ({ source, sessionId, newSession, cwd, uiBlocksEnabled, callbacks, getBoundSessionId }) => ({
      mode: agentMode,
      // 假模型流间隔（毫秒）：离线验收需要可观测的流式窗口（停流断言），产品路径恒 0
      fakeStreamDelayMs: Number(process.env.SUPER_AGENT_FAKE_DELAY ?? 0),
      agentDir,
      sessionCwd: app.getPath('userData'),
      cwd: cwd ?? app.getPath('userData'),
      sessionDir: agentDir,
      newSession,
      resumeSessionId: sessionId,
      realModelId: getSetting(db, ROUTER_MODEL_KEY),
      thinkingLevel: SDK_LEVEL_BY_TIER[getThinkingTierSetting(db)],
      uiBlocksEnabled,
      customSystemPrompt: getSystemPromptSetting(db),
      resolveSkills: () => loadEnabledUserSkills(db, agentDir, resolveGlobalSkillsDir()),
      onDispatchTask: (input) =>
        dispatcher.handleDispatch({
          ...input,
          sessionId: getBoundSessionId(),
          source,
        }),
      onInterruptTask: (taskId) => dispatcher.interrupt(taskId),
      onResumeTask: (taskId) => dispatcher.resume(taskId, { source }),
      onTaskStatus: (taskId) => listTasks(db, taskId),
      onSearchKnowledge: (query, docId) => {
        const runtime = getRagRuntimeFromSettings(db, agentDir)
        const activeSessionId = getBoundSessionId()
        return searchKnowledgeDigest(db, runtime.embedding.client, query, {
          ...(docId ? { docId } : {}),
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          embedModel: runtime.embedding.model,
          rerankModel: runtime.rerank.model,
          embedClient: runtime.embedding.client,
          rerankClient: runtime.rerank.client,
        })
      },
      onChunk: callbacks.onChunk,
      onStreamEvent: callbacks.onStreamEvent,
      onThinking: callbacks.onThinking,
      onNotice: callbacks.onNotice,
      onCompaction: callbacks.onCompaction,
      onContext: callbacks.onContext,
      onCheckpoint: callbacks.onCheckpoint,
      onTurnSettled: callbacks.onTurnSettled,
      onMemoryChanged: memoryHooks.onMemoryChanged,
      acp: acpGuard,
    }),
  })

  // 启动恢复：Worker 不跨进程存活，重启时仍 running/queued 的任务（幽灵）标记 interrupted，
  // 磁盘存在会话 .jsonl 的同时标 resumable=true，事件随缓冲等渲染层就绪后补发
  recoverInterruptedTasks(db, onTaskEvent, {
    canResume: (row) => dispatcher.canResumeTask({ ...row, status: 'interrupted' }),
  })

  const createRouterPromise = async (): Promise<Router> => {
    const target = nextRouterTarget
    nextRouterTarget = null
    const uiBlocksEnabled = getUiBlocksEnabledSetting(db)
    const customSystemPrompt = getSystemPromptSetting(db)
    const targetConfigRevision = configRevision
    const router = await sessionHub.acquireDesktopRouter({
      target,
      defaultResumeSessionId: getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined,
      uiBlocksEnabled,
      configRevision: targetConfigRevision,
    })
    const boundSessionId = router.getSessionId()
    // 每次创建成功都落账当前会话 id：下次启动按它精确恢复，切会话/新会话后 current 标记也以它为准
    setSetting(db, CHAT_CURRENT_SESSION_KEY, boundSessionId)
    routerUiBlocksEnabled = uiBlocksEnabled
    routerSystemPrompt = customSystemPrompt
    routerConfigRevision = targetConfigRevision
    activeRouter = router
    dispatcher.attachRouter(router)
    return router
  }
  const getRouter = (): Promise<Router> => routerSlot.ensure(createRouterPromise)

  ipcMain.handle(CHAT_STAGE_IMAGE_CHANNEL, async (_event, request: unknown): Promise<StagedImagePreview> => {
    const parsed = parseIpcRequest(chatStageImageRequestSchema, CHAT_STAGE_IMAGE_CHANNEL, request)
    const router = await getRouter()
    const caps = assertImageSupported(router)
    const effectiveSessionId = parsed.sessionId ?? router.getSessionId()
    if (imageStageStore.getSessionCount(effectiveSessionId) >= caps.maxImagesPerMessage) {
      throw new Error(`单条消息最多附带 ${caps.maxImagesPerMessage} 张图片`)
    }
    if (parsed.kind === 'path') {
      return imageStageStore.stageFromPath(parsed.filePath, effectiveSessionId)
    }
    return imageStageStore.stageFromBytes(parsed.bytes, {
      fileName: parsed.fileName,
      sessionId: effectiveSessionId,
    })
  })

  ipcMain.handle(CHAT_UNSTAGE_IMAGE_CHANNEL, (_event, request: unknown): void => {
    const parsed = parseIpcRequest(chatUnstageImageRequestSchema, CHAT_UNSTAGE_IMAGE_CHANNEL, request)
    if (parsed.id) {
      imageStageStore.remove(parsed.id)
    } else if (parsed.sessionId) {
      imageStageStore.clearSession(parsed.sessionId)
    } else {
      imageStageStore.clearAll()
    }
  })

  ipcMain.handle(CHAT_READ_TEXT_FILE_CHANNEL, (_event, request: unknown): ChatTextFileAttachment => {
    const { filePath } = parseIpcRequest(chatReadTextFileRequestSchema, CHAT_READ_TEXT_FILE_CHANNEL, request)
    const kind = classifyLocalFilePath(filePath)
    if (kind === 'pdf') {
      throw new Error('PDF 文件请通过 PDF 附件上传，不支持作为文本文件直接读取')
    }
    if (kind === 'image') {
      throw new Error('图片文件请通过图片附件上传，不支持作为文本文件读取')
    }
    if (kind !== 'text-file') {
      throw new Error(`不支持的文本文件格式：${basename(filePath)}`)
    }
    return readAndValidateTextFile(filePath)
  })

  ipcMain.handle(
    CHAT_PICK_ATTACHMENT_CHANNEL,
    async (_event, request?: unknown): Promise<ChatPickAttachmentResponse> => {
      const parsed = parseIpcRequest(chatPickAttachmentRequestSchema, CHAT_PICK_ATTACHMENT_CHANNEL, request)
      const sessionId = parsed?.sessionId
      const router = await getRouter()
      const caps = router.getInputCapabilities()
      const supportsImage = caps.modalities.includes('image')
      const effectiveSessionId = sessionId ?? router.getSessionId()

      const dialogApi = getDialogApi()
      if (!dialogApi) throw new Error('文件选择对话框不可用')

      const supportedExtensions = supportsImage
        ? ['pdf', ...PICKER_TEXT_EXTENSIONS, ...PICKER_IMAGE_EXTENSIONS]
        : ['pdf', ...PICKER_TEXT_EXTENSIONS]
      const filters: FileFilter[] = [
        { name: '支持的附件', extensions: supportedExtensions },
        { name: 'PDF 文档', extensions: ['pdf'] },
        { name: '文本与代码文件', extensions: PICKER_TEXT_EXTENSIONS },
        ...(supportsImage ? [{ name: '图片', extensions: PICKER_IMAGE_EXTENSIONS }] : []),
      ]
      const options: OpenDialogOptions = {
        title: '选择附件',
        properties: ['openFile', 'multiSelections'],
        filters,
      }
      const win = getWindow()
      const result = win ? await dialogApi.showOpenDialog(win, options) : await dialogApi.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) {
        return { items: [] }
      }

      const items: PickedAttachmentItem[] = []
      const errors: string[] = []
      for (const filePath of result.filePaths) {
        const fileName = basename(filePath)
        const kind = classifyLocalFilePath(filePath)
        try {
          if (kind === 'pdf') {
            if (!extras.enqueuePdfImport) {
              errors.push(`当前未启用 PDF 附件解析：${fileName}`)
              continue
            }
            validateLocalPdfPath(filePath)
            const jobId = extras.enqueuePdfImport(filePath, effectiveSessionId)
            items.push({ kind: 'pdf', jobId, fileName, sessionId: effectiveSessionId })
          } else if (kind === 'image') {
            if (!supportsImage) {
              errors.push(
                `当前模型${caps.modelName ? `（${caps.modelName}）` : ''}不支持图片输入，请在「设置 → 模型」中开启图片识别：${fileName}`
              )
              continue
            }
            if (imageStageStore.getSessionCount(effectiveSessionId) >= caps.maxImagesPerMessage) {
              errors.push(`单条消息最多附带 ${caps.maxImagesPerMessage} 张图片：${fileName}`)
              continue
            }
            const image = imageStageStore.stageFromPath(filePath, effectiveSessionId)
            items.push({ kind: 'image', image })
          } else if (kind === 'text-file') {
            const file = readAndValidateTextFile(filePath)
            items.push({ kind: 'text-file', file })
          } else {
            errors.push(`不支持的文件格式：${fileName}`)
          }
        } catch (err) {
          errors.push(`${fileName}：${errorMessageOf(err)}`)
        }
      }
      return { items, ...(errors.length > 0 ? { errors } : {}) }
    }
  )

  ipcMain.handle(CHAT_SEND_CHANNEL, async (_event, request: unknown): Promise<ChatSendResponse> => {
    const { text, skillIds, attachments, imageIds, textFiles } = parseIpcRequest(
      chatSendRequestSchema,
      CHAT_SEND_CHANNEL,
      request
    )
    let router = await getRouter()
    if (
      router.isIdle() &&
      (routerUiBlocksEnabled !== getUiBlocksEnabledSetting(db) ||
        routerSystemPrompt !== getSystemPromptSetting(db) ||
        routerConfigRevision !== configRevision)
    ) {
      await rebuildIdleRouter()
      router = await getRouter()
    }
    try {
      ensureAutomationsTables(db)
      promoteAutomationSessionsBySessionId(db, router.getSessionId())
    } catch {
      // 忽略异常，避免影响正常消息发送
    }
    let images: ImageContent[] | undefined
    if (imageIds && imageIds.length > 0) {
      const caps = assertImageSupported(router)
      if (imageIds.length > caps.maxImagesPerMessage) {
        throw new Error(`单条消息最多附带 ${caps.maxImagesPerMessage} 张图片`)
      }
      const taken = imageStageStore.takeImages(imageIds)
      images = taken.images
    }
    let promptText =
      skillIds && skillIds.length > 0 ? expandExplicitSkills(agentDir, skillIds, text, resolveGlobalSkillsDir()) : text
    if (textFiles && textFiles.length > 0) {
      promptText = formatTextFileBlocks(textFiles, promptText)
    }
    if (attachments && attachments.length > 0) {
      promptText = formatAttachmentBlocks(attachments, promptText)
    }
    memoryHooks.onUserMessage?.()
    return { messageId: await router.send(promptText, images) }
  })

  ipcMain.handle(CHAT_STATUS_CHANNEL, async (): Promise<ChatStatusResponse> => {
    const fallback: ChatStatusResponse = {
      thinkingTier: getThinkingTierSetting(db),
      availableTiers: [],
      context: EMPTY_CONTEXT,
      uiBlocksEnabled: getUiBlocksEnabledSetting(db),
      sendShortcut: getSendShortcutSetting(db),
      sandboxMode: getSandboxModeSetting(db),
      pendingApprovals: approvalBroker.listPending().filter(isDesktopVisibleApproval),
      systemPrompt: getSystemPromptSetting(db),
      checkpoint: null,
      inputCapabilities: DEFAULT_CHAT_INPUT_CAPABILITIES,
    }
    try {
      const router = await getRouter()
      return {
        sessionId: router.getSessionId(),
        ...toTierStatus(router.getThinkingStatus()),
        context: router.getContextStatus(),
        uiBlocksEnabled: getUiBlocksEnabledSetting(db),
        sendShortcut: getSendShortcutSetting(db),
        sandboxMode: getSandboxModeSetting(db),
        pendingApprovals: approvalBroker.listPending(),
        systemPrompt: getSystemPromptSetting(db),
        checkpoint: router.getCheckpoint(),
        inputCapabilities: router.getInputCapabilities(),
      }
    } catch {
      // Router 尚未就绪或创建失败时，档位仍需可读；可用档位为空时 UI 隐藏控件
      return fallback
    }
  })

  // 手动压缩：注入固定指令让模型调用 ACP compress；未启用 ACP 时 router 直接 reject
  ipcMain.handle(CHAT_COMPRESS_CHANNEL, async (): Promise<string> => {
    const router = await getRouter()
    return router.requestCompression()
  })

  // 档位即时生效：写全局设置后调 session.setThinkingLevel，不重建 Router（避免丢掉会话与运行中的流）。
  // SDK 会 clamp 到模型能力并写一条 thinking_level_change，返回实际生效值供 UI 校准。
  ipcMain.handle(
    CHAT_SET_THINKING_LEVEL_CHANNEL,
    async (_event, request: unknown): Promise<ChatSetThinkingTierResponse> => {
      const { tier } = parseIpcRequest(chatSetThinkingTierRequestSchema, CHAT_SET_THINKING_LEVEL_CHANNEL, request)
      setSetting(db, THINKING_TIER_KEY, tier)
      const router = await getRouter()
      router.setThinkingLevel(SDK_LEVEL_BY_TIER[tier])
      return toTierStatus(router.getThinkingStatus())
    }
  )

  // 受控 UI 块开关：写 db 设置；Router 空闲时立即重建以应用新系统提示，忙碌时等下次新会话/切换/重启生效
  ipcMain.handle(CHAT_SET_UI_ENABLED_CHANNEL, async (_event, request: unknown): Promise<ChatSetUiEnabledResponse> => {
    const { enabled } = parseIpcRequest(chatSetUiEnabledRequestSchema, CHAT_SET_UI_ENABLED_CHANNEL, request)
    setSetting(db, UI_BLOCKS_ENABLED_KEY, enabled ? '1' : '0')
    if (routerUiBlocksEnabled !== enabled) await rebuildIdleRouter()
    return { enabled }
  })

  ipcMain.handle(
    CHAT_SET_SEND_SHORTCUT_CHANNEL,
    async (_event, request: unknown): Promise<ChatSetSendShortcutResponse> => {
      const { shortcut } = parseIpcRequest(chatSetSendShortcutRequestSchema, CHAT_SET_SEND_SHORTCUT_CHANNEL, request)
      setSetting(db, CHAT_SEND_SHORTCUT_KEY, shortcut)
      return { shortcut }
    }
  )

  // Worker 权限模式切换：review=审查模式（默认，高危需审批），full-access=完全访问模式（高危直接放行并自动放行当前挂起审批）
  ipcMain.handle(
    CHAT_SET_SANDBOX_MODE_CHANNEL,
    async (_event, request: unknown): Promise<ChatSetSandboxModeResponse> => {
      const { mode } = parseIpcRequest(chatSetSandboxModeRequestSchema, CHAT_SET_SANDBOX_MODE_CHANNEL, request)
      setSetting(db, SANDBOX_MODE_KEY, mode)
      if (mode === 'full-access') {
        approvalBroker.approveAllPending()
      }
      return { mode }
    }
  )

  ipcMain.handle(
    CHAT_RESOLVE_APPROVAL_CHANNEL,
    async (_event, request: unknown): Promise<ChatResolveApprovalResponse> => {
      const { id, decision } = parseIpcRequest(chatResolveApprovalRequestSchema, CHAT_RESOLVE_APPROVAL_CHANNEL, request)
      return { resolved: approvalBroker.resolveApproval(id, decision) }
    }
  )

  ipcMain.handle(
    CHAT_SET_SYSTEM_PROMPT_CHANNEL,
    async (_event, request: unknown): Promise<ChatSetSystemPromptResponse> => {
      const { prompt } = parseIpcRequest(chatSetSystemPromptRequestSchema, CHAT_SET_SYSTEM_PROMPT_CHANNEL, request)
      setSetting(db, CHAT_SYSTEM_PROMPT_KEY, prompt)
      const appliedImmediately = routerSystemPrompt === prompt ? true : await rebuildIdleRouter()
      return { systemPrompt: prompt, appliedImmediately }
    }
  )

  // 新会话：串行化重建 Router 并强制下一次创建走 SessionManager.create（旧会话文件保留在磁盘，此后 continueRecent 只会挑到最新这个）
  ipcMain.handle(CHAT_NEW_SESSION_CHANNEL, async (): Promise<void> => {
    await enqueueSessionTransition(async (seq) => {
      if (seq !== sessionOpSeq) return
      const captured = routerSlot.current()
      const current = await captured?.catch(() => undefined)
      if (seq !== sessionOpSeq) return
      nextRouterTarget = { new: true }
      uiTracker.reset()
      const oldSessionId = current?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
      if (oldSessionId) imageStageStore.clearSession(oldSessionId)
      if (current) routerSlot.release(captured, current, disposeRouter)
      const nextRouter = await getRouter()
      memoryHooks.onSessionBoundary?.()
      if (seq !== sessionOpSeq) return
      const nextSessionId = nextRouter.getSessionId()
      lastPushedSessionId = nextSessionId
      sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, { sessionId: nextSessionId, messages: [], reset: true })
      sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, nextRouter.getContextStatus())
      sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: nextRouter.getCheckpoint() })
    })
  })

  // 会话列表：SessionManager.list 读本地 jsonl 头（快），modified 降序；current 按 db 键比对，附带 IM 来源通道标记
  ipcMain.handle(CHAT_LIST_SESSIONS_CHANNEL, async (): Promise<ChatListSessionsResponse> => {
    const sessions = await SessionManager.list(app.getPath('userData'), agentDir)
    const currentId = getSetting(db, CHAT_CURRENT_SESSION_KEY)
    const imChannelBySession = new Map<string, 'wechat' | 'qq'>()
    try {
      ensureImTables(db)
      for (const binding of listImBindings(db)) {
        imChannelBySession.set(binding.sessionId, binding.channel)
      }
    } catch {
      // 忽略异常，回落为无通道标记
    }
    let hiddenAutomationIds = new Set<string>()
    try {
      ensureAutomationsTables(db)
      hiddenAutomationIds = listHiddenAutomationSessionIds(db)
    } catch {
      // 忽略异常，回落为不隐藏
    }
    const summaries = sessions
      .filter((session) => !hiddenAutomationIds.has(session.id) || session.id === currentId)
      .map((session) => {
        const channel = imChannelBySession.get(session.id)
        return {
          id: session.id,
          title: deriveSessionTitle(session),
          messageCount: session.messageCount,
          modified: session.modified.toISOString(),
          current: session.id === currentId,
          ...(channel ? { channel } : {}),
        }
      })
    summaries.sort((a, b) => b.modified.localeCompare(a.modified))
    return { sessions: summaries }
  })

  const hasSession = (id: string): boolean => Boolean(SessionManager.findById(app.getPath('userData'), id, agentDir))

  const createPersistentSession = (title: string): { id: string; title: string } => {
    const sm = SessionManager.create(app.getPath('userData'), agentDir)
    const cleanTitle = title.replace(/[\r\n]+/g, ' ').trim() || '自动化会话'
    sm.appendSessionInfo(cleanTitle)
    const filePath = sm.getSessionFile()
    const header = sm.getHeader()
    if (!filePath || !header) {
      throw new Error('创建会话失败')
    }
    const content = `${[header, ...sm.getEntries()].map((entry) => JSON.stringify(entry)).join('\n')}\n`
    writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' })
    return { id: sm.getSessionId(), title: cleanTitle }
  }

  const switchToSession = async (id: string): Promise<void> => {
    if (!hasSession(id)) {
      throw new Error(`会话不存在：${id}`)
    }
    await enqueueSessionTransition(async (seq) => {
      if (seq !== sessionOpSeq) return
      const captured = routerSlot.current()
      const current = await captured?.catch(() => undefined)
      if (seq !== sessionOpSeq) return
      const currentId = current?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
      let switchedRouter: Router
      if (id === currentId && current) {
        // 切到当前会话且渲染层已同步时 no-op：省一次 Router 重建；
        // 若此前在途切换已建成该会话但因被后续点击取代而未推送渲染层，则复用现有 Router 补推一次
        if (lastPushedSessionId === id) return
        switchedRouter = current
      } else if (id === currentId && lastPushedSessionId === id) {
        return
      } else {
        nextRouterTarget = { resumeId: id }
        uiTracker.reset()
        if (currentId) imageStageStore.clearSession(currentId)
        if (current) routerSlot.release(captured, current, disposeRouter)
        switchedRouter = await getRouter()
        memoryHooks.onSessionBoundary?.()
        if (seq !== sessionOpSeq) return
      }
      const switchedId = switchedRouter.getSessionId()
      lastPushedSessionId = switchedId
      sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
        sessionId: switchedId,
        messages: [],
        reset: true,
      })
      sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
        sessionId: switchedId,
        messages: attachUiBlocks(switchedRouter.getHistory()),
      })
      sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, switchedRouter.getContextStatus())
      sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: switchedRouter.getCheckpoint() })
    })
  }

  // 切换会话：dispose 前先 findById 校验（不存在的 id 不重建、不动现有 Router）；
  // 串行化切换并按最新版本号跳过过期请求，reset 清屏与目标历史由同一个 switchedRouter 同步连续推出
  ipcMain.handle(CHAT_SWITCH_SESSION_CHANNEL, async (_event, request: unknown): Promise<void> => {
    const { id } = parseIpcRequest(chatSwitchSessionRequestSchema, CHAT_SWITCH_SESSION_CHANNEL, request)
    await switchToSession(id)
  })

  // 删除会话（延迟真删 + 限时撤销）：
  // 1. 若删除当前会话，先 await stopRun() 中止活跃流再 dispose，避免异步 session_shutdown 窗口内续写复活 .jsonl；
  // 2. 原子移入 .pending-delete/（立即从 SessionManager.list / findById / consolidator 不可见）并立即清 FTS5 索引；
  // 3. 当前会话落回空的新会话（不触发 onSessionBoundary 记忆整理）；超时或应用退出时彻底 unlink 与清偏移。
  ipcMain.handle(CHAT_DELETE_SESSION_CHANNEL, async (_event, request: unknown): Promise<ChatDeleteSessionResponse> => {
    const { id } = parseIpcRequest(chatDeleteSessionRequestSchema, CHAT_DELETE_SESSION_CHANNEL, request)
    validateSessionId(id)
    const undoMs = resolveDeleteUndoMs()
    if (pendingDeletes.has(id)) {
      return { deleted: false, wasCurrent: false, undoMs }
    }
    const foundPath = SessionManager.findById(app.getPath('userData'), id, agentDir)
    if (!foundPath) {
      throw new Error(`会话不存在：${id}`)
    }
    const { filePath, fileName } = resolveSafeSessionFile(agentDir, foundPath)
    const wasCurrent = id === getSetting(db, CHAT_CURRENT_SESSION_KEY)
    imageStageStore.clearSession(id)

    if (wasCurrent) {
      sessionOpSeq += 1
      memoryHooks.onSessionDeleted?.()
      uiTracker.reset()
      const captured = routerSlot.current()
      const current = await captured?.catch(() => undefined)
      if (current) {
        await current.stopRun().catch((err) => chatLog.warn('stopRun before delete failed:', err))
        routerSlot.release(captured, current, disposeRouter)
      }
    }
    await sessionHub.disposeSession(id)

    mkdirSync(pendingDeleteDir, { recursive: true })
    const stagedPath = join(pendingDeleteDir, fileName)
    renameSync(filePath, stagedPath)

    try {
      pruneTranscriptFromIndex(agentDir, fileName)
    } catch (err) {
      chatLog.warn('prune transcript index failed:', err)
    }

    if (wasCurrent) {
      nextRouterTarget = { new: true }
      const nextRouter = await getRouter()
      const nextSessionId = nextRouter.getSessionId()
      lastPushedSessionId = nextSessionId
      sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
        sessionId: nextSessionId,
        messages: [],
        reset: true,
      })
      sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, nextRouter.getContextStatus())
      sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: nextRouter.getCheckpoint() })
    }

    if (undoMs === 0) {
      rmSync(stagedPath, { force: true })
      cleanupEmptyDir(pendingDeleteDir)
      try {
        extras.onSessionDeletedFinalized?.(id)
      } catch (err) {
        chatLog.warn('delete temp pdf cleanup failed:', err)
      }
      try {
        await removeMemoryMetaOffset(agentDir, fileName)
      } catch (err) {
        chatLog.warn('meta offset cleanup failed:', err)
      }
    } else {
      const timer = setTimeout(() => commitPendingDelete(id, false), undoMs)
      timer.unref?.()
      pendingDeletes.set(id, {
        id,
        fileName,
        originalPath: filePath,
        stagedPath,
        wasCurrent,
        timer,
      })
    }

    return { deleted: true, wasCurrent, undoMs }
  })

  // 撤销删除：在撤销窗口期内将暂存 .jsonl 原子迁回 agentDir；
  // 若原为当前会话且当前仍停留在空的新会话，自动切回原会话并恢复历史。
  ipcMain.handle(
    CHAT_UNDO_DELETE_SESSION_CHANNEL,
    async (_event, request: unknown): Promise<ChatUndoDeleteSessionResponse> => {
      const { id } = parseIpcRequest(chatUndoDeleteSessionRequestSchema, CHAT_UNDO_DELETE_SESSION_CHANNEL, request)
      validateSessionId(id)
      const pending = pendingDeletes.get(id)
      if (!pending) return { restored: false, switched: false }
      clearTimeout(pending.timer)
      pendingDeletes.delete(id)
      if (!existsSync(pending.stagedPath)) {
        cleanupEmptyDir(pendingDeleteDir)
        return { restored: false, switched: false }
      }
      renameSync(pending.stagedPath, pending.originalPath)
      cleanupEmptyDir(pendingDeleteDir)

      let switched = false
      if (pending.wasCurrent) {
        const captured = routerSlot.current()
        const current = await captured?.catch(() => undefined)
        if (current && current.isIdle() && current.getHistory().length === 0) {
          sessionOpSeq += 1
          nextRouterTarget = { resumeId: id }
          uiTracker.reset()
          routerSlot.release(captured, current, disposeRouter)
          const restoredRouter = await getRouter()
          const restoredId = restoredRouter.getSessionId()
          lastPushedSessionId = restoredId
          sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
            sessionId: restoredId,
            messages: [],
            reset: true,
          })
          sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
            sessionId: restoredId,
            messages: attachUiBlocks(restoredRouter.getHistory()),
          })
          sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, restoredRouter.getContextStatus())
          sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: restoredRouter.getCheckpoint() })
          switched = true
        }
      }

      return { restored: true, switched }
    }
  )

  // 用户叫停当前回复：Router 空闲时是 no-op，活跃时被叫停的消息以 stopReason='aborted' 终结（非错误）
  ipcMain.handle(CHAT_STOP_CHANNEL, async (): Promise<void> => {
    const router = await getRouter()
    await router.stopRun()
  })

  // 重新生成当前回复：Router 忙碌或无可重发时 handler 抛错，渲染层以 invoke rejection 呈现
  ipcMain.handle(CHAT_REGENERATE_CHANNEL, async (): Promise<string> => {
    const router = await getRouter()
    return router.regenerate()
  })

  // 从暂停存档点继续生成
  ipcMain.handle(CHAT_RESUME_CHECKPOINT_CHANNEL, async (): Promise<ChatSendResponse> => {
    memoryHooks.onUserMessage?.()
    const router = await getRouter()
    return { messageId: await router.resumeCheckpoint() }
  })

  // 回退到暂停存档点对应回合之前：持久落盘并刷新时间线，返回被撤回的用户原话供前端填回草稿
  ipcMain.handle(CHAT_ROLLBACK_CHECKPOINT_CHANNEL, async (): Promise<ChatRollbackCheckpointResponse> => {
    const router = await getRouter()
    const result = router.rollbackCheckpoint()
    sessionOpSeq += 1
    uiTracker.reset()
    sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, { sessionId: router.getSessionId(), messages: [], reset: true })
    sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
      sessionId: router.getSessionId(),
      messages: attachUiBlocks(router.getHistory()),
    })
    sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, router.getContextStatus())
    sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: null })
    return result
  })

  // 前端任务行一键续跑后台 Worker 任务
  ipcMain.handle(CHAT_SUBAGENT_DETAIL_CHANNEL, (_event, request: unknown) => {
    const { taskId, callId } = parseIpcRequest(chatSubagentDetailRequestSchema, CHAT_SUBAGENT_DETAIL_CHANNEL, request)
    return loadSubagentDetail({ agentDir, taskId, callId })
  })

  ipcMain.handle(CHAT_RESUME_TASK_CHANNEL, async (_event, request: unknown): Promise<ChatResumeTaskResponse> => {
    const { taskId } = parseIpcRequest(chatResumeTaskRequestSchema, CHAT_RESUME_TASK_CHANNEL, request)
    await getRouter()
    return dispatcher.resume(taskId)
  })

  // 启动即建 Router（常驻，持久会话），未配置模型时提示事件先入缓冲，等窗口加载完成再补发
  void getRouter().catch((err) => chatLog.error('router init failed:', err))

  // 空闲热重建：Router 空闲才重建（resumeSessionId 精确续接同一会话，历史不变，渲染层无需重推）；
  // 忙碌时跳过——新记忆/新 UI 开关下次启动或切会话生效。不碰 nextRouterTarget（用户挂起的新建/切换意图保持原样）
  const rebuildIdleRouter = async (): Promise<boolean> => {
    const captured = routerSlot.current()
    const current = await captured?.catch(() => undefined)
    if (!current || !current.isIdle()) return false
    const released = routerSlot.release(captured, current, disposeRouter)
    if (!released) return false
    await getRouter().catch((err) => chatLog.error('router rebuild failed:', err))
    return true
  }
  const notifyMcpUpdated = async (): Promise<boolean> => {
    configRevision += 1
    return rebuildIdleRouter()
  }
  const notifySkillsUpdated = async (): Promise<boolean> => {
    configRevision += 1
    return rebuildIdleRouter()
  }
  const notifyModelUpdated = async (): Promise<boolean> => {
    configRevision += 1
    return rebuildIdleRouter()
  }
  const getCurrentSessionId = (): string | undefined =>
    activeRouter?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
  const getMcpRuntimeStatus = (): McpRuntimeStatus =>
    activeRouter?.getMcpRuntimeStatus() ?? sessionHub.getDesktopMcpRuntimeStatus()

  return {
    getCurrentSessionId,
    getMcpRuntimeStatus,
    notifyMcpUpdated,
    notifySkillsUpdated,
    notifyModelUpdated,
    flushPendingDeletes,
    getConfigRevision: () => configRevision,
    hasSession,
    createPersistentSession,
    switchToSession,
    sessionHub,
    approvalBroker,
    dispatcher,
    agentDir,
    db,
    flushToRenderer: (win: BrowserWindow) => {
      // 幂等守卫：did-finish-load 可能多次触发（如页面重载），二次调用不重放 notice/task-event/history
      if (rendererLoaded) return
      rendererLoaded = true
      for (const notice of pendingNotices.splice(0)) {
        if (!win.isDestroyed()) win.webContents.send(CHAT_NOTICE_CHANNEL, notice)
      }
      for (const event of pendingTaskEvents.splice(0)) {
        if (!win.isDestroyed()) win.webContents.send(CHAT_TASK_EVENT_CHANNEL, event)
      }
      for (const event of pendingCompactions.splice(0)) {
        if (!win.isDestroyed()) win.webContents.send(CHAT_COMPACTION_CHANNEL, event)
      }
      for (const event of pendingApprovalEvents.splice(0)) {
        if (!win.isDestroyed()) win.webContents.send(CHAT_APPROVAL_EVENT_CHANNEL, event)
      }
      // 历史恢复：渲染层就绪后把恢复会话的消息一次性推给渲染层，此后新消息仍走 chat:chunk；
      // 若等待期间用户已切换/新建会话，则跳过本次启动历史推送避免污染新会话
      const flushSeq = sessionOpSeq
      void getRouter()
        .then((router) => {
          if (flushSeq !== sessionOpSeq || win.isDestroyed()) return
          const sessionId = router.getSessionId()
          lastPushedSessionId = sessionId
          win.webContents.send(CHAT_HISTORY_CHANNEL, {
            sessionId,
            messages: attachUiBlocks(router.getHistory()),
          })
          win.webContents.send(CHAT_CONTEXT_CHANNEL, router.getContextStatus())
          win.webContents.send(CHAT_CHECKPOINT_CHANNEL, { checkpoint: router.getCheckpoint() })
        })
        .catch((err) => chatLog.error('history push failed:', err))
    },
  }
}
