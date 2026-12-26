import { create } from 'zustand'
import type { ChatPdfAttachment, RagImportEvent } from '../../../shared/protocol'

export type SessionUploadStatus = 'uploading' | 'done' | 'failed'

export interface SessionUploadItem {
  jobId: string
  sessionId: string
  fileName: string
  status: SessionUploadStatus
  stage: string
  progress: number
  pageDone?: number
  pageCount?: number
  docId?: string
  docStatus?: 'ok' | 'needs-review' | 'unverified'
  error?: string
  file?: File
  trigger: 'pick' | 'drop'
}

export const IMPORT_STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  parsing: '解析中',
  extracting: '识别中',
  chunking: '切分中',
  indexing: '索引中',
  judging: '审查中',
}

export const FALLBACK_SESSION_ID = '__pending__'

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export function computeStageProgress(event: Pick<RagImportEvent, 'stage' | 'pageDone' | 'pageCount'>): number {
  switch (event.stage) {
    case 'queued':
      return 0.06
    case 'parsing':
      return 0.14
    case 'extracting': {
      if (typeof event.pageCount === 'number' && event.pageCount > 0) {
        const done = typeof event.pageDone === 'number' ? Math.max(0, Math.min(event.pageDone, event.pageCount)) : 0
        return 0.18 + 0.54 * (done / event.pageCount)
      }
      return 0.2
    }
    case 'chunking':
      return 0.78
    case 'indexing':
      return 0.88
    case 'judging':
      return 0.95
    case 'done':
      return 1
    default:
      return 0.14
  }
}

export function formatUploadStageLabel(
  item: Pick<SessionUploadItem, 'status' | 'stage' | 'pageDone' | 'pageCount' | 'docStatus' | 'error'>
): string {
  if (item.status === 'failed') return item.error || '导入失败'
  if (item.status === 'done') {
    const pages = item.pageCount && item.pageCount > 0 ? `${item.pageCount} 页` : 'PDF'
    return item.docStatus === 'needs-review' ? `${pages} · 需复核` : `${pages} · 已就绪`
  }
  const label = IMPORT_STAGE_LABELS[item.stage] ?? item.stage
  if (item.stage === 'extracting' && typeof item.pageCount === 'number' && item.pageCount > 0) {
    return `${label} ${item.pageDone ?? 0}/${item.pageCount}`
  }
  return label
}

function normalizeDocStatus(status: string | undefined): ChatPdfAttachment['status'] {
  if (status === 'needs-review' || status === 'unverified' || status === 'ok') return status
  return 'ok'
}

// 缓存先于 invoke 返回到达的事件（极快失败或同步假导入），以及用户已主动删除的 jobId，防止卡片复活或状态倒退
const earlyEventsByJobId = new Map<string, RagImportEvent>()
const dismissedJobIds = new Set<string>()
const GUARD_CAP = 64

function rememberDismissed(jobId: string): void {
  if (!jobId) return
  dismissedJobIds.add(jobId)
  earlyEventsByJobId.delete(jobId)
  if (dismissedJobIds.size > GUARD_CAP) {
    const oldest = dismissedJobIds.values().next().value
    if (oldest !== undefined) dismissedJobIds.delete(oldest)
  }
}

function rememberEarlyEvent(event: RagImportEvent): void {
  if (!event.jobId || dismissedJobIds.has(event.jobId)) return
  earlyEventsByJobId.set(event.jobId, event)
  if (earlyEventsByJobId.size > GUARD_CAP) {
    const oldest = earlyEventsByJobId.keys().next().value
    if (oldest !== undefined) earlyEventsByJobId.delete(oldest)
  }
}

export function resetUploadGuardsForTest(): void {
  earlyEventsByJobId.clear()
  dismissedJobIds.clear()
}

