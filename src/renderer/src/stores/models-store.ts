import { create } from 'zustand'
import type {
  ModelCheckResponse,
  ModelDetectRequest,
  ModelSaveResponse,
  ModelSlotId,
  ModelSlotInput,
  ModelSlotView,
} from '../../../shared/protocol.ts'
import { useChatStore } from './chat-store.ts'

function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export type ModelsSaveResult = ({ ok: true } & ModelSaveResponse) | { ok: false; error: string }
export type ModelsCheckResult = ({ ok: true } & ModelCheckResponse) | { ok: false; error: string }
export type ModelsDetectResult = { ok: true; models: string[] } | { ok: false; error: string }

interface ModelsStore {
  slots: ModelSlotView[]
  loading: boolean
  error: string | null
  savingSlot: ModelSlotId | null
  checkingSlot: ModelSlotId | null
  detecting: boolean
  detectedModels: string[]
  detectError: string | null
  load: (options?: { silent?: boolean }) => Promise<void>
  save: (input: ModelSlotInput) => Promise<ModelsSaveResult>
  recheck: (slot: ModelSlotId) => Promise<ModelsCheckResult>
  detectModels: (request: ModelDetectRequest) => Promise<ModelsDetectResult>
  resetDetection: () => void
  clearError: () => void
}

let detectSeq = 0

export const useModelsStore = create<ModelsStore>((set) => ({
  slots: [],
  loading: false,
  error: null,
  savingSlot: null,
  checkingSlot: null,
  detecting: false,
  detectedModels: [],
  detectError: null,
  clearError: () => set({ error: null }),
  resetDetection: () => {
    detectSeq += 1
    set({ detecting: false, detectedModels: [], detectError: null })
  },
  load: async (options) => {
    const silent = options?.silent ?? false
    if (!silent) set({ loading: true, error: null })
    try {
      const response = await window.api.listModelConfigs()
      set({
        slots: response.slots,
        ...(silent ? {} : { loading: false }),
      })
    } catch (err) {
      const message = stripIpcError(err)
      set(silent ? { error: message } : { loading: false, error: message })
    }
  },
  save: async (input) => {
    set({ savingSlot: input.slot, error: null })
    try {
      const response = await window.api.saveModelConfig(input)
      set({ slots: response.slots, savingSlot: null })
      if (input.slot === 'chat') {
        void useChatStore.getState().hydrateStatus()
      }
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ savingSlot: null, error: message })
      return { ok: false, error: message }
    }
  },
  recheck: async (slot) => {
    set({ checkingSlot: slot, error: null })
    try {
      const response = await window.api.checkModelConfig({ slot })
      set({ slots: response.slots, checkingSlot: null })
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ checkingSlot: null, error: message })
      return { ok: false, error: message }
    }
  },
  detectModels: async (request) => {
    const seq = ++detectSeq
    set({ detecting: true, detectError: null })
    try {
      const response = await window.api.detectProviderModels(request)
      if (seq === detectSeq) {
        set({ detecting: false, detectedModels: response.models, detectError: null })
      }
      return { ok: true, models: response.models }
    } catch (err) {
      const message = stripIpcError(err)
      if (seq === detectSeq) {
        set({ detecting: false, detectedModels: [], detectError: message })
      }
      return { ok: false, error: message }
    }
  },
}))
