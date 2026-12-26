import { create } from 'zustand'
import { getAdminApi } from '@/lib/admin-api'
import type {
  AdminLogsResponse,
  AdminOverviewResponse,
  AdminTaskRecord,
  RagDocInfo,
  RagGetPassagesResponse,
  RagImportEvent,
  RagImportRecord,
  RagSearchTestOptions,
  RagSearchTestResponse,
} from '../../../shared/protocol'

function errText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

let detailRequestSeq = 0

interface RagState {
  overview: AdminOverviewResponse | null
  docs: RagDocInfo[]
  selectedDocId: string | null
  docDetail: RagGetPassagesResponse | null
  loadingDetail: boolean
  detailError: string | null
  imports: RagImportRecord[]
  lastEvent: RagImportEvent | null
  searchResult: RagSearchTestResponse | null
  searchError: string | null
  searching: boolean
  tasks: AdminTaskRecord[]
  logs: AdminLogsResponse | null
  logsLoading: boolean
  logScope: string
  logLevel: string
  loadError: string | null
  bootstrap: () => void
  refreshAll: () => void
  loadOverview: () => void
  loadDocs: () => void
  selectDoc: (docId: string | null) => void
  removeDoc: (id: string) => void
  loadImports: () => void
  applyImportEvent: (event: RagImportEvent) => void
  searchTest: (query: string, options?: RagSearchTestOptions) => void
  loadTasks: () => void
  loadLogs: (scope?: string, level?: string) => void
  clearLoadError: () => void
}

export const useRagStore = create<RagState>((set, get) => ({
  overview: null,
  docs: [],
  selectedDocId: null,
  docDetail: null,
  loadingDetail: false,
  detailError: null,
  imports: [],
  lastEvent: null,
  searchResult: null,
  searchError: null,
  searching: false,
  tasks: [],
  logs: null,
  logsLoading: false,
  logScope: 'all',
  logLevel: 'all',
  loadError: null,

  bootstrap: () => {
    get().loadOverview()
    get().loadDocs()
    get().loadImports()
  },

  refreshAll: () => {
    get().loadOverview()
    get().loadDocs()
    get().loadImports()
    get().loadTasks()
    get().loadLogs()
  },

  loadOverview: () => {
    void getAdminApi()
      .getOverview()
      .then((overview) => set({ overview, loadError: null }))
      .catch((err: unknown) => set({ loadError: errText(err) }))
  },

  loadDocs: () => {
    void getAdminApi()
      .ragGetDocs()
      .then(({ docs }) => {
        set({ docs, loadError: null })
        const selected = get().selectedDocId
        if (selected && !docs.some((doc) => doc.id === selected)) {
          set({ selectedDocId: null, docDetail: null, detailError: null })
        }
      })
      .catch((err: unknown) => set({ loadError: errText(err) }))
  },

  selectDoc: (docId) => {
    const seq = ++detailRequestSeq
    if (!docId) {
      set({ selectedDocId: null, docDetail: null, loadingDetail: false, detailError: null })
      return
    }
    set({ selectedDocId: docId, loadingDetail: true, detailError: null })
    void getAdminApi()
      .ragGetPassages(docId)
      .then((docDetail) => {
        if (seq !== detailRequestSeq) return
        set({ docDetail, loadingDetail: false })
      })
      .catch((err: unknown) => {
        if (seq !== detailRequestSeq) return
        set({ docDetail: null, loadingDetail: false, detailError: errText(err) })
      })
  },

  removeDoc: (id) => {
    void getAdminApi()
      .ragRemoveDoc(id)
      .then(() => {
        if (get().selectedDocId === id) {
          set({ selectedDocId: null, docDetail: null, detailError: null })
        }
        get().loadDocs()
        get().loadOverview()
      })
      .catch((err: unknown) => set({ loadError: errText(err) }))
  },

  loadImports: () => {
    void getAdminApi()
      .ragGetImports()
      .then(({ imports }) => set({ imports }))
      .catch((err: unknown) => set({ loadError: errText(err) }))
  },

  applyImportEvent: (event) => {
    const prev = get().lastEvent
    set({ lastEvent: event })
    if (event.stage === 'done' || event.stage === 'failed') {
      get().loadDocs()
      get().loadImports()
      get().loadOverview()
    } else if (prev?.jobId !== event.jobId || prev?.stage !== event.stage) {
      get().loadImports()
    }
  },

  searchTest: (query, options) => {
    set({ searching: true, searchResult: null, searchError: null })
    void getAdminApi()
      .ragSearchTest(query, options)
      .then((result) => set({ searching: false, searchResult: result }))
      .catch((err: unknown) => {
        set({ searching: false, searchError: errText(err) })
      })
  },

  loadTasks: () => {
    void getAdminApi()
      .getTasks()
      .then(({ tasks }) => set({ tasks }))
      .catch((err: unknown) => set({ loadError: errText(err) }))
  },

  loadLogs: (scope, level) => {
    const nextScope = scope ?? get().logScope
    const nextLevel = level ?? get().logLevel
    set({ logScope: nextScope, logLevel: nextLevel, logsLoading: true })
    void getAdminApi()
      .getLogs({ scope: nextScope, level: nextLevel })
      .then((logs) => set({ logs, logsLoading: false }))
      .catch((err: unknown) => set({ logsLoading: false, loadError: errText(err) }))
  },

  clearLoadError: () => set({ loadError: null }),
}))