function applyEventToItem(item: SessionUploadItem, event: RagImportEvent): SessionUploadItem {
  if (event.stage === 'done') {
    return {
      ...item,
      fileName: event.fileName ?? item.fileName,
      status: 'done',
      stage: 'done',
      progress: 1,
      docId: event.docId ?? item.docId,
      pageCount: event.pageCount ?? item.pageCount,
      docStatus: normalizeDocStatus(event.status),
      error: undefined,
    }
  }
  if (event.stage === 'failed') {
    return {
      ...item,
      fileName: event.fileName ?? item.fileName,
      status: 'failed',
      stage: 'failed',
      error: event.message ?? '未知错误',
    }
  }
  const nextProgress = Math.max(item.progress, computeStageProgress(event))
  return {
    ...item,
    fileName: event.fileName ?? item.fileName,
    status: 'uploading',
    stage: event.stage,
    progress: nextProgress,
    pageDone: event.pageDone ?? item.pageDone,
    pageCount: event.pageCount ?? item.pageCount,
    error: undefined,
  }
}

function resolveSessionKey(sessionId: string | null | undefined): string {
  return sessionId && sessionId.trim().length > 0 ? sessionId : FALLBACK_SESSION_ID
}

const EMPTY_ITEMS: SessionUploadItem[] = []

export function selectSessionUploads(state: KnowledgeUploadState, sessionId: string | null): SessionUploadItem[] {
  const key = resolveSessionKey(sessionId)
  return state.uploadsBySessionId[key] ?? EMPTY_ITEMS
}

export function selectSessionHasUploading(state: KnowledgeUploadState, sessionId: string | null): boolean {
  const items = selectSessionUploads(state, sessionId)
  return items.some((item) => item.status === 'uploading')
}

export function selectSessionValidationError(state: KnowledgeUploadState, sessionId: string | null): string | null {
  const key = resolveSessionKey(sessionId)
  return state.validationErrorBySessionId[key] ?? null
}

interface KnowledgeUploadState {
  uploadsBySessionId: Record<string, SessionUploadItem[]>
  validationErrorBySessionId: Record<string, string | null>
  pickPdf: (sessionId: string | null) => void
  registerPickedPdf: (sessionId: string | null, jobId: string, fileName: string) => void
  dropFiles: (sessionId: string | null, files: FileList) => void
  removeItem: (sessionId: string | null, jobId: string) => void
  retryItem: (sessionId: string | null, jobId: string) => void
  takeReadyAttachments: (sessionId: string | null) => ChatPdfAttachment[]
  bindPendingSession: (sessionId: string) => void
  clearSession: (sessionId: string) => void
  clearValidationError: (sessionId: string | null) => void
  applyImportEvent: (event: RagImportEvent) => void
}

