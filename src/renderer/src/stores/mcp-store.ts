import { create } from 'zustand'
import type {
  McpImportJsonResponse,
  McpMutationResponse,
  McpSaveRequest,
  McpServerView,
} from '../../../shared/protocol'

function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export type McpStoreMutationResult = ({ ok: true } & McpMutationResponse) | { ok: false; error: string }

export type McpStoreImportResult = ({ ok: true } & McpImportJsonResponse) | { ok: false; error: string }

interface McpStore {
  servers: McpServerView[]
  configPath: string
  fileError?: string
  loading: boolean
  busyName: string | null
  error: string | null
  load: (options?: { silent?: boolean }) => Promise<void>
  save: (request: McpSaveRequest) => Promise<McpStoreMutationResult>
  toggle: (name: string, enabled: boolean) => Promise<McpStoreMutationResult>
  remove: (name: string) => Promise<McpStoreMutationResult>
  importJson: (jsonText: string, overwrite?: boolean) => Promise<McpStoreImportResult>
  clearError: () => void
}

export const useMcpStore = create<McpStore>((set) => ({
  servers: [],
  configPath: '',
  fileError: undefined,
  loading: false,
  busyName: null,
  error: null,
  clearError: () => set({ error: null }),
  load: async (options) => {
    const silent = options?.silent ?? false
    if (!silent) set({ loading: true, error: null })
    try {
      const response = await window.api.listMcpServers()
      set({
        servers: response.servers,
        configPath: response.configPath,
        fileError: response.fileError,
        ...(silent ? {} : { loading: false }),
      })
    } catch (err) {
      const message = stripIpcError(err)
      set(silent ? { error: message } : { loading: false, error: message })
    }
  },
  save: async (request) => {
    const targetName = request.originalName ?? request.server.name
    set({ busyName: targetName, error: null })
    try {
      const response = await window.api.saveMcpServer(request)
      set({ servers: response.servers, busyName: null, fileError: undefined })
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ busyName: null, error: message })
      return { ok: false, error: message }
    }
  },
  toggle: async (name, enabled) => {
    set({ busyName: name, error: null })
    try {
      const response = await window.api.toggleMcpServer({ name, enabled })
      set({ servers: response.servers, busyName: null })
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ busyName: null, error: message })
      return { ok: false, error: message }
    }
  },
  remove: async (name) => {
    set({ busyName: name, error: null })
    try {
      const response = await window.api.deleteMcpServer({ name })
      set({ servers: response.servers, busyName: null })
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ busyName: null, error: message })
      return { ok: false, error: message }
    }
  },
  importJson: async (jsonText, overwrite = false) => {
    set({ busyName: '__import__', error: null })
    try {
      const response = await window.api.importMcpJson({ jsonText, overwrite })
      set({ servers: response.servers, busyName: null })
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ busyName: null, error: message })
      return { ok: false, error: message }
    }
  },
}))
