import { ipcMain } from 'electron'
import {
  MCP_DELETE_CHANNEL,
  MCP_IMPORT_JSON_CHANNEL,
  MCP_LIST_CHANNEL,
  MCP_SAVE_CHANNEL,
  MCP_TOGGLE_CHANNEL,
  type McpImportJsonResponse,
  type McpListResponse,
  type McpMutationResponse,
} from '../../shared/protocol.ts'
import {
  mcpDeleteRequestSchema,
  mcpImportJsonRequestSchema,
  mcpSaveRequestSchema,
  mcpToggleRequestSchema,
  parseIpcRequest,
} from '../ipc-schemas.ts'
import {
  deleteMcpServer,
  importMcpJson,
  listMcpConfigs,
  saveMcpServer,
  toggleMcpServer,
  type McpRuntimeStatus,
} from './service.ts'

export function registerMcpIpc(options: {
  agentDir: string
  getRuntimeStatus: () => McpRuntimeStatus
  onMcpUpdated: () => Promise<boolean>
}): void {
  const { agentDir, getRuntimeStatus, onMcpUpdated } = options

  ipcMain.handle(MCP_LIST_CHANNEL, (): Promise<McpListResponse> => listMcpConfigs(agentDir, getRuntimeStatus()))

  ipcMain.handle(MCP_SAVE_CHANNEL, async (_event, request: unknown): Promise<McpMutationResponse> => {
    const parsed = parseIpcRequest(mcpSaveRequestSchema, MCP_SAVE_CHANNEL, request)
    await saveMcpServer(agentDir, parsed, getRuntimeStatus())
    const appliedImmediately = await onMcpUpdated()
    const { servers } = await listMcpConfigs(agentDir, getRuntimeStatus())
    return { servers, appliedImmediately }
  })

  ipcMain.handle(MCP_TOGGLE_CHANNEL, async (_event, request: unknown): Promise<McpMutationResponse> => {
    const parsed = parseIpcRequest(mcpToggleRequestSchema, MCP_TOGGLE_CHANNEL, request)
    await toggleMcpServer(agentDir, parsed.name, parsed.enabled, getRuntimeStatus())
    const appliedImmediately = await onMcpUpdated()
    const { servers } = await listMcpConfigs(agentDir, getRuntimeStatus())
    return { servers, appliedImmediately }
  })

  ipcMain.handle(MCP_DELETE_CHANNEL, async (_event, request: unknown): Promise<McpMutationResponse> => {
    const parsed = parseIpcRequest(mcpDeleteRequestSchema, MCP_DELETE_CHANNEL, request)
    await deleteMcpServer(agentDir, parsed.name, getRuntimeStatus())
    const appliedImmediately = await onMcpUpdated()
    const { servers } = await listMcpConfigs(agentDir, getRuntimeStatus())
    return { servers, appliedImmediately }
  })

  ipcMain.handle(MCP_IMPORT_JSON_CHANNEL, async (_event, request: unknown): Promise<McpImportJsonResponse> => {
    const parsed = parseIpcRequest(mcpImportJsonRequestSchema, MCP_IMPORT_JSON_CHANNEL, request)
    const result = await importMcpJson(agentDir, parsed.jsonText, parsed.overwrite, getRuntimeStatus())
    if (result.imported.length === 0 && result.conflicts && result.conflicts.length > 0) {
      return result
    }
    const appliedImmediately = await onMcpUpdated()
    const { servers } = await listMcpConfigs(agentDir, getRuntimeStatus())
    return {
      imported: result.imported,
      servers,
      appliedImmediately,
    }
  })
}