export const useKnowledgeUploadStore = create<KnowledgeUploadState>((set, get) => {
  const upsertItem = (sessionKey: string, item: SessionUploadItem): void => {
    set((state) => {
      const list = state.uploadsBySessionId[sessionKey] ?? []
      const idx = list.findIndex((entry) => entry.jobId === item.jobId)
      const nextList = idx >= 0 ? list.map((entry, i) => (i === idx ? item : entry)) : [...list, item]
      return {
        uploadsBySessionId: { ...state.uploadsBySessionId, [sessionKey]: nextList },
        validationErrorBySessionId: { ...state.validationErrorBySessionId, [sessionKey]: null },
      }
    })
  }

  const recordInvokeFailure = (
    sessionKey: string,
    fileName: string,
    error: string,
    trigger: 'pick' | 'drop',
    file?: File
  ): void => {
    const failedItem: SessionUploadItem = {
      jobId: `failed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionId: sessionKey,
      fileName,
      status: 'failed',
      stage: 'failed',
      progress: 0,
      error,
      file,
      trigger,
    }
    upsertItem(sessionKey, failedItem)
  }

  const registerStartedJob = (
    sessionKey: string,
    jobId: string,
    fileName: string,
    trigger: 'pick' | 'drop',
    file?: File
  ): void => {
    if (!jobId || dismissedJobIds.has(jobId)) return
    const existing = (get().uploadsBySessionId[sessionKey] ?? []).find((entry) => entry.jobId === jobId)
    let item: SessionUploadItem = existing
      ? { ...existing, fileName: fileName || existing.fileName, file: file ?? existing.file, trigger }
      : {
          jobId,
          sessionId: sessionKey,
          fileName,
          status: 'uploading',
          stage: 'parsing',
          progress: computeStageProgress({ stage: 'parsing' }),
          file,
          trigger,
        }
    const early = earlyEventsByJobId.get(jobId)
    if (early) {
      earlyEventsByJobId.delete(jobId)
      item = applyEventToItem(item, early)
    }
    upsertItem(sessionKey, item)
  }

  const importDroppedFile = (sessionKey: string, file: File): void => {
    const ipcSessionId = sessionKey === FALLBACK_SESSION_ID ? undefined : sessionKey
    void window.api
      .importKnowledgePdfPath(file, ipcSessionId)
      .then((res) => {
        if (!res.jobId) return
        registerStartedJob(sessionKey, res.jobId, res.fileName ?? file.name, 'drop', file)
      })
      .catch((err: unknown) => {
        recordInvokeFailure(sessionKey, file.name, cleanError(err), 'drop', file)
      })
  }

  return {
    uploadsBySessionId: {},
    validationErrorBySessionId: {},
    pickPdf: (sessionId) => {
      const sessionKey = resolveSessionKey(sessionId)
      const ipcSessionId = sessionKey === FALLBACK_SESSION_ID ? undefined : sessionKey
      void window.api
        .pickKnowledgePdf(ipcSessionId)
        .then((res) => {
          if (!res.jobId) return
          registerStartedJob(sessionKey, res.jobId, res.fileName ?? 'PDF 文档', 'pick')
        })
        .catch((err: unknown) => {
          recordInvokeFailure(sessionKey, 'PDF 文档', cleanError(err), 'pick')
        })
    },
    registerPickedPdf: (sessionId, jobId, fileName) => {
      const sessionKey = resolveSessionKey(sessionId)
      registerStartedJob(sessionKey, jobId, fileName || 'PDF 文档', 'pick')
    },
    dropFiles: (sessionId, files) => {
      const sessionKey = resolveSessionKey(sessionId)
      const first = files[0]
      if (!first) return
      if (!/\.pdf$/i.test(first.name)) {
        set((state) => ({
          validationErrorBySessionId: {
            ...state.validationErrorBySessionId,
            [sessionKey]: '仅支持上传 PDF 文件',
          },
        }))
        return
      }
      importDroppedFile(sessionKey, first)
    },
    removeItem: (sessionId, jobId) => {
      const sessionKey = resolveSessionKey(sessionId)
      const target = (get().uploadsBySessionId[sessionKey] ?? []).find((item) => item.jobId === jobId)
      rememberDismissed(jobId)
      if (jobId && !jobId.startsWith('failed-')) {
        void window.api
          .discardTemporaryPdf?.({ jobId, ...(target?.docId ? { docId: target.docId } : {}) })
          ?.catch(() => {})
      }
      set((state) => {
        const list = state.uploadsBySessionId[sessionKey]
        if (!list) return state
        const next = list.filter((item) => item.jobId !== jobId)
        const nextMap = { ...state.uploadsBySessionId }
        if (next.length === 0) delete nextMap[sessionKey]
        else nextMap[sessionKey] = next
        return { uploadsBySessionId: nextMap }
      })
    },
    retryItem: (sessionId, jobId) => {
      const sessionKey = resolveSessionKey(sessionId)
      const target = (get().uploadsBySessionId[sessionKey] ?? []).find((item) => item.jobId === jobId)
      get().removeItem(sessionId, jobId)
      if (target?.trigger === 'drop' && target.file) {
        importDroppedFile(sessionKey, target.file)
        return
      }
      get().pickPdf(sessionId)
    },
    takeReadyAttachments: (sessionId) => {
      const sessionKey = resolveSessionKey(sessionId)
      const list = get().uploadsBySessionId[sessionKey] ?? []
      const ready: ChatPdfAttachment[] = []
      const remaining: SessionUploadItem[] = []
      for (const item of list) {
        if (item.status === 'done' && item.docId) {
          ready.push({
            docId: item.docId,
            fileName: item.fileName,
            pageCount: item.pageCount ?? 0,
            ...(item.docStatus ? { status: item.docStatus } : {}),
          })
        } else {
          remaining.push(item)
        }
      }
      if (ready.length > 0) {
        set((state) => {
          const nextMap = { ...state.uploadsBySessionId }
          if (remaining.length === 0) delete nextMap[sessionKey]
          else nextMap[sessionKey] = remaining
          return { uploadsBySessionId: nextMap }
        })
      }
      return ready
    },
    bindPendingSession: (sessionId) => {
      if (!sessionId) return
      set((state) => {
        const pending = state.uploadsBySessionId[FALLBACK_SESSION_ID]
        const pendingError = state.validationErrorBySessionId[FALLBACK_SESSION_ID]
        if (!pending && !pendingError) return state
        const nextUploads = { ...state.uploadsBySessionId }
        if (pending && pending.length > 0) {
          delete nextUploads[FALLBACK_SESSION_ID]
          const existing = nextUploads[sessionId] ?? []
          const seen = new Set(existing.map((item) => item.jobId))
          const migrated = pending.filter((item) => !seen.has(item.jobId)).map((item) => ({ ...item, sessionId }))
          nextUploads[sessionId] = [...existing, ...migrated]
        }
        const nextErrors = { ...state.validationErrorBySessionId }
        if (pendingError) {
          delete nextErrors[FALLBACK_SESSION_ID]
          if (!nextErrors[sessionId]) nextErrors[sessionId] = pendingError
        }
        return { uploadsBySessionId: nextUploads, validationErrorBySessionId: nextErrors }
      })
    },
    clearSession: (sessionId) => {
      const list = get().uploadsBySessionId[sessionId]
      if (list) {
        for (const item of list) {
          rememberDismissed(item.jobId)
          if (item.jobId && !item.jobId.startsWith('failed-')) {
            void window.api
              .discardTemporaryPdf?.({ jobId: item.jobId, ...(item.docId ? { docId: item.docId } : {}) })
              ?.catch(() => {})
          }
        }
      }
      set((state) => {
        const nextUploads = { ...state.uploadsBySessionId }
        delete nextUploads[sessionId]
        const nextErrors = { ...state.validationErrorBySessionId }
        delete nextErrors[sessionId]
        return { uploadsBySessionId: nextUploads, validationErrorBySessionId: nextErrors }
      })
    },
    clearValidationError: (sessionId) => {
      const sessionKey = resolveSessionKey(sessionId)
      set((state) => ({
        validationErrorBySessionId: { ...state.validationErrorBySessionId, [sessionKey]: null },
      }))
    },
    applyImportEvent: (event) => {
      if (!event.jobId) return
      if (dismissedJobIds.has(event.jobId)) {
        if (event.stage === 'done' && event.docId) {
          void window.api.discardTemporaryPdf?.({ jobId: event.jobId, docId: event.docId })?.catch(() => {})
        }
        return
      }
      const state = get()

      // 先在已有会话列表里按 jobId 精确匹配；若事件早于 invoke 返回，按 event.sessionId 落位或暂存
      let matchedSessionKey: string | null = null
      let matchedItem: SessionUploadItem | null = null
      for (const [key, items] of Object.entries(state.uploadsBySessionId)) {
        const found = items.find((item) => item.jobId === event.jobId)
        if (found) {
          matchedSessionKey = key
          matchedItem = found
          break
        }
      }

      if (matchedSessionKey && matchedItem) {
        upsertItem(matchedSessionKey, applyEventToItem(matchedItem, event))
        return
      }

      if (event.sessionId) {
        const base: SessionUploadItem = {
          jobId: event.jobId,
          sessionId: event.sessionId,
          fileName: event.fileName ?? 'PDF 文档',
          status: 'uploading',
          stage: event.stage,
          progress: computeStageProgress(event),
          trigger: 'pick',
        }
        upsertItem(event.sessionId, applyEventToItem(base, event))
        return
      }

      rememberEarlyEvent(event)
    },
  }
})
