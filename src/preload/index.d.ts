import type { ChatApi, KnowledgeUploadApi, McpApi, MemoryApi, SkillsApi, WindowApi } from '../shared/protocol'

declare global {
  interface Window {
    api: ChatApi & WindowApi & MemoryApi & KnowledgeUploadApi & McpApi & SkillsApi
  }
}

export {}
