import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import {
  AUTOMATIONS_ARCHIVE_RUN_CHANNEL,
  AUTOMATIONS_DELETE_CHANNEL,
  AUTOMATIONS_LIST_CHANNEL,
  AUTOMATIONS_MARK_ALL_READ_CHANNEL,
  AUTOMATIONS_MARK_RUN_READ_CHANNEL,
  AUTOMATIONS_OPEN_SESSION_CHANNEL,
  AUTOMATIONS_RUN_NOW_CHANNEL,
  AUTOMATIONS_SAVE_CHANNEL,
  AUTOMATIONS_STATE_EVENT_CHANNEL,
  AUTOMATIONS_TOGGLE_CHANNEL,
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
  IM_APPROVE_PAIRING_CHANNEL,
  IM_LOGOUT_CHANNEL,
  IM_REJECT_PAIRING_CHANNEL,
  IM_REMOVE_ALLOWLIST_CHANNEL,
  IM_SAVE_CONFIG_CHANNEL,
  IM_START_WECHAT_LOGIN_CHANNEL,
  IM_STATE_EVENT_CHANNEL,
  IM_STATUS_CHANNEL,
  IM_SUBMIT_WECHAT_VERIFY_CODE_CHANNEL,
  RAG_DISCARD_TEMP_CHANNEL,
  RAG_IMPORT_EVENT_CHANNEL,
  RAG_IMPORT_FILE_CHANNEL,
  RAG_IMPORT_PICK_CHANNEL,
  WIN_CONTROL_CHANNEL,
  WIN_SET_OVERLAY_CHANNEL,
  WIN_STATE_CHANNEL,
  MEMORY_EVENT_CHANNEL,
  MEMORY_READ_TOPIC_CHANNEL,
  MEMORY_RUN_CHANNEL,
  MEMORY_SET_PINNED_CHANNEL,
  MEMORY_STATE_CHANNEL,
  MCP_DELETE_CHANNEL,
  MCP_IMPORT_JSON_CHANNEL,
  MCP_LIST_CHANNEL,
  MCP_SAVE_CHANNEL,
  MCP_TOGGLE_CHANNEL,
  MODELS_CHECK_CHANNEL,
  MODELS_DETECT_CHANNEL,
  MODELS_LIST_CHANNEL,
  MODELS_SAVE_CHANNEL,
  SKILLS_DELETE_CHANNEL,
  SKILLS_IMPORT_CHANNEL,
  SKILLS_LIST_CHANNEL,
  SKILLS_PICK_IMPORT_CHANNEL,
  SKILLS_READ_DETAIL_CHANNEL,
  SKILLS_TOGGLE_CHANNEL,
  type AutomationsApi,
  type AutomationsStateResponse,
  type ChatApi,
  type ChatApprovalRequestEvent,
  type ChatCheckpointEvent,
  type ChatChunkEvent,
  type ChatCompactionEvent,
  type ChatContextStatus,
  type ChatHistoryEvent,
  type ChatNoticeEvent,
  type ChatSessionsChangedEvent,
  type ChatStreamEvent,
  type ChatSubagentStepEvent,
  type ChatTaskActivityEvent,
  type ChatTaskEvent,
  type ChatThinkingEvent,
  type ChatUiEvent,
  type ImApi,
  type ImStatusResponse,
  type KnowledgeUploadApi,
  type McpApi,
  type MemoryApi,
  type MemoryEvent,
  type ModelsApi,
  type RagImportEvent,
  type SandboxApprovalDecision,
  type SandboxMode,
  type SendShortcut,
  type SkillsApi,
  type ThinkingTier,
  type WindowApi,
  type WindowStateEvent,
} from '../shared/protocol.ts'

// 四个 onChat* 通道的同构包装：注册丢弃 IpcRendererEvent 的转发器，返回退订函数
function listen<T>(channel: string, listener: (payload: T) => void): () => void {
  const forward = (_event: IpcRendererEvent, payload: T): void => {
    listener(payload)
  }
  ipcRenderer.on(channel, forward)
  return () => {
    ipcRenderer.removeListener(channel, forward)
  }
}

