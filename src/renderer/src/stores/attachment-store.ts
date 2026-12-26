import { create } from 'zustand'
import {
  CHAT_IMAGE_MIME_TYPES,
  CHAT_LARGE_PASTE_CHAR_THRESHOLD,
  CHAT_LARGE_PASTE_LINE_THRESHOLD,
  CHAT_LARGE_PASTE_MAX_CHARS,
  CHAT_TEXT_FILE_MAX_PER_MESSAGE,
  DEFAULT_CHAT_INPUT_CAPABILITIES,
  type ChatImageAttachment,
  type ChatInputCapabilities,
  type ChatTextFileAttachment,
  type StagedImagePreview,
} from '../../../shared/protocol.ts'

export const FALLBACK_SESSION_ID = '__pending__'
export const CHAT_LARGE_PASTE_MAX_PER_MESSAGE = 5

const PREVIEW_MAX_CHARS = 60

const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const SUPPORTED_IMAGE_MIMES = new Set<string>(CHAT_IMAGE_MIME_TYPES)

const SUPPORTED_TEXT_FILE_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.env',
  '.csv',
  '.tsv',
  '.log',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.sql',
  '.graphql',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.lua',
  '.r',
  '.vue',
  '.svelte',
  '.dockerfile',
  '.gitignore',
  '.editorconfig',
])

const SUPPORTED_TEXT_FILE_BASENAMES = new Set(['dockerfile', 'makefile', 'readme', 'license', 'changelog'])

export interface StagedPasteItem {
  id: string
  charCount: number
  lineCount: number
  preview: string
  content: string
}

export interface SessionRichAttachments {
  images: StagedImagePreview[]
  textFiles: ChatTextFileAttachment[]
  pastes: StagedPasteItem[]
}

export interface ConsumedRichAttachments {
  imageIds: string[]
  images: ChatImageAttachment[]
  textFiles: ChatTextFileAttachment[]
  pastes: StagedPasteItem[]
}

export type ClientFileKind = 'pdf' | 'image' | 'text-file' | 'unsupported'

function createLocalId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

async function fileToDataUrl(file: File, mimeType: string): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.addEventListener(
        'load',
        () => {
          if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
            resolve(reader.result)
          } else {
            reject(new Error('Failed to read image data URL'))
          }
        },
        { once: true }
      )
      reader.addEventListener('error', () => reject(reader.error ?? new Error('Failed to read image')), { once: true })
      reader.readAsDataURL(file)
    })
  }
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  const resolvedMime = file.type || mimeType
  return `data:${resolvedMime};base64,${btoa(binary)}`
}

async function withFallbackFullDataUrl(preview: StagedImagePreview, file: File): Promise<StagedImagePreview> {
  if (preview.dataUrl) return preview
  try {
    const dataUrl = await fileToDataUrl(file, preview.mimeType)
    return { ...preview, dataUrl }
  } catch {
    return preview
  }
}

function resolveSessionKey(sessionId: string | null | undefined): string {
  return sessionId && sessionId.trim().length > 0 ? sessionId : FALLBACK_SESSION_ID
}

function formatUnsupportedImageError(capabilities: ChatInputCapabilities): string {
  const modelName = capabilities.modelName?.trim()
  const modelLabel = modelName ? `（${modelName}）` : ''
  return `当前模型${modelLabel}不支持图片输入，请在「设置 → 模型」中开启图片识别或更换支持视觉的模型`
}

export function shouldFoldLargePaste(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (normalized.length > CHAT_LARGE_PASTE_CHAR_THRESHOLD) return true
  const lineCount = normalized.length === 0 ? 0 : normalized.split('\n').length
  return lineCount > CHAT_LARGE_PASTE_LINE_THRESHOLD
}

export function buildPasteItem(text: string): StagedPasteItem {
  const normalized = text.replace(/\r\n?/g, '\n')
  const content =
    normalized.length > CHAT_LARGE_PASTE_MAX_CHARS ? normalized.slice(0, CHAT_LARGE_PASTE_MAX_CHARS) : normalized
  const lines = content.length === 0 ? [] : content.split('\n')
  const firstNonEmpty = lines.find((line) => line.trim().length > 0)?.trim() ?? ''
  const preview = firstNonEmpty.slice(0, PREVIEW_MAX_CHARS)

  return {
    id: createLocalId('paste'),
    charCount: content.length,
    lineCount: lines.length,
    preview,
    content,
  }
}

