import type {
  AutomationsApi,
  ChatApi,
  ImApi,
  KnowledgeUploadApi,
  McpApi,
  MemoryApi,
  ModelsApi,
  SkillsApi,
  WindowApi,
} from '../shared/protocol'

declare global {
  interface Window {
    api: ChatApi & WindowApi & MemoryApi & KnowledgeUploadApi & McpApi & SkillsApi & ModelsApi & ImApi & AutomationsApi
  }
}

export {}
