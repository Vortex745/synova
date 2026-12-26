import { create } from 'zustand'
import { dismissToast, toast, updateToast } from '@/components/motion/toast'
import type {
  MemoryEvent,
  MemoryState,
  MemoryStatus,
  MemoryTopicContent,
  MemoryTopicSummary,
} from '../../../shared/protocol'

let topicRequestSeq = 0
let manualRunActive = false
let manualToastId: number | null = null
let settingsWindowOpen = false

function clearManualToast(): void {
  if (manualToastId !== null) {
    dismissToast(manualToastId)
    manualToastId = null
  }
}

// 长期记忆状态：整理状态（图标动画的信号源）+ MEMORY.md 内容 + 中层专题目录与当前打开专题。
// 事件只推状态迁移，内容变化在 idle/error 时经 getMemoryState 回捞
interface MemoryStore {
  status: MemoryStatus
  content: string
  updatedAt: string | null
  topics: MemoryTopicSummary[]
  activeTopic: MemoryTopicContent | null
  activeTopicName: string | null
  topicLoading: boolean
  topicError: string | null
  pinned: boolean
  pos: { x: number; y: number } | null
  size: { w: number; h: number } | null
  error: string | null
  // 点击图标打开的卡片（钉住的卡片常驻，不受此开关控制）
  cardOpen: boolean
  init: () => void
  applyState: (state: MemoryState) => void
  applyEvent: (event: MemoryEvent) => void
  openTopic: (name: string) => void
  closeTopic: () => void
  setCardOpen: (open: boolean) => void
  setPinned: (pinned: boolean, x?: number, y?: number, w?: number, h?: number) => void
  setPos: (pos: { x: number; y: number }) => void
  setSize: (size: { w: number; h: number }) => void
  setSettingsVisible: (open: boolean) => void
  run: () => void
}

export const useMemoryStore = create<MemoryStore>((set, get) => ({
  status: 'idle',
  content: '',
  updatedAt: null,
  topics: [],
  activeTopic: null,
  activeTopicName: null,
  topicLoading: false,
  topicError: null,
  pinned: false,
  pos: null,
  size: null,
  error: null,
  cardOpen: false,
  init: () => {
    void window.api
      .getMemoryState()
      .then(get().applyState)
      .catch(() => {})
  },
  applyState: (state) => {
    const prevName = get().activeTopic?.name ?? null
    const stillExists = prevName !== null && state.topics.some((topic) => topic.name === prevName)
    if (manualRunActive && state.status !== 'summarizing') {
      manualRunActive = false
      if (manualToastId !== null) {
        const id = manualToastId
        manualToastId = null
        if (state.status === 'error') {
          updateToast(id, state.error ? `记忆整理失败：${state.error}` : '记忆整理失败', {
            kind: 'result',
            tone: 'error',
            durationMs: 5000,
            sheen: false,
            action: { label: '重试', testId: 'memory-retry-toast', onClick: () => get().run() },
          })
        } else {
          updateToast(id, '记忆已更新', {
            kind: 'result',
            tone: 'success',
            durationMs: 3000,
            sheen: true,
          })
        }
      }
    }
    set({
      status: state.status,
      content: state.content,
      updatedAt: state.updatedAt,
      topics: state.topics,
      pinned: state.pinned,
      pos: state.pos ?? null,
      size: state.size ?? null,
      error: state.error ?? null,
      ...(prevName !== null && !stillExists
        ? { activeTopic: null, activeTopicName: null, topicLoading: false, topicError: null }
        : {}),
    })
    if (prevName !== null && stillExists) {
      const seq = ++topicRequestSeq
      void window.api
        .readMemoryTopic(prevName)
        .then((topic) => {
          if (seq === topicRequestSeq && get().activeTopic?.name === prevName) {
            set({ activeTopic: topic, topicError: null })
          }
        })
        .catch(() => {
          if (seq === topicRequestSeq && get().activeTopic?.name === prevName) {
            set({ activeTopic: null, activeTopicName: null, topicLoading: false, topicError: null })
          }
        })
    }
  },
  applyEvent: (event) => {
    set({ status: event.status })
    if (event.status === 'summarizing') return
    // 终态回捞全量状态（内容在成功后变了；失败时拿 error 文案）
    void window.api
      .getMemoryState()
      .then(get().applyState)
      .catch(() => {})
  },
  openTopic: (name) => {
    const seq = ++topicRequestSeq
    set({ activeTopic: null, activeTopicName: name, topicLoading: true, topicError: null })
    void window.api
      .readMemoryTopic(name)
      .then((topic) => {
        if (seq !== topicRequestSeq) return
        set({ activeTopic: topic, activeTopicName: topic.name, topicLoading: false, topicError: null })
      })
      .catch((err) => {
        if (seq !== topicRequestSeq) return
        set({
          activeTopic: null,
          topicLoading: false,
          topicError: err instanceof Error ? err.message : '读取专题失败',
        })
      })
  },
  closeTopic: () => {
    topicRequestSeq += 1
    set({ activeTopic: null, activeTopicName: null, topicLoading: false, topicError: null })
  },
  setCardOpen: (open) => set({ cardOpen: open }),
  setPinned: (pinned, x, y, w, h) => {
    set(
      x !== undefined && y !== undefined && w !== undefined && h !== undefined
        ? { pinned, pos: { x, y }, size: { w, h } }
        : { pinned }
    )
    void window.api.setMemoryPinned(pinned, x, y, w, h).catch(() => {})
  },
  setPos: (pos) => set({ pos }),
  setSize: (size) => set({ size }),
  setSettingsVisible: (open) => {
    settingsWindowOpen = open
    if (open) {
      clearManualToast()
      return
    }
    if (manualRunActive && get().status === 'summarizing' && manualToastId === null) {
      manualToastId = toast('正在整理记忆…', { kind: 'progress' })
    }
  },
  run: () => {
    manualRunActive = true
    if (!settingsWindowOpen && manualToastId === null) {
      manualToastId = toast('正在整理记忆…', { kind: 'progress' })
    }
    void window.api
      .runMemory()
      .then(get().applyState)
      .catch((err: unknown) => {
        manualRunActive = false
        const message = err instanceof Error ? err.message : '记忆整理失败'
        set({ error: message })
        if (manualToastId !== null) {
          const id = manualToastId
          manualToastId = null
          updateToast(id, `记忆整理失败：${message}`, {
            kind: 'result',
            tone: 'error',
            durationMs: 5000,
            sheen: false,
            action: { label: '重试', testId: 'memory-retry-toast', onClick: () => get().run() },
          })
        }
      })
  },
}))