export function composeTextWithPastes(draftText: string, pastes: readonly StagedPasteItem[]): string {
  if (pastes.length === 0) return draftText
  const pastedBlock = pastes.map((item) => item.content).join('\n\n')
  return draftText.trim().length > 0 ? `${draftText}\n\n${pastedBlock}` : pastedBlock
}

export function formatByteSize(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (safeBytes < 1024) return `${Math.round(safeBytes)} B`
  if (safeBytes < 1024 * 1024) return `${(safeBytes / 1024).toFixed(1)} KB`
  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`
}

export function classifyClientFile(file: Pick<File, 'name' | 'type'>): ClientFileKind {
  const base = file.name.trim().split(/[/\\]/).pop()?.toLowerCase() ?? ''
  const dotIdx = base.lastIndexOf('.')
  const ext = dotIdx > 0 ? base.slice(dotIdx) : ''
  const mime = (file.type ?? '').trim().toLowerCase()

  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf'
  if (SUPPORTED_IMAGE_EXTENSIONS.has(ext) || SUPPORTED_IMAGE_MIMES.has(mime)) return 'image'
  if (
    SUPPORTED_TEXT_FILE_EXTENSIONS.has(ext) ||
    SUPPORTED_TEXT_FILE_BASENAMES.has(base) ||
    SUPPORTED_TEXT_FILE_EXTENSIONS.has(base)
  ) {
    return 'text-file'
  }
  if (!ext && mime.startsWith('text/')) return 'text-file'
  return 'unsupported'
}

const EMPTY_ATTACHMENTS: SessionRichAttachments = {
  images: [],
  textFiles: [],
  pastes: [],
}

export function selectSessionRichAttachments(state: AttachmentState, sessionId: string | null): SessionRichAttachments {
  const key = resolveSessionKey(sessionId)
  return state.attachmentsBySessionId[key] ?? EMPTY_ATTACHMENTS
}

export function selectSessionHasRichAttachments(state: AttachmentState, sessionId: string | null): boolean {
  const bucket = selectSessionRichAttachments(state, sessionId)
  return bucket.images.length > 0 || bucket.textFiles.length > 0 || bucket.pastes.length > 0
}

export function selectSessionAttachmentError(state: AttachmentState, sessionId: string | null): string | null {
  const key = resolveSessionKey(sessionId)
  return state.errorBySessionId[key] ?? null
}

function isBucketEmpty(bucket: SessionRichAttachments): boolean {
  return bucket.images.length === 0 && bucket.textFiles.length === 0 && bucket.pastes.length === 0
}

function dedupeById<T extends { id: string }>(existing: readonly T[], incoming: readonly T[]): T[] {
  const seen = new Set(existing.map((item) => item.id))
  const merged = [...existing]
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      merged.push(item)
    }
  }
  return merged
}

export interface AttachmentState {
  attachmentsBySessionId: Record<string, SessionRichAttachments>
  errorBySessionId: Record<string, string | null>
  addImagePreview: (sessionId: string | null, preview: StagedImagePreview) => void
  addTextFile: (sessionId: string | null, file: ChatTextFileAttachment, maxCount?: number) => void
  addLargePaste: (sessionId: string | null, text: string) => void
  stageDroppedImage: (sessionId: string | null, file: File, capabilities?: ChatInputCapabilities) => Promise<void>
  stagePastedImage: (sessionId: string | null, file: File, capabilities?: ChatInputCapabilities) => Promise<void>
  stageDroppedTextFile: (sessionId: string | null, file: File, capabilities?: ChatInputCapabilities) => Promise<void>
  removeImage: (sessionId: string | null, id: string) => void
  removeTextFile: (sessionId: string | null, id: string) => void
  removePaste: (sessionId: string | null, id: string) => void
  setError: (sessionId: string | null, message: string | null) => void
  clearError: (sessionId: string | null) => void
  consumeForSend: (sessionId: string | null) => ConsumedRichAttachments
  bindPendingSession: (sessionId: string) => void
  clearSession: (sessionId: string) => void
}

export const useAttachmentStore = create<AttachmentState>((set, get) => {
  const updateBucket = (
    sessionKey: string,
    updater: (current: SessionRichAttachments) => SessionRichAttachments,
    clearErr = false
  ): void => {
    set((state) => {
      const current = state.attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      const nextBucket = updater(current)
      const nextAttachments = { ...state.attachmentsBySessionId }
      if (isBucketEmpty(nextBucket)) delete nextAttachments[sessionKey]
      else nextAttachments[sessionKey] = nextBucket

      if (!clearErr) {
        return { attachmentsBySessionId: nextAttachments }
      }
      return {
        attachmentsBySessionId: nextAttachments,
        errorBySessionId: { ...state.errorBySessionId, [sessionKey]: null },
      }
    })
  }

  return {
    attachmentsBySessionId: {},
    errorBySessionId: {},

    addImagePreview: (sessionId, preview) => {
      const sessionKey = resolveSessionKey(sessionId)
      updateBucket(
        sessionKey,
        (current) => {
          if (current.images.some((item) => item.id === preview.id)) return current
          return { ...current, images: [...current.images, preview] }
        },
        true
      )
    },

    addTextFile: (sessionId, file, maxCount = CHAT_TEXT_FILE_MAX_PER_MESSAGE) => {
      const sessionKey = resolveSessionKey(sessionId)
      const current = get().attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      if (current.textFiles.some((item) => item.id === file.id)) {
        get().clearError(sessionId)
        return
      }
      if (current.textFiles.length >= maxCount) {
        get().setError(sessionId, `单条消息最多附加 ${maxCount} 个文本文件`)
        return
      }
      updateBucket(sessionKey, (bucket) => ({ ...bucket, textFiles: [...bucket.textFiles, file] }), true)
    },

    addLargePaste: (sessionId, text) => {
      const sessionKey = resolveSessionKey(sessionId)
      const current = get().attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      if (current.pastes.length >= CHAT_LARGE_PASTE_MAX_PER_MESSAGE) {
        get().setError(sessionId, `单条消息最多附加 ${CHAT_LARGE_PASTE_MAX_PER_MESSAGE} 段折叠粘贴`)
        return
      }
      const item = buildPasteItem(text)
      updateBucket(sessionKey, (bucket) => ({ ...bucket, pastes: [...bucket.pastes, item] }), true)
    },

    stageDroppedImage: async (sessionId, file, capabilities = DEFAULT_CHAT_INPUT_CAPABILITIES) => {
      if (!capabilities.modalities.includes('image')) {
        get().setError(sessionId, formatUnsupportedImageError(capabilities))
        return
      }
      const sessionKey = resolveSessionKey(sessionId)
      const current = get().attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      if (current.images.length >= capabilities.maxImagesPerMessage) {
        get().setError(sessionId, `单条消息最多附加 ${capabilities.maxImagesPerMessage} 张图片`)
        return
      }
      const ipcSessionId = sessionKey === FALLBACK_SESSION_ID ? undefined : sessionKey
      try {
        const preview = await window.api.stageImagePath(file, ipcSessionId)
        get().addImagePreview(sessionId, await withFallbackFullDataUrl(preview, file))
      } catch (err: unknown) {
        get().setError(sessionId, cleanError(err))
      }
    },

    stagePastedImage: async (sessionId, file, capabilities = DEFAULT_CHAT_INPUT_CAPABILITIES) => {
      if (!capabilities.modalities.includes('image')) {
        get().setError(sessionId, formatUnsupportedImageError(capabilities))
        return
      }
      const sessionKey = resolveSessionKey(sessionId)
      const current = get().attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      if (current.images.length >= capabilities.maxImagesPerMessage) {
        get().setError(sessionId, `单条消息最多附加 ${capabilities.maxImagesPerMessage} 张图片`)
        return
      }
      const ipcSessionId = sessionKey === FALLBACK_SESSION_ID ? undefined : sessionKey
      try {
        const buffer = await file.arrayBuffer()
        const bytes = new Uint8Array(buffer)
        const preview = await window.api.stageImageBytes(
          bytes,
          file.type || undefined,
          file.name || undefined,
          ipcSessionId
        )
        get().addImagePreview(sessionId, await withFallbackFullDataUrl(preview, file))
      } catch (err: unknown) {
        get().setError(sessionId, cleanError(err))
      }
    },

    stageDroppedTextFile: async (sessionId, file, capabilities = DEFAULT_CHAT_INPUT_CAPABILITIES) => {
      const sessionKey = resolveSessionKey(sessionId)
      const current = get().attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      if (current.textFiles.length >= capabilities.maxTextFilesPerMessage) {
        get().setError(sessionId, `单条消息最多附加 ${capabilities.maxTextFilesPerMessage} 个文本文件`)
        return
      }
      try {
        const attachment = await window.api.readTextFileAttachment(file)
        get().addTextFile(sessionId, attachment, capabilities.maxTextFilesPerMessage)
      } catch (err: unknown) {
        get().setError(sessionId, cleanError(err))
      }
    },

    removeImage: (sessionId, id) => {
      const sessionKey = resolveSessionKey(sessionId)
      updateBucket(sessionKey, (current) => ({
        ...current,
        images: current.images.filter((item) => item.id !== id),
      }))
      void window.api?.unstageImage?.({ id })?.catch(() => {})
    },

    removeTextFile: (sessionId, id) => {
      const sessionKey = resolveSessionKey(sessionId)
      updateBucket(sessionKey, (current) => ({
        ...current,
        textFiles: current.textFiles.filter((item) => item.id !== id),
      }))
    },

    removePaste: (sessionId, id) => {
      const sessionKey = resolveSessionKey(sessionId)
      updateBucket(sessionKey, (current) => ({
        ...current,
        pastes: current.pastes.filter((item) => item.id !== id),
      }))
    },

    setError: (sessionId, message) => {
      const sessionKey = resolveSessionKey(sessionId)
      set((state) => ({
        errorBySessionId: { ...state.errorBySessionId, [sessionKey]: message },
      }))
    },

    clearError: (sessionId) => {
      const sessionKey = resolveSessionKey(sessionId)
      set((state) => ({
        errorBySessionId: { ...state.errorBySessionId, [sessionKey]: null },
      }))
    },

    consumeForSend: (sessionId) => {
      const sessionKey = resolveSessionKey(sessionId)
      const current = get().attachmentsBySessionId[sessionKey] ?? EMPTY_ATTACHMENTS
      const consumed: ConsumedRichAttachments = {
        imageIds: current.images.map((item) => item.id),
        images: current.images.map((item) => ({
          mimeType: item.mimeType,
          dataUrl: item.dataUrl ?? item.thumbnailDataUrl,
          fileName: item.fileName,
          ...(item.width > 0 && item.height > 0 ? { width: item.width, height: item.height } : {}),
        })),
        textFiles: [...current.textFiles],
        pastes: [...current.pastes],
      }

      if (!isBucketEmpty(current) || get().errorBySessionId[sessionKey]) {
        set((state) => {
          const nextAttachments = { ...state.attachmentsBySessionId }
          delete nextAttachments[sessionKey]
          const nextErrors = { ...state.errorBySessionId }
          delete nextErrors[sessionKey]
          return { attachmentsBySessionId: nextAttachments, errorBySessionId: nextErrors }
        })
      }

      return consumed
    },

    bindPendingSession: (sessionId) => {
      if (!sessionId) return
      set((state) => {
        const pending = state.attachmentsBySessionId[FALLBACK_SESSION_ID]
        const pendingError = state.errorBySessionId[FALLBACK_SESSION_ID]
        if (!pending && !pendingError) return state

        const nextAttachments = { ...state.attachmentsBySessionId }
        if (pending && !isBucketEmpty(pending)) {
          delete nextAttachments[FALLBACK_SESSION_ID]
          const existing = nextAttachments[sessionId] ?? EMPTY_ATTACHMENTS
          nextAttachments[sessionId] = {
            images: dedupeById(existing.images, pending.images),
            textFiles: dedupeById(existing.textFiles, pending.textFiles),
            pastes: dedupeById(existing.pastes, pending.pastes),
          }
        }

        const nextErrors = { ...state.errorBySessionId }
        if (pendingError) {
          delete nextErrors[FALLBACK_SESSION_ID]
          if (!nextErrors[sessionId]) nextErrors[sessionId] = pendingError
        }

        return { attachmentsBySessionId: nextAttachments, errorBySessionId: nextErrors }
      })
    },

    clearSession: (sessionId) => {
      const existing = get().attachmentsBySessionId[sessionId]
      const hadImages = (existing?.images.length ?? 0) > 0
      set((state) => {
        const nextAttachments = { ...state.attachmentsBySessionId }
        delete nextAttachments[sessionId]
        const nextErrors = { ...state.errorBySessionId }
        delete nextErrors[sessionId]
        return { attachmentsBySessionId: nextAttachments, errorBySessionId: nextErrors }
      })
      if (hadImages) {
        void window.api?.unstageImage?.({ sessionId })?.catch(() => {})
      }
    },
  }
})
