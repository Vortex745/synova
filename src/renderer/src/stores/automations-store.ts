import { create } from 'zustand'
import type {
  AutomationPushTarget,
  AutomationRuleView,
  AutomationRunView,
  AutomationSaveInput,
  AutomationsStateResponse,
  ChatSessionSummary,
} from '../../../shared/protocol.ts'

function stripIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

interface AutomationsStore {
  rules: AutomationRuleView[]
  runs: AutomationRunView[]
  unreadCount: number
  pushTargets: AutomationPushTarget[]
  activeRuleCount: number
  sessions: ChatSessionSummary[]
  sessionsLoaded: boolean
  sessionsVersion: number
  loaded: boolean
  loading: boolean
  saving: boolean
  runningRuleIds: Record<string, boolean>
  error: string | null
  subscribed: boolean
  load: (opts?: { silent?: boolean }) => Promise<void>
  loadSessions: () => Promise<void>
  init: () => () => void
  saveRule: (input: AutomationSaveInput) => Promise<boolean>
  deleteRule: (id: string) => Promise<boolean>
  toggleRule: (id: string, enabled: boolean) => Promise<boolean>
  runNow: (id: string) => Promise<boolean>
  markRunRead: (runId: string) => Promise<boolean>
  markAllRead: () => Promise<boolean>
  archiveRun: (runId: string, archived: boolean) => Promise<boolean>
  openSession: (runId: string) => Promise<string | null>
  clearError: () => void
}

function snapshotOf(state: AutomationsStateResponse) {
  return {
    rules: state.rules,
    runs: state.runs,
    unreadCount: state.unreadCount,
    pushTargets: state.pushTargets,
    activeRuleCount: state.activeRuleCount,
    loaded: true,
  }
}

function omitKey(record: Record<string, boolean>, key: string): Record<string, boolean> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

export const useAutomationsStore = create<AutomationsStore>((set, get) => ({
  rules: [],
  runs: [],
  unreadCount: 0,
  pushTargets: [],
  activeRuleCount: 0,
  sessions: [],
  sessionsLoaded: false,
  sessionsVersion: 0,
  loaded: false,
  loading: false,
  saving: false,
  runningRuleIds: {},
  error: null,
  subscribed: false,

  clearError: () => set({ error: null }),

  loadSessions: async () => {
    if (typeof window === 'undefined' || typeof window.api?.listChatSessions !== 'function') return
    try {
      const response = await window.api.listChatSessions()
      set({ sessions: response.sessions, sessionsLoaded: true })
    } catch {
      // 忽略拉取失败，保留已有快照
    }
  },

  load: async (opts) => {
    const silent = opts?.silent ?? false
    if (!silent) set({ loading: true, error: null })
    try {
      const next = await window.api.listAutomations()
      set({ ...snapshotOf(next), ...(silent ? {} : { loading: false }) })
      void get().loadSessions()
    } catch (err) {
      const message = stripIpcError(err)
      set(silent ? { error: message } : { loading: false, error: message })
    }
  },

  init: () => {
    void get().load({ silent: false })
    if (get().subscribed) return () => {}
    set({ subscribed: true })
    const unsub = window.api.onAutomationsState((next) => {
      set(snapshotOf(next))
      void get().loadSessions()
    })
    return () => {
      unsub()
      set({ subscribed: false })
    }
  },

  saveRule: async (input) => {
    set({ saving: true, error: null })
    try {
      const next = await window.api.saveAutomation(input)
      set((state) => ({
        ...snapshotOf(next),
        saving: false,
        sessionsVersion: state.sessionsVersion + 1,
      }))
      void get().loadSessions()
      return true
    } catch (err) {
      set({ saving: false, error: stripIpcError(err) })
      return false
    }
  },

  deleteRule: async (id) => {
    set({ error: null })
    try {
      const next = await window.api.deleteAutomation(id)
      set(snapshotOf(next))
      return true
    } catch (err) {
      set({ error: stripIpcError(err) })
      return false
    }
  },

  toggleRule: async (id, enabled) => {
    set({ error: null })
    try {
      const next = await window.api.toggleAutomation(id, enabled)
      set(snapshotOf(next))
      return true
    } catch (err) {
      set({ error: stripIpcError(err) })
      return false
    }
  },

  runNow: async (id) => {
    set((state) => ({
      runningRuleIds: { ...state.runningRuleIds, [id]: true },
      error: null,
    }))
    try {
      const next = await window.api.runAutomationNow(id)
      set((state) => ({
        ...snapshotOf(next),
        runningRuleIds: omitKey(state.runningRuleIds, id),
      }))
      return true
    } catch (err) {
      set((state) => ({
        runningRuleIds: omitKey(state.runningRuleIds, id),
        error: stripIpcError(err),
      }))
      return false
    }
  },

  markRunRead: async (runId) => {
    set({ error: null })
    try {
      const next = await window.api.markAutomationRunRead(runId)
      set(snapshotOf(next))
      return true
    } catch (err) {
      set({ error: stripIpcError(err) })
      return false
    }
  },

  markAllRead: async () => {
    set({ error: null })
    try {
      const next = await window.api.markAllAutomationRunsRead()
      set(snapshotOf(next))
      return true
    } catch (err) {
      set({ error: stripIpcError(err) })
      return false
    }
  },

  archiveRun: async (runId, archived) => {
    set({ error: null })
    try {
      const next = await window.api.archiveAutomationRun(runId, archived)
      set(snapshotOf(next))
      return true
    } catch (err) {
      set({ error: stripIpcError(err) })
      return false
    }
  },

  openSession: async (runId) => {
    set({ error: null })
    try {
      const response = await window.api.openAutomationSession(runId)
      return response.sessionId
    } catch (err) {
      set({ error: stripIpcError(err) })
      return null
    }
  },
}))
