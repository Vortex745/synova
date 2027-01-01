import { loadSubagentDetail } from '../tasks/subagent-detail.ts'
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { basename, dirname, join, resolve } from 'node:path'
import * as electron from 'electron'
import type { BrowserWindow, FileFilter, OpenDialogOptions } from 'electron'
import type { ImageContent } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { createActor, waitFor, type ActorRefFrom } from 'xstate'
import {
  CHAT_APPROVAL_EVENT_CHANNEL,
  CHAT_CANCEL_TASK_CHANNEL,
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
  CHAT_SESSIONS_CHANGED_CHANNEL,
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
  type ChatCancelTaskResponse,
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
  type ChatSwitchSessionResponse,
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
  getSkillsEnabledMap,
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
import { buildInMemoryModelProvider, getModelSlotConfig, getRagRuntimeFromSettings } from '../models/service.ts'
import type { ModelProxy } from '../secrets/model-proxy.ts'
import type { SecretVault } from '../secrets/vault.ts'

const { app, ipcMain } = electron
const chatLog = createLogger('chat')
import {
  listSessionTasks,
  listSessionTasksForHistory,
  listTasks,
  recoverInterruptedTasks,
  taskRowToSnapshot,
} from '../tasks/store.ts'
import {
  createTaskDispatcher,
  DEFAULT_IM_APPROVAL_TIMEOUT_MS,
  type TaskDispatcher,
  type TaskWorkerRunner,
} from '../tasks/dispatcher.ts'
import { createAdaptiveConcurrencyController } from '../tasks/concurrency.ts'
import { createWorkerHost, type WorkerHost } from '../tasks/worker-host.ts'
import { runWorker as runInProcessWorker } from '../tasks/worker.ts'
import {
  classifyLocalFilePath,
  createImageStageStore,
  readAndValidateTextFile,
  type ImageThumbnailResult,
} from './attachments.ts'
import { readActivePauseCheckpoint } from './checkpoint.ts'
import { errorMessageOf, extractUserMetaBlocks, formatAttachmentBlocks, formatTextFileBlocks } from './pi-shared.ts'
import type { Router, ThinkingStatus } from './router.ts'
import { createSessionHub, type SessionHub } from './session-hub.ts'
import {
  createDeleteUndoMachine,
  createDesktopLifecycleMachine,
  type DeleteUndoInput,
  type DesktopTarget,
} from './session-hub-machine.ts'
import { getSharedStateInspector } from '../state/inspector.ts'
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
  chatCancelTaskRequestSchema,
  chatDeleteSessionRequestSchema,
  chatNewSessionRequestSchema,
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

export interface ChatProactiveHooks {
  wrapUserMessage?: (text: string) => string
  refreshEnvContext?: (text: string) => string
  onConversationSent?: (channel: 'desktop', ms: number) => void
  onSessionEnded?: (sessionId: string, ms: number) => void
  onSessionPaused?: (sessionId: string) => void
}

export interface ChatIpcExtras {
  vault?: SecretVault
  modelProxy?: ModelProxy
  enqueuePdfImport?: (filePath: string, sessionId?: string) => string
  onSessionDeletedFinalized?: (sessionId: string) => void
  getImApprovalTimeoutMs?: () => number
  proactiveHooks?: ChatProactiveHooks
  /** 测试注入同进程执行器；缺省（生产）使用 utilityProcess 隔离 WorkerHost */
  taskWorkerRunner?: TaskWorkerRunner
}

type DeleteUndoActorRef = ActorRefFrom<ReturnType<typeof createDeleteUndoMachine>>

interface PendingDeleteEntry {
  actorId: string
  actor: DeleteUndoActorRef
  input: DeleteUndoInput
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
  openSessionManagerById: (sessionId: string) => SessionManager | null
  createPersistentSession: (title: string) => { id: string; title: string }
  switchToSession: (id: string) => Promise<void>
  notifySessionsChanged: (switchToSessionId?: string) => void
  pushLiveProactiveMessage: (sessionId: string, deliveryId: string, text: string) => boolean
  sessionHub: SessionHub
  approvalBroker: ApprovalBroker
  dispatcher: TaskDispatcher
  shutdownTasks: () => Promise<void>
  activeWorkerProcessCount: () => number
  agentDir: string
  db: ReturnType<typeof openDb>
} {
  const imageStageStore = createImageStageStore({ createThumbnail: createElectronThumbnail })
  const pendingNotices: ChatNoticeEvent[] = []
  const pendingTaskEvents: ChatTaskEvent[] = []
  const pendingCompactions: ChatCompactionEvent[] = []
  const pendingApprovalEvents: ChatApprovalRequestEvent[] = []
  const inspector = getSharedStateInspector()
  let rendererLoaded = false
  let configRevision = 0
  let routerConfigRevision = 0
  // 流式 ui 块跟踪器：onChunk 喂入 delta/done，闭合围栏立即编译推 chat:ui
  const uiTracker = createUiBlockTracker()

  const db = openDb()
  // 当前存活 Router 创建时使用的 ui 开关值（与 db 设置不一致且 Router 空闲时重建生效）
  let routerUiBlocksEnabled = getUiBlocksEnabledSetting(db)
  let routerSystemPrompt = getSystemPromptSetting(db)
  // agentDir 与会话文件同目录（userData/pi-agent），不写用户 ~/.pi
  const agentDir = join(app.getPath('userData'), 'pi-agent')
  const workspaceRoot = join(app.getPath('userData'), 'workspace')
  mkdirSync(workspaceRoot, { recursive: true })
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

  const finalizePendingDeleteFiles = (input: DeleteUndoInput, sync: boolean): void => {
    const entry = pendingDeletes.get(input.id)
    pendingDeletes.delete(input.id)
    if (entry) inspector.clearActor(entry.actorId)
    try {
      rmSync(input.stagedPath, { force: true })
    } catch (err) {
      chatLog.warn('commit delete unlink failed:', err)
    }
    cleanupEmptyDir(pendingDeleteDir)
    try {
      extras.onSessionDeletedFinalized?.(input.id)
    } catch (err) {
      chatLog.warn('commit delete temp pdf cleanup failed:', err)
    }
    if (sync) {
      try {
        removeMemoryMetaOffsetSync(agentDir, input.fileName)
      } catch (err) {
        chatLog.warn('commit delete meta cleanup failed:', err)
      }
    } else {
      void removeMemoryMetaOffset(agentDir, input.fileName).catch((err) => {
        chatLog.warn('commit delete meta cleanup failed:', err)
      })
    }
  }

  const flushPendingDeletes = (): void => {
    for (const entry of [...pendingDeletes.values()]) {
      entry.actor.send({ type: 'FLUSH' })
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

  const isBench = process.env.SYNOVA_BENCH === '1'
  const benchTaskEventTimes: Array<{ taskId: string; status: string; t: number }> = []
  // 任务落账由 dispatcher 直写 tasks 表（单一写者）；壳层只缓冲/推渲染层，就绪前入缓冲等 flush 补发
  const onTaskEvent = (event: ChatTaskEvent): void => {
    if (isBench) benchTaskEventTimes.push({ taskId: event.taskId, status: event.status, t: Date.now() })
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
    const currentId =
      sessionHub.getDesktopRouter()?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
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

  let dispatcher: TaskDispatcher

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
    onSessionEnded: (sessionId, ms) => extras.proactiveHooks?.onSessionEnded?.(sessionId, ms),
    onSessionPaused: (sessionId) => extras.proactiveHooks?.onSessionPaused?.(sessionId),
    hasActiveTasks: (sessionId) =>
      listSessionTasks(db, sessionId).some((task) => task.status === 'running' || task.status === 'queued'),
    hasDiskPauseCheckpoint: (sessionId) => {
      const sm = openSessionManagerById(sessionId)
      return sm ? readActivePauseCheckpoint(sm) !== null : false
    },
    getConfigRevision: () => configRevision,
    buildRouterOptions: ({ source, sessionId, newSession, cwd, uiBlocksEnabled, callbacks, getBoundSessionId }) => ({
      mode: agentMode,
      // 假模型流间隔（毫秒）：离线验收需要可观测的流式窗口（停流断言），产品路径恒 0
      fakeStreamDelayMs: Number(process.env.SUPER_AGENT_FAKE_DELAY ?? 0),
      agentDir,
      vaultDir: extras.vault?.dir,
      mcpVault: extras.vault,
      sessionCwd: app.getPath('userData'),
      cwd: cwd ?? workspaceRoot,
      sessionDir: agentDir,
      newSession,
      resumeSessionId: sessionId,
      realModelId: getSetting(db, ROUTER_MODEL_KEY),
      ...(agentMode === 'real'
        ? { realModelConfig: buildInMemoryModelProvider(getModelSlotConfig(db, 'chat', agentDir)) }
        : {}),
      thinkingLevel: SDK_LEVEL_BY_TIER[getThinkingTierSetting(db)],
      uiBlocksEnabled,
      customSystemPrompt: getSystemPromptSetting(db),
      resolveSkills: () => loadEnabledUserSkills(db, agentDir, resolveGlobalSkillsDir()),
      onDispatchTask: (input) =>
        dispatcher.handleDispatch({
          title: input.title,
          prompt: input.prompt,
          sessionId: getBoundSessionId(),
          source: input.source ?? source,
          ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
          ...(input.exclusive ? { exclusive: true } : {}),
        }),
      onInterruptTask: (taskId) => dispatcher.interrupt(taskId, getBoundSessionId()),
      onResumeTask: (taskId, toolSource) =>
        dispatcher.resume(taskId, {
          source: toolSource ?? source,
          ...(getBoundSessionId() ? { sessionId: getBoundSessionId() } : {}),
        }),
      onTaskStatus: (taskId) => {
        const sid = getBoundSessionId()
        return sid ? listSessionTasks(db, sid, taskId) : listTasks(db, taskId)
      },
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
      refreshEnvContext: extras.proactiveHooks?.refreshEnvContext,
      acp: acpGuard,
    }),
  })

  const benchInProcess = isBench && process.env.SYNOVA_BENCH_IN_PROCESS === '1'
  const useInProcessRunner = Boolean(extras.taskWorkerRunner) || benchInProcess
  const workerHost: WorkerHost | null = useInProcessRunner
    ? null
    : createWorkerHost({
        vaultDir: extras.vault?.dir,
        modelProxy: extras.modelProxy,
        getWorkerModelConfig: () => buildInMemoryModelProvider(getModelSlotConfig(db, 'worker', agentDir)),
        getSandboxMode: () => getSandboxModeSetting(db),
        requestApproval: approvalBroker.requestApproval,
        getImApprovalTimeoutMs: () => extras.getImApprovalTimeoutMs?.() ?? DEFAULT_IM_APPROVAL_TIMEOUT_MS,
        getSkillsEnabledMap: () => getSkillsEnabledMap(db),
      })
  let shutdownTasksPromise: Promise<void> | null = null
  const shutdownTasks = (): Promise<void> => {
    if (shutdownTasksPromise) return shutdownTasksPromise
    shutdownTasksPromise = (async () => {
      dispatcher.stopAccepting()
      await dispatcher.shutdown()
      if (workerHost) await workerHost.shutdown()
    })()
    return shutdownTasksPromise
  }

  dispatcher = createTaskDispatcher({
    db,
    workspaceRoot,
    agentDir,
    vaultDir: extras.vault?.dir,
    workerMode: agentMode,
    workerModel: getSetting(db, WORKER_MODEL_KEY),
    getWorkerModel: () => getSetting(db, WORKER_MODEL_KEY),
    workerStreamDelayMs: Number(process.env.SUPER_AGENT_WORKER_DELAY ?? process.env.SUPER_AGENT_FAKE_DELAY ?? 0),
    runWorker: extras.taskWorkerRunner ?? (benchInProcess ? runInProcessWorker : workerHost!.runWorker),
    ...(useInProcessRunner
      ? {
          resolveSkills: (taskDir: string) =>
            loadWorkerEffectiveSkills(db, taskDir, agentDir, resolveGlobalSkillsDir()),
        }
      : {}),
    ...(isBench && process.env.SYNOVA_BENCH_MAX_CONCURRENT
      ? { maxConcurrent: Math.max(1, Number(process.env.SYNOVA_BENCH_MAX_CONCURRENT)) }
      : { concurrencyController: createAdaptiveConcurrencyController() }),
    ...(isBench && process.env.SYNOVA_BENCH_EXTRA_QUEUE !== undefined
      ? { extraQueueCapacity: Math.max(0, Number(process.env.SYNOVA_BENCH_EXTRA_QUEUE)) }
      : {}),
    ...(isBench && process.env.SYNOVA_BENCH_WORKER_MAX_TURNS
      ? { workerMaxTurns: Math.max(1, Number(process.env.SYNOVA_BENCH_WORKER_MAX_TURNS)) }
      : {}),
    getSandboxMode: () => getSandboxModeSetting(db),
    requestApproval: approvalBroker.requestApproval,
    getImApprovalTimeoutMs: extras.getImApprovalTimeoutMs,
    abortApprovals: (taskId) => approvalBroker.abortTaskPending(taskId),
    onTaskReport: (info) => sessionHub.notifyTaskReport(info),
    onTaskEvent,
    onNotice,
    onActivity: onTaskActivity,
    onSubagentStep: (event) => {
      if (rendererLoaded) sendToWindow(getWindow, CHAT_SUBAGENT_STEP_CHANNEL, event)
    },
  })

  // 启动恢复：Worker 不跨进程存活，重启时仍 running/queued 的任务（幽灵）标记 interrupted，
  // 磁盘存在会话 .jsonl 的同时标 resumable=true，事件随缓冲等渲染层就绪后补发
  recoverInterruptedTasks(db, onTaskEvent, {
    canResume: (row) => dispatcher.canResumeTask({ ...row, status: 'interrupted' }),
  })

  const taskSnapshotsForSession = (sessionId: string) =>
    listSessionTasksForHistory(db, sessionId, 20).map((row) => taskRowToSnapshot(row, dispatcher.canResumeTask(row)))

  const pushSessionHistory = (sessionId: string, router: Router, isEmptyNew: boolean): void => {
    sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
      sessionId,
      messages: [],
      reset: true,
      tasks: taskSnapshotsForSession(sessionId),
    })
    const draft = sessionHub.consumeSessionDraft(sessionId)
    if (!isEmptyNew || draft) {
      sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
        sessionId,
        messages: isEmptyNew ? [] : attachUiBlocks(router.getHistory()),
        tasks: taskSnapshotsForSession(sessionId),
        ...(draft ? { draft } : {}),
      })
    }
    sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, router.getContextStatus())
    sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: router.getCheckpoint() })
  }

  const desktopLifecycleMachine = createDesktopLifecycleMachine({
    beforeReleaseDesktop: (sessionId, cancelPending) => {
      if (cancelPending) sessionHub.cancelDesktopPendingInputs(sessionId)
    },
    onBeforeAcquire: (target: DesktopTarget) => {
      if (target.kind === 'default') return
      uiTracker.reset()
      const oldSessionId =
        sessionHub.getDesktopRouter()?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
      if (oldSessionId) imageStageStore.clearSession(oldSessionId)
    },
    acquire: async (target: DesktopTarget) => {
      const uiBlocksEnabled = getUiBlocksEnabledSetting(db)
      const customSystemPrompt = getSystemPromptSetting(db)
      const targetConfigRevision = configRevision
      const router = await sessionHub.acquireDesktopRouter({
        target:
          target.kind === 'new' ? { new: true } : target.kind === 'resume' ? { resumeId: target.sessionId } : null,
        defaultResumeSessionId: getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined,
        uiBlocksEnabled,
        configRevision: targetConfigRevision,
      })
      const boundSessionId = router.getSessionId()
      setSetting(db, CHAT_CURRENT_SESSION_KEY, boundSessionId)
      routerUiBlocksEnabled = uiBlocksEnabled
      routerSystemPrompt = customSystemPrompt
      routerConfigRevision = targetConfigRevision
      return {
        sessionId: boundSessionId,
        didSwitch: target.kind === 'new' || target.kind === 'resume',
      }
    },
    isActiveIdle: () => {
      const router = sessionHub.getDesktopRouter()
      return Boolean(router && router.isIdle())
    },
    releaseDesktopHolder: (sessionId: string) => {
      const current = sessionHub.getDesktopRouter()
      if (current && current.getSessionId() === sessionId) {
        sessionHub.releaseDesktopRouter(current)
      }
    },
    onCommit: ({ sessionId, target, pushHistory }) => {
      const router = sessionHub.getDesktopRouter()
      if (pushHistory && router) {
        pushSessionHistory(sessionId, router, target?.kind === 'new')
      }
    },
    onPushCurrentHistory: (sessionId: string) => {
      const router = sessionHub.getDesktopRouter()
      if (router) {
        pushSessionHistory(sessionId, router, false)
      }
    },
  })

  const desktopActor = createActor(desktopLifecycleMachine, {
    id: 'desktop-lifecycle',
    inspect: inspector.inspect,
  })
  desktopActor.start()

  const waitForDesktopReady = async (): Promise<Router> => {
    const settled = await waitFor(
      desktopActor,
      (snapshot) => (snapshot.matches('ready') && snapshot.context.queuedTarget === null) || snapshot.matches('failed')
    )
    if (settled.matches('failed')) {
      throw new Error(settled.context.lastError ?? '桌面会话初始化失败')
    }
    const router = sessionHub.getDesktopRouter()
    if (!router) throw new Error('桌面会话不可用')
    return router
  }

  const getRouter = async (): Promise<Router> => {
    const snap = desktopActor.getSnapshot()
    if (snap.matches('unloaded') || snap.matches('failed')) {
      desktopActor.send({ type: 'ENSURE' })
    }
    return waitForDesktopReady()
  }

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
    const { text, skillIds, attachments, imageIds, textFiles, clientMessageId, targetSessionId } = parseIpcRequest(
      chatSendRequestSchema,
      CHAT_SEND_CHANNEL,
      request
    )
    if (targetSessionId) {
      const currentId = sessionHub.getDesktopRouter()?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY)
      if (currentId && currentId !== targetSessionId) {
        throw new Error('会话已切换，消息未发送')
      }
    }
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
    if (promptText.trim().length > 0 && extras.proactiveHooks?.wrapUserMessage) {
      promptText = extras.proactiveHooks.wrapUserMessage(promptText)
    }
    if (targetSessionId && router.getSessionId() !== targetSessionId) {
      throw new Error('会话已切换，消息未发送')
    }
    extras.proactiveHooks?.onConversationSent?.('desktop', Date.now())
    memoryHooks.onUserMessage?.()
    const messageId = await router.send(promptText, images, {
      source: 'desktop',
      ...(clientMessageId ? { messageId: clientMessageId } : {}),
    })
    return {
      messageId,
      ...(isBench ? { serverAckWall: Date.now() } : {}),
    }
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

  ipcMain.handle(CHAT_NEW_SESSION_CHANNEL, async (_event, request?: unknown): Promise<ChatSwitchSessionResponse> => {
    const parsed = parseIpcRequest(chatNewSessionRequestSchema, CHAT_NEW_SESSION_CHANNEL, request)
    const confirmCancelPending = parsed?.confirmCancelPending ?? false
    const prevId = desktopActor.getSnapshot().context.activeSessionId
    if (prevId) {
      const pendingCount = sessionHub.getPendingDesktopInputCount(prevId)
      if (pendingCount > 0 && !confirmCancelPending) {
        return { switched: false, pendingCount }
      }
    }
    desktopActor.send({ type: 'NEW_SESSION', ...(confirmCancelPending ? { cancelPending: true } : {}) })
    const nextRouter = await waitForDesktopReady()
    if (nextRouter.getSessionId() !== prevId) {
      memoryHooks.onSessionBoundary?.()
    }
    return { switched: true }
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

  const openSessionManagerById = (sessionId: string): SessionManager | null => {
    const foundPath = SessionManager.findById(app.getPath('userData'), sessionId, agentDir)
    if (!foundPath) return null
    try {
      return SessionManager.open(foundPath, agentDir, app.getPath('userData'))
    } catch (err) {
      chatLog.warn('openSessionManagerById failed:', { sessionId, err: errorMessageOf(err) })
      return null
    }
  }

  const notifySessionsChanged = (switchToSessionId?: string): void => {
    sendToWindow(getWindow, CHAT_SESSIONS_CHANGED_CHANNEL, switchToSessionId ? { switchToSessionId } : {})
  }

  const pushLiveProactiveMessage = (sessionId: string, deliveryId: string, text: string): boolean => {
    if (getCurrentSessionId() !== sessionId) return false
    const win = getWindow()
    if (!win || win.isDestroyed()) return false
    sendToWindow(getWindow, CHAT_CHUNK_CHANNEL, {
      messageId: `proactive-${deliveryId}`,
      delta: text,
      done: true,
      stopReason: 'stop',
    })
    return true
  }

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

  const switchToSession = async (id: string, options?: { cancelPending?: boolean }): Promise<void> => {
    if (!hasSession(id)) {
      throw new Error(`会话不存在：${id}`)
    }
    const prevId = desktopActor.getSnapshot().context.activeSessionId
    desktopActor.send({
      type: 'SWITCH_SESSION',
      sessionId: id,
      ...(options?.cancelPending ? { cancelPending: true } : {}),
    })
    const nextRouter = await waitForDesktopReady()
    if (nextRouter.getSessionId() !== prevId) {
      memoryHooks.onSessionBoundary?.()
    }
  }

  ipcMain.handle(CHAT_SWITCH_SESSION_CHANNEL, async (_event, request: unknown): Promise<ChatSwitchSessionResponse> => {
    const { id, confirmCancelPending } = parseIpcRequest(
      chatSwitchSessionRequestSchema,
      CHAT_SWITCH_SESSION_CHANNEL,
      request
    )
    if (!hasSession(id)) throw new Error(`会话不存在：${id}`)
    const activeId = desktopActor.getSnapshot().context.activeSessionId ?? sessionHub.getDesktopRouter()?.getSessionId()
    if (activeId && activeId !== id) {
      const pendingCount = sessionHub.getPendingDesktopInputCount(activeId)
      if (pendingCount > 0 && !confirmCancelPending) {
        return { switched: false, pendingCount }
      }
    }
    await switchToSession(id, { cancelPending: confirmCancelPending === true })
    return { switched: true }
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

    const affectedTitles = listSessionTasks(db, id)
      .filter((t) => t.status === 'queued' || t.status === 'running')
      .map((t) => t.title)
    approvalBroker.abortSessionPending(id)
    await dispatcher.interruptSessionTasks(id)

    if (wasCurrent) {
      memoryHooks.onSessionDeleted?.()
      uiTracker.reset()
      const current = sessionHub.getDesktopRouter()
      if (current) {
        await current.stopRun().catch((err) => chatLog.warn('stopRun before delete failed:', err))
      }
      desktopActor.send({ type: 'DETACH_FOR_DELETE' })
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
      desktopActor.send({ type: 'NEW_SESSION' })
      await waitForDesktopReady()
    }

    const deleteInput: DeleteUndoInput = {
      id,
      fileName,
      originalPath: filePath,
      stagedPath,
      wasCurrent,
      undoMs,
    }

    if (undoMs === 0) {
      finalizePendingDeleteFiles(deleteInput, false)
    } else {
      const actorId = `delete-undo-${id}`
      const actor = createActor(
        createDeleteUndoMachine({
          onCommit: (input, sync) => finalizePendingDeleteFiles(input, sync),
          onRestore: (input) => {
            pendingDeletes.delete(input.id)
            inspector.clearActor(actorId)
            if (existsSync(input.stagedPath)) {
              renameSync(input.stagedPath, input.originalPath)
            }
            cleanupEmptyDir(pendingDeleteDir)
          },
        }),
        { id: actorId, input: deleteInput, inspect: inspector.inspect }
      )
      pendingDeletes.set(id, { actorId, actor, input: deleteInput })
      actor.start()
    }

    return {
      deleted: true,
      wasCurrent,
      undoMs,
      ...(affectedTitles.length > 0 ? { affectedTasks: affectedTitles } : {}),
    }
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
      const stagedExists = existsSync(pending.input.stagedPath)
      if (!stagedExists) {
        pending.actor.send({ type: 'UNDO' })
        cleanupEmptyDir(pendingDeleteDir)
        return { restored: false, switched: false }
      }
      pending.actor.send({ type: 'UNDO' })

      let switched = false
      if (pending.input.wasCurrent) {
        const current = sessionHub.getDesktopRouter()
        if (current && current.isIdle() && current.getHistory().length === 0) {
          desktopActor.send({ type: 'SWITCH_SESSION', sessionId: id })
          await waitForDesktopReady()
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
    extras.proactiveHooks?.onConversationSent?.('desktop', Date.now())
    memoryHooks.onUserMessage?.()
    const router = await getRouter()
    return { messageId: await router.resumeCheckpoint() }
  })

  // 回退到暂停存档点对应回合之前：持久落盘并刷新时间线，返回被撤回的用户原话供前端填回草稿
  ipcMain.handle(CHAT_ROLLBACK_CHECKPOINT_CHANNEL, async (): Promise<ChatRollbackCheckpointResponse> => {
    const router = await getRouter()
    const result = router.rollbackCheckpoint()
    const sessionId = router.getSessionId()
    extras.proactiveHooks?.onSessionEnded?.(sessionId, Date.now())
    uiTracker.reset()
    sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, { sessionId, messages: [], reset: true })
    sendToWindow(getWindow, CHAT_HISTORY_CHANNEL, {
      sessionId,
      messages: attachUiBlocks(router.getHistory()),
      tasks: taskSnapshotsForSession(sessionId),
    })
    sendToWindow(getWindow, CHAT_CONTEXT_CHANNEL, router.getContextStatus())
    sendToWindow(getWindow, CHAT_CHECKPOINT_CHANNEL, { checkpoint: null })
    desktopActor.send({ type: 'MARK_PUSHED', sessionId })
    return result
  })

  ipcMain.handle(CHAT_SUBAGENT_DETAIL_CHANNEL, (_event, request: unknown) => {
    const { taskId, callId } = parseIpcRequest(chatSubagentDetailRequestSchema, CHAT_SUBAGENT_DETAIL_CHANNEL, request)
    return loadSubagentDetail({ agentDir, taskId, callId })
  })

  ipcMain.handle(CHAT_RESUME_TASK_CHANNEL, async (_event, request: unknown): Promise<ChatResumeTaskResponse> => {
    const { taskId } = parseIpcRequest(chatResumeTaskRequestSchema, CHAT_RESUME_TASK_CHANNEL, request)
    const router = await getRouter()
    return dispatcher.resume(taskId, { sessionId: router.getSessionId() })
  })

  ipcMain.handle(CHAT_CANCEL_TASK_CHANNEL, async (_event, request: unknown): Promise<ChatCancelTaskResponse> => {
    const { taskId } = parseIpcRequest(chatCancelTaskRequestSchema, CHAT_CANCEL_TASK_CHANNEL, request)
    const router = await getRouter()
    return dispatcher.interrupt(taskId, router.getSessionId())
  })

  if (isBench) {
    const benchHandle = (op: string, fn: (payload: Record<string, unknown>) => unknown): void => {
      ipcMain.handle(`synova:bench:${op}`, (_event, payload?: unknown) =>
        fn((payload ?? {}) as Record<string, unknown>)
      )
    }
    let loopHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null
    let memTimer: ReturnType<typeof setInterval> | null = null
    let peakMem = { peakTotalMB: 0, peakWorkerMB: 0, peakWorkerCount: 0, samples: 0 }
    const countTotalMainListeners = (): number =>
      ipcMain.eventNames().reduce((sum, ev) => sum + ipcMain.listenerCount(ev), 0) +
      process.eventNames().reduce((sum, ev) => sum + process.listenerCount(ev), 0)
    const sampleMem = (): void => {
      const metrics = app.getAppMetrics()
      let totalKB = 0
      let workerKB = 0
      let workers = 0
      for (const m of metrics) {
        totalKB += m.memory.workingSetSize
        if (m.name === 'Synova Worker') {
          workerKB += m.memory.workingSetSize
          workers += 1
        }
      }
      peakMem.peakTotalMB = Math.max(peakMem.peakTotalMB, totalKB / 1024)
      peakMem.peakWorkerMB = Math.max(peakMem.peakWorkerMB, workerKB / 1024)
      peakMem.peakWorkerCount = Math.max(peakMem.peakWorkerCount, workers)
      peakMem.samples += 1
    }

    benchHandle('context', () => ({ sessionId: getCurrentSessionId() }))
    benchHandle('start-tasks', (p) => {
      const count = Number(p.count ?? 0)
      const prompt = typeof p.prompt === 'string' ? p.prompt : '写一个 bench-task.js'
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : getCurrentSessionId()
      const source = p.source === 'wechat' || p.source === 'qq' || p.source === 'automation' ? p.source : 'desktop'
      const taskIds: string[] = []
      const acceptedDurationsMs: number[] = []
      const rejectedMessages: string[] = []
      for (let i = 0; i < count; i += 1) {
        const t0 = performance.now()
        try {
          const r = dispatcher.handleDispatch({
            title: `基准任务 ${i}`,
            prompt,
            ...(sessionId ? { sessionId } : {}),
            source,
          })
          acceptedDurationsMs.push(performance.now() - t0)
          taskIds.push(r.taskId)
        } catch (err) {
          rejectedMessages.push(err instanceof Error ? err.message : String(err))
        }
      }
      return {
        taskIds,
        accepted: taskIds.length,
        rejected: rejectedMessages.length,
        rejectedMessages,
        acceptedDurationsMs,
      }
    })
    benchHandle('tasks-snapshot', () => {
      const all = listTasks(db)
      const metrics = app.getAppMetrics()
      return {
        tasks: all.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          created: t.created,
          finished: t.finished,
          turnsUsed: t.turnsUsed,
          sessionId: t.sessionId,
          report: t.report,
          sessionFile: t.sessionFile,
        })),
        activeWorkerProcesses: workerHost ? workerHost.activeProcessCount() : 0,
        workerMetricsCount: metrics.filter((m) => m.name === 'Synova Worker').length,
        pendingApprovals: approvalBroker.listPending().length,
        mainListeners: countTotalMainListeners(),
      }
    })
    benchHandle('interrupt-tasks', async (p) => {
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined
      const taskId = typeof p.taskId === 'string' ? p.taskId : undefined
      if (taskId) return dispatcher.interrupt(taskId, sessionId)
      if (sessionId) return { ok: true, count: await dispatcher.interruptSessionTasks(sessionId) }
      return { ok: false }
    })
    benchHandle('reset-loop', () => {
      loopHistogram?.disable()
      loopHistogram = monitorEventLoopDelay({ resolution: 5 })
      loopHistogram.enable()
      return { ok: true }
    })
    benchHandle('stop-loop', () => {
      if (!loopHistogram) return { p95Ms: 0, maxMs: 0, meanMs: 0 }
      loopHistogram.disable()
      const h = loopHistogram
      loopHistogram = null
      return {
        p95Ms: h.percentile(95) / 1e6,
        maxMs: h.max / 1e6,
        meanMs: h.mean / 1e6,
        count: h.count,
      }
    })
    benchHandle('reset-memory', () => {
      if (memTimer) clearInterval(memTimer)
      peakMem = { peakTotalMB: 0, peakWorkerMB: 0, peakWorkerCount: 0, samples: 0 }
      sampleMem()
      memTimer = setInterval(sampleMem, 100)
      return { ok: true }
    })
    benchHandle('stop-memory', () => {
      if (memTimer) clearInterval(memTimer)
      memTimer = null
      sampleMem()
      return peakMem
    })
    benchHandle('drain-task-events', () => benchTaskEventTimes.splice(0))
    benchHandle('shutdown-workers', async () => {
      await shutdownTasks()
      return { ok: true }
    })
  }

  // 启动即建 Router（常驻，持久会话），未配置模型时提示事件先入缓冲，等窗口加载完成再补发
  void getRouter().catch((err) => chatLog.error('router init failed:', err))

  // 空闲热重建：仅在 ready 且 Router 空闲、无排队目标时重建
  const rebuildIdleRouter = async (): Promise<boolean> => {
    const snap = desktopActor.getSnapshot()
    if (!snap.matches('ready') || snap.context.queuedTarget !== null) return false
    const current = sessionHub.getDesktopRouter()
    if (!current || !current.isIdle()) return false
    desktopActor.send({ type: 'REBUILD_IF_IDLE', configRevision })
    await waitForDesktopReady().catch((err) => chatLog.error('router rebuild failed:', err))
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
    sessionHub.getDesktopRouter()?.getSessionId() ?? getSetting(db, CHAT_CURRENT_SESSION_KEY) ?? undefined
  const getMcpRuntimeStatus = (): McpRuntimeStatus => sessionHub.getDesktopMcpRuntimeStatus()

  return {
    getCurrentSessionId,
    getMcpRuntimeStatus,
    notifyMcpUpdated,
    notifySkillsUpdated,
    notifyModelUpdated,
    flushPendingDeletes,
    getConfigRevision: () => configRevision,
    hasSession,
    openSessionManagerById,
    createPersistentSession,
    switchToSession,
    notifySessionsChanged,
    pushLiveProactiveMessage,
    sessionHub,
    approvalBroker,
    dispatcher,
    shutdownTasks,
    activeWorkerProcessCount: () => (workerHost ? workerHost.activeProcessCount() : 0),
    agentDir,
    db,
    flushToRenderer: (win: BrowserWindow) => {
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
      if (desktopActor.getSnapshot().matches('acquiring')) {
        desktopActor.send({ type: 'FLUSH_RENDERER_READY' })
        return
      }
      void getRouter()
        .then((router) => {
          const sessionId = router.getSessionId()
          if (win.isDestroyed()) return
          desktopActor.send({ type: 'MARK_PUSHED', sessionId })
          win.webContents.send(CHAT_HISTORY_CHANNEL, {
            sessionId,
            messages: attachUiBlocks(router.getHistory()),
            tasks: taskSnapshotsForSession(sessionId),
          })
          win.webContents.send(CHAT_CONTEXT_CHANNEL, router.getContextStatus())
          win.webContents.send(CHAT_CHECKPOINT_CHANNEL, { checkpoint: router.getCheckpoint() })
        })
        .catch((err) => chatLog.error('history push failed:', err))
    },
  }
}