const api: ChatApi &
  WindowApi &
  MemoryApi &
  KnowledgeUploadApi &
  McpApi &
  SkillsApi &
  ModelsApi &
  ImApi &
  AutomationsApi = {
  sendChatMessage: (text, skillIds, attachments, options) =>
    ipcRenderer.invoke(CHAT_SEND_CHANNEL, {
      text,
      ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(options?.imageIds && options.imageIds.length > 0 ? { imageIds: options.imageIds } : {}),
      ...(options?.textFiles && options.textFiles.length > 0 ? { textFiles: options.textFiles } : {}),
      ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
      ...(options?.targetSessionId ? { targetSessionId: options.targetSessionId } : {}),
    }),
  stageImagePath: (file, sessionId) => {
    const filePath = webUtils.getPathForFile(file)
    if (!filePath) return Promise.reject(new Error('无法读取本地图片路径'))
    return ipcRenderer.invoke(CHAT_STAGE_IMAGE_CHANNEL, {
      kind: 'path',
      filePath,
      ...(sessionId ? { sessionId } : {}),
    })
  },
  stageImageBytes: (bytes, mimeType, fileName, sessionId) =>
    ipcRenderer.invoke(CHAT_STAGE_IMAGE_CHANNEL, {
      kind: 'bytes',
      bytes,
      ...(mimeType ? { mimeType } : {}),
      ...(fileName ? { fileName } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  unstageImage: (request) => ipcRenderer.invoke(CHAT_UNSTAGE_IMAGE_CHANNEL, request),
  readTextFileAttachment: (file) => {
    const filePath = webUtils.getPathForFile(file)
    if (!filePath) return Promise.reject(new Error('无法读取本地文件路径'))
    return ipcRenderer.invoke(CHAT_READ_TEXT_FILE_CHANNEL, { filePath })
  },
  pickChatAttachments: (sessionId) =>
    ipcRenderer.invoke(CHAT_PICK_ATTACHMENT_CHANNEL, sessionId ? { sessionId } : undefined),
  getChatStatus: () => ipcRenderer.invoke(CHAT_STATUS_CHANNEL),
  setThinkingTier: (tier: ThinkingTier) => ipcRenderer.invoke(CHAT_SET_THINKING_LEVEL_CHANNEL, { tier }),
  setUiBlocksEnabled: (enabled: boolean) => ipcRenderer.invoke(CHAT_SET_UI_ENABLED_CHANNEL, { enabled }),
  setSendShortcut: (shortcut: SendShortcut) => ipcRenderer.invoke(CHAT_SET_SEND_SHORTCUT_CHANNEL, { shortcut }),
  setSandboxMode: (mode: SandboxMode) => ipcRenderer.invoke(CHAT_SET_SANDBOX_MODE_CHANNEL, { mode }),
  resolveApproval: (id: string, decision: SandboxApprovalDecision) =>
    ipcRenderer.invoke(CHAT_RESOLVE_APPROVAL_CHANNEL, { id, decision }),
  setSystemPrompt: (prompt: string) => ipcRenderer.invoke(CHAT_SET_SYSTEM_PROMPT_CHANNEL, { prompt }),
  newChatSession: (confirmCancelPending) =>
    ipcRenderer.invoke(
      CHAT_NEW_SESSION_CHANNEL,
      confirmCancelPending !== undefined ? { confirmCancelPending } : undefined
    ),
  stopChat: () => ipcRenderer.invoke(CHAT_STOP_CHANNEL),
  listChatSessions: () => ipcRenderer.invoke(CHAT_LIST_SESSIONS_CHANNEL),
  switchChatSession: (id: string, confirmCancelPending?: boolean) =>
    ipcRenderer.invoke(CHAT_SWITCH_SESSION_CHANNEL, {
      id,
      ...(confirmCancelPending !== undefined ? { confirmCancelPending } : {}),
    }),
  deleteChatSession: (id: string) => ipcRenderer.invoke(CHAT_DELETE_SESSION_CHANNEL, { id }),
  undoDeleteChatSession: (id: string) => ipcRenderer.invoke(CHAT_UNDO_DELETE_SESSION_CHANNEL, { id }),
  regenerateChat: () => ipcRenderer.invoke(CHAT_REGENERATE_CHANNEL),
  resumeChatCheckpoint: () => ipcRenderer.invoke(CHAT_RESUME_CHECKPOINT_CHANNEL),
  rollbackChatCheckpoint: () => ipcRenderer.invoke(CHAT_ROLLBACK_CHECKPOINT_CHANNEL),
  resumeTask: (taskId: string) => ipcRenderer.invoke(CHAT_RESUME_TASK_CHANNEL, { taskId }),
  cancelTask: (taskId: string) => ipcRenderer.invoke(CHAT_CANCEL_TASK_CHANNEL, { taskId }),
  compressContext: () => ipcRenderer.invoke(CHAT_COMPRESS_CHANNEL),
  onChatChunk: (listener) => listen<ChatChunkEvent>(CHAT_CHUNK_CHANNEL, listener),
  onChatThinking: (listener) => listen<ChatThinkingEvent>(CHAT_THINKING_CHANNEL, listener),
  onChatStream: (listener) => listen<ChatStreamEvent>(CHAT_STREAM_CHANNEL, listener),
  onChatSubagentStep: (listener) => listen<ChatSubagentStepEvent>(CHAT_SUBAGENT_STEP_CHANNEL, listener),
  getSubagentDetail: (taskId: string, callId: string) =>
    ipcRenderer.invoke(CHAT_SUBAGENT_DETAIL_CHANNEL, { taskId, callId }),
  onChatTaskActivity: (listener) => listen<ChatTaskActivityEvent>(CHAT_TASK_ACTIVITY_CHANNEL, listener),
  onChatNotice: (listener) => listen<ChatNoticeEvent>(CHAT_NOTICE_CHANNEL, listener),
  onChatTaskEvent: (listener) => listen<ChatTaskEvent>(CHAT_TASK_EVENT_CHANNEL, listener),
  onChatCompaction: (listener) => listen<ChatCompactionEvent>(CHAT_COMPACTION_CHANNEL, listener),
  onChatHistory: (listener) => listen<ChatHistoryEvent>(CHAT_HISTORY_CHANNEL, listener),
  onChatContext: (listener) => listen<ChatContextStatus>(CHAT_CONTEXT_CHANNEL, listener),
  onChatUi: (listener) => listen<ChatUiEvent>(CHAT_UI_CHANNEL, listener),
  onChatCheckpoint: (listener) => listen<ChatCheckpointEvent>(CHAT_CHECKPOINT_CHANNEL, listener),
  onChatApprovalEvent: (listener) => listen<ChatApprovalRequestEvent>(CHAT_APPROVAL_EVENT_CHANNEL, listener),
  onChatSessionsChanged: (listener) =>
    listen<ChatSessionsChangedEvent | undefined>(CHAT_SESSIONS_CHANGED_CHANNEL, listener),
  isWindows: process.platform === 'win32',
  setOverlayTheme: (theme) => ipcRenderer.invoke(WIN_SET_OVERLAY_CHANNEL, { theme }),
  controlWindow: (action) => ipcRenderer.invoke(WIN_CONTROL_CHANNEL, { action }),
  onWindowState: (listener) => listen<WindowStateEvent>(WIN_STATE_CHANNEL, listener),
  getMemoryState: () => ipcRenderer.invoke(MEMORY_STATE_CHANNEL),
  runMemory: () => ipcRenderer.invoke(MEMORY_RUN_CHANNEL),
  readMemoryTopic: (name) => ipcRenderer.invoke(MEMORY_READ_TOPIC_CHANNEL, { name }),
  setMemoryPinned: (pinned, x?, y?, w?, h?) => ipcRenderer.invoke(MEMORY_SET_PINNED_CHANNEL, { pinned, x, y, w, h }),
  onMemoryEvent: (listener) => listen<MemoryEvent>(MEMORY_EVENT_CHANNEL, listener),
  pickKnowledgePdf: (sessionId) => ipcRenderer.invoke(RAG_IMPORT_PICK_CHANNEL, sessionId ? { sessionId } : undefined),
  importKnowledgePdfPath: (file, sessionId) => {
    const filePath = webUtils.getPathForFile(file)
    if (!filePath) return Promise.reject(new Error('无法读取本地文件路径'))
    return ipcRenderer.invoke(RAG_IMPORT_FILE_CHANNEL, sessionId ? { filePath, sessionId } : { filePath })
  },
  discardTemporaryPdf: (request) => ipcRenderer.invoke(RAG_DISCARD_TEMP_CHANNEL, request),
  onKnowledgeImportEvent: (listener) => listen<RagImportEvent>(RAG_IMPORT_EVENT_CHANNEL, listener),
  listMcpServers: () => ipcRenderer.invoke(MCP_LIST_CHANNEL),
  saveMcpServer: (request) => ipcRenderer.invoke(MCP_SAVE_CHANNEL, request),
  toggleMcpServer: (request) => ipcRenderer.invoke(MCP_TOGGLE_CHANNEL, request),
  deleteMcpServer: (request) => ipcRenderer.invoke(MCP_DELETE_CHANNEL, request),
  importMcpJson: (request) => ipcRenderer.invoke(MCP_IMPORT_JSON_CHANNEL, request),
  listSkills: () => ipcRenderer.invoke(SKILLS_LIST_CHANNEL),
  toggleSkill: (request) => ipcRenderer.invoke(SKILLS_TOGGLE_CHANNEL, request),
  readSkillDetail: (id) => ipcRenderer.invoke(SKILLS_READ_DETAIL_CHANNEL, { id }),
  pickSkillImport: (mode) => ipcRenderer.invoke(SKILLS_PICK_IMPORT_CHANNEL, { mode }),
  importSkill: (request) => ipcRenderer.invoke(SKILLS_IMPORT_CHANNEL, request),
  deleteSkill: (id) => ipcRenderer.invoke(SKILLS_DELETE_CHANNEL, { id }),
  resolveSkillDropPath: (file) => webUtils.getPathForFile(file),
  listModelConfigs: () => ipcRenderer.invoke(MODELS_LIST_CHANNEL),
  saveModelConfig: (input) => ipcRenderer.invoke(MODELS_SAVE_CHANNEL, input),
  detectProviderModels: (request) => ipcRenderer.invoke(MODELS_DETECT_CHANNEL, request),
  checkModelConfig: (request) => ipcRenderer.invoke(MODELS_CHECK_CHANNEL, request),
  getImStatus: () => ipcRenderer.invoke(IM_STATUS_CHANNEL),
  saveImConfig: (request) => ipcRenderer.invoke(IM_SAVE_CONFIG_CHANNEL, request),
  startWechatLogin: () => ipcRenderer.invoke(IM_START_WECHAT_LOGIN_CHANNEL),
  submitWechatVerifyCode: (code) => ipcRenderer.invoke(IM_SUBMIT_WECHAT_VERIFY_CODE_CHANNEL, { code }),
  logoutImChannel: (channel) => ipcRenderer.invoke(IM_LOGOUT_CHANNEL, { channel }),
  approveImPairing: (code) => ipcRenderer.invoke(IM_APPROVE_PAIRING_CHANNEL, { code }),
  rejectImPairing: (code) => ipcRenderer.invoke(IM_REJECT_PAIRING_CHANNEL, { code }),
  removeImAllowlistUser: (channel, senderId) => ipcRenderer.invoke(IM_REMOVE_ALLOWLIST_CHANNEL, { channel, senderId }),
  onImState: (listener) => listen<ImStatusResponse>(IM_STATE_EVENT_CHANNEL, listener),
  listAutomations: () => ipcRenderer.invoke(AUTOMATIONS_LIST_CHANNEL),
  saveAutomation: (input) => ipcRenderer.invoke(AUTOMATIONS_SAVE_CHANNEL, input),
  deleteAutomation: (id) => ipcRenderer.invoke(AUTOMATIONS_DELETE_CHANNEL, { id }),
  toggleAutomation: (id, enabled) => ipcRenderer.invoke(AUTOMATIONS_TOGGLE_CHANNEL, { id, enabled }),
  runAutomationNow: (id) => ipcRenderer.invoke(AUTOMATIONS_RUN_NOW_CHANNEL, { id }),
  markAutomationRunRead: (runId) => ipcRenderer.invoke(AUTOMATIONS_MARK_RUN_READ_CHANNEL, { runId }),
  markAllAutomationRunsRead: () => ipcRenderer.invoke(AUTOMATIONS_MARK_ALL_READ_CHANNEL),
  archiveAutomationRun: (runId, archived) => ipcRenderer.invoke(AUTOMATIONS_ARCHIVE_RUN_CHANNEL, { runId, archived }),
  openAutomationSession: (runId) => ipcRenderer.invoke(AUTOMATIONS_OPEN_SESSION_CHANNEL, { runId }),
  onAutomationsState: (listener) => listen<AutomationsStateResponse>(AUTOMATIONS_STATE_EVENT_CHANNEL, listener),
}

contextBridge.exposeInMainWorld('api', api)

if (process.env.SYNOVA_BENCH === '1') {
  const benchOps = new Set([
    'context',
    'start-tasks',
    'tasks-snapshot',
    'interrupt-tasks',
    'reset-loop',
    'stop-loop',
    'reset-memory',
    'stop-memory',
    'drain-task-events',
    'shutdown-workers',
  ])
  contextBridge.exposeInMainWorld('synovaBench', {
    invoke: (op: string, payload?: unknown) => {
      if (!benchOps.has(op)) return Promise.reject(new Error(`未知基准操作：${op}`))
      return ipcRenderer.invoke(`synova:bench:${op}`, payload)
    },
  })
}
