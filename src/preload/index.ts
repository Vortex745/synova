import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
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
  CHAT_SWITCH_SESSION_CHANNEL,
  CHAT_TASK_ACTIVITY_CHANNEL,
  CHAT_TASK_EVENT_CHANNEL,
  CHAT_THINKING_CHANNEL,
  CHAT_UI_CHANNEL,
  CHAT_UNDO_DELETE_SESSION_CHANNEL,
  CHAT_UNSTAGE_IMAGE_CHANNEL,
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
  SKILLS_DELETE_CHANNEL,
  SKILLS_IMPORT_CHANNEL,
  SKILLS_LIST_CHANNEL,
  SKILLS_PICK_IMPORT_CHANNEL,
  SKILLS_READ_DETAIL_CHANNEL,
  SKILLS_TOGGLE_CHANNEL,
  type ChatApi,
  type ChatApprovalRequestEvent,
  type ChatCheckpointEvent,
  type ChatChunkEvent,
  type ChatCompactionEvent,
  type ChatContextStatus,
  type ChatHistoryEvent,
  type ChatNoticeEvent,
  type ChatStreamEvent,
  type ChatTaskActivityEvent,
  type ChatTaskEvent,
  type ChatThinkingEvent,
  type ChatUiEvent,
  type KnowledgeUploadApi,
  type McpApi,
  type MemoryApi,
  type MemoryEvent,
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

const api: ChatApi & WindowApi & MemoryApi & KnowledgeUploadApi & McpApi & SkillsApi = {
  sendChatMessage: (text, skillIds, attachments, options) =>
    ipcRenderer.invoke(CHAT_SEND_CHANNEL, {
      text,
      ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(options?.imageIds && options.imageIds.length > 0 ? { imageIds: options.imageIds } : {}),
      ...(options?.textFiles && options.textFiles.length > 0 ? { textFiles: options.textFiles } : {}),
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
  newChatSession: () => ipcRenderer.invoke(CHAT_NEW_SESSION_CHANNEL),
  stopChat: () => ipcRenderer.invoke(CHAT_STOP_CHANNEL),
  listChatSessions: () => ipcRenderer.invoke(CHAT_LIST_SESSIONS_CHANNEL),
  switchChatSession: (id: string) => ipcRenderer.invoke(CHAT_SWITCH_SESSION_CHANNEL, { id }),
  deleteChatSession: (id: string) => ipcRenderer.invoke(CHAT_DELETE_SESSION_CHANNEL, { id }),
  undoDeleteChatSession: (id: string) => ipcRenderer.invoke(CHAT_UNDO_DELETE_SESSION_CHANNEL, { id }),
  regenerateChat: () => ipcRenderer.invoke(CHAT_REGENERATE_CHANNEL),
  resumeChatCheckpoint: () => ipcRenderer.invoke(CHAT_RESUME_CHECKPOINT_CHANNEL),
  rollbackChatCheckpoint: () => ipcRenderer.invoke(CHAT_ROLLBACK_CHECKPOINT_CHANNEL),
  resumeTask: (taskId: string) => ipcRenderer.invoke(CHAT_RESUME_TASK_CHANNEL, { taskId }),
  compressContext: () => ipcRenderer.invoke(CHAT_COMPRESS_CHANNEL),
  onChatChunk: (listener) => listen<ChatChunkEvent>(CHAT_CHUNK_CHANNEL, listener),
  onChatThinking: (listener) => listen<ChatThinkingEvent>(CHAT_THINKING_CHANNEL, listener),
  onChatStream: (listener) => listen<ChatStreamEvent>(CHAT_STREAM_CHANNEL, listener),
  onChatTaskActivity: (listener) => listen<ChatTaskActivityEvent>(CHAT_TASK_ACTIVITY_CHANNEL, listener),
  onChatNotice: (listener) => listen<ChatNoticeEvent>(CHAT_NOTICE_CHANNEL, listener),
  onChatTaskEvent: (listener) => listen<ChatTaskEvent>(CHAT_TASK_EVENT_CHANNEL, listener),
  onChatCompaction: (listener) => listen<ChatCompactionEvent>(CHAT_COMPACTION_CHANNEL, listener),
  onChatHistory: (listener) => listen<ChatHistoryEvent>(CHAT_HISTORY_CHANNEL, listener),
  onChatContext: (listener) => listen<ChatContextStatus>(CHAT_CONTEXT_CHANNEL, listener),
  onChatUi: (listener) => listen<ChatUiEvent>(CHAT_UI_CHANNEL, listener),
  onChatCheckpoint: (listener) => listen<ChatCheckpointEvent>(CHAT_CHECKPOINT_CHANNEL, listener),
  onChatApprovalEvent: (listener) => listen<ChatApprovalRequestEvent>(CHAT_APPROVAL_EVENT_CHANNEL, listener),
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
}

contextBridge.exposeInMainWorld('api', api)
