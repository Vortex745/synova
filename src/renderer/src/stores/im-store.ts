import { create } from 'zustand'
import type { ImChannel, ImSaveConfigRequest, ImStatusResponse } from '../../../shared/protocol.ts'

interface ImStoreState {
  status: ImStatusResponse | null
  loading: boolean
  saving: boolean
  error: string | null
  subscribed: boolean
  load: () => Promise<void>
  init: () => () => void
  saveConfig: (request: ImSaveConfigRequest) => Promise<boolean>
  startWechatLogin: () => Promise<void>
  submitWechatVerifyCode: (code: string) => Promise<void>
  logoutChannel: (channel: ImChannel) => Promise<void>
  approvePairing: (code: string) => Promise<void>
  rejectPairing: (code: string) => Promise<void>
  removeAllowlistUser: (channel: ImChannel, senderId: string) => Promise<void>
  clearError: () => void
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const useImStore = create<ImStoreState>((set, get) => ({
  status: null,
  loading: false,
  saving: false,
  error: null,
  subscribed: false,

  load: async () => {
    set({ loading: true, error: null })
    try {
      const status = await window.api.getImStatus()
      set({ status, loading: false })
    } catch (err) {
      set({ loading: false, error: messageOf(err) })
    }
  },

  init: () => {
    void get().load()
    if (get().subscribed) return () => {}
    set({ subscribed: true })
    const unsub = window.api.onImState((next) => {
      set({ status: next })
    })
    return () => {
      unsub()
      set({ subscribed: false })
    }
  },

  saveConfig: async (request) => {
    set({ saving: true, error: null })
    try {
      const status = await window.api.saveImConfig(request)
      set({ status, saving: false })
      return true
    } catch (err) {
      set({ saving: false, error: messageOf(err) })
      return false
    }
  },

  startWechatLogin: async () => {
    set({ error: null })
    try {
      const status = await window.api.startWechatLogin()
      set({ status })
    } catch (err) {
      set({ error: messageOf(err) })
    }
  },

  submitWechatVerifyCode: async (code) => {
    set({ error: null })
    try {
      await window.api.submitWechatVerifyCode(code)
    } catch (err) {
      set({ error: messageOf(err) })
    }
  },

  logoutChannel: async (channel) => {
    set({ saving: true, error: null })
    try {
      const status = await window.api.logoutImChannel(channel)
      set({ status, saving: false })
    } catch (err) {
      set({ saving: false, error: messageOf(err) })
    }
  },

  approvePairing: async (code) => {
    set({ saving: true, error: null })
    try {
      const status = await window.api.approveImPairing(code)
      set({ status, saving: false })
    } catch (err) {
      set({ saving: false, error: messageOf(err) })
    }
  },

  rejectPairing: async (code) => {
    set({ saving: true, error: null })
    try {
      const status = await window.api.rejectImPairing(code)
      set({ status, saving: false })
    } catch (err) {
      set({ saving: false, error: messageOf(err) })
    }
  },

  removeAllowlistUser: async (channel, senderId) => {
    set({ saving: true, error: null })
    try {
      const status = await window.api.removeImAllowlistUser(channel, senderId)
      set({ status, saving: false })
    } catch (err) {
      set({ saving: false, error: messageOf(err) })
    }
  },

  clearError: () => set({ error: null }),
}))
