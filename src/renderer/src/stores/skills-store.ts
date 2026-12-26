import { create } from 'zustand'
import type { SkillCardView, SkillDetailView, SkillsImportResponse } from '../../../shared/protocol'

function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export type SkillsToggleActionResult = { ok: true; appliedImmediately: boolean } | { ok: false; error: string }

export type SkillsImportActionResult = ({ ok: true } & SkillsImportResponse) | { ok: false; error: string }

export type SkillsPickActionResult =
  | { ok: true; canceled: true }
  | { ok: true; canceled: false; sourcePath: string }
  | { ok: false; error: string }

interface SkillsStore {
  skills: SkillCardView[]
  globalDir: string
  globalDirExists: boolean
  importedDir: string
  diagnostics: string[]
  loaded: boolean
  loading: boolean
  busyId: string | null
  importing: boolean
  error: string | null
  detail: SkillDetailView | null
  detailLoading: boolean
  detailError: string | null
  detailCacheById: Record<string, SkillDetailView>
  load: (options?: { silent?: boolean }) => Promise<void>
  toggle: (id: string, enabled: boolean) => Promise<SkillsToggleActionResult>
  openDetail: (id: string) => Promise<void>
  loadDetailCached: (id: string) => Promise<SkillDetailView>
  closeDetail: () => void
  pickImport: (mode: 'folder' | 'file') => Promise<SkillsPickActionResult>
  importPath: (sourcePath: string, overwrite?: boolean) => Promise<SkillsImportActionResult>
  remove: (id: string) => Promise<SkillsToggleActionResult>
  clearError: () => void
}

let detailCacheVersion = 0

export const useSkillsStore = create<SkillsStore>((set, get) => ({
  skills: [],
  globalDir: '',
  globalDirExists: false,
  importedDir: '',
  diagnostics: [],
  loaded: false,
  loading: false,
  busyId: null,
  importing: false,
  error: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  detailCacheById: {},
  clearError: () => set({ error: null }),
  load: async (options) => {
    const silent = options?.silent ?? false
    if (!silent) set({ loading: true, error: null })
    try {
      const response = await window.api.listSkills()
      detailCacheVersion += 1
      set({
        skills: response.skills,
        globalDir: response.globalDir,
        globalDirExists: response.globalDirExists,
        importedDir: response.importedDir,
        diagnostics: response.diagnostics,
        loaded: true,
        detailCacheById: {},
        ...(silent ? {} : { loading: false }),
      })
    } catch (err) {
      const message = stripIpcError(err)
      set(silent ? { error: message } : { loading: false, error: message })
    }
  },
  toggle: async (id, enabled) => {
    set({ busyId: id, error: null })
    try {
      const response = await window.api.toggleSkill({ id, enabled })
      set({ skills: response.skills, busyId: null })
      return { ok: true, appliedImmediately: response.appliedImmediately }
    } catch (err) {
      const message = stripIpcError(err)
      set({ busyId: null, error: message })
      return { ok: false, error: message }
    }
  },
  openDetail: async (id) => {
    set({ detail: null, detailLoading: true, detailError: null })
    try {
      const detail = await window.api.readSkillDetail(id)
      set({ detail, detailLoading: false })
    } catch (err) {
      set({ detailLoading: false, detailError: stripIpcError(err) })
    }
  },
  loadDetailCached: async (id) => {
    const cached = get().detailCacheById[id]
    if (cached) return cached
    const version = detailCacheVersion
    const detail = await window.api.readSkillDetail(id)
    if (version === detailCacheVersion) {
      set((state) => ({
        detailCacheById: { ...state.detailCacheById, [id]: detail },
      }))
    }
    return detail
  },
  closeDetail: () => set({ detail: null, detailLoading: false, detailError: null }),
  pickImport: async (mode) => {
    try {
      const response = await window.api.pickSkillImport(mode)
      if (response.canceled || !response.sourcePath) {
        return { ok: true, canceled: true }
      }
      return { ok: true, canceled: false, sourcePath: response.sourcePath }
    } catch (err) {
      const message = stripIpcError(err)
      set({ error: message })
      return { ok: false, error: message }
    }
  },
  importPath: async (sourcePath, overwrite = false) => {
    set({ importing: true, error: null })
    try {
      const response = await window.api.importSkill({ sourcePath, overwrite })
      if (response.status === 'imported' && response.skills) {
        detailCacheVersion += 1
        set({ skills: response.skills, importing: false, detailCacheById: {} })
      } else {
        set({ importing: false })
      }
      return { ok: true, ...response }
    } catch (err) {
      const message = stripIpcError(err)
      set({ importing: false, error: message })
      return { ok: false, error: message }
    }
  },
  remove: async (id) => {
    set({ busyId: id, error: null })
    try {
      const response = await window.api.deleteSkill(id)
      detailCacheVersion += 1
      set((state) => ({
        skills: response.skills,
        busyId: null,
        detailCacheById: {},
        ...(state.detail?.id === id ? { detail: null, detailError: null } : {}),
      }))
      return { ok: true, appliedImmediately: response.appliedImmediately }
    } catch (err) {
      const message = stripIpcError(err)
      set({ busyId: null, error: message })
      return { ok: false, error: message }
    }
  },
}))
