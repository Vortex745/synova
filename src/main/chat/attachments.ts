import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { ImageContent } from '@earendil-works/pi-ai'
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_BYTES,
  type ChatImageAttachment,
  type ChatImageMimeType,
  type ChatTextFileAttachment,
  type StagedImagePreview,
} from '../../shared/protocol.ts'

export const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

export const SUPPORTED_TEXT_FILE_EXTENSIONS = new Set([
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

export const SUPPORTED_TEXT_FILE_BASENAMES = new Set(['dockerfile', 'makefile', 'readme', 'license', 'changelog'])

export type LocalAttachmentKind = 'pdf' | 'image' | 'text-file' | 'unsupported'

export function classifyLocalFilePath(filePath: string): LocalAttachmentKind {
  const base = basename(filePath.trim()).toLowerCase()
  if (!base) return 'unsupported'

  const ext = extname(base)
  if (ext === '.pdf') return 'pdf'
  if (SUPPORTED_IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (SUPPORTED_TEXT_FILE_EXTENSIONS.has(ext)) return 'text-file'
  if (SUPPORTED_TEXT_FILE_BASENAMES.has(base) || SUPPORTED_TEXT_FILE_EXTENSIONS.has(base)) return 'text-file'
  return 'unsupported'
}

interface MagicSignatureRule {
  mimeType: ChatImageMimeType
  minLength: number
  matches: (bytes: Uint8Array) => boolean
}

const IMAGE_MAGIC_RULES: readonly MagicSignatureRule[] = [
  {
    mimeType: 'image/png',
    minLength: 8,
    matches: (b) =>
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a,
  },
  {
    mimeType: 'image/jpeg',
    minLength: 3,
    matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mimeType: 'image/gif',
    minLength: 6,
    matches: (b) =>
      b[0] === 0x47 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x38 &&
      (b[4] === 0x37 || b[4] === 0x39) &&
      b[5] === 0x61,
  },
  {
    mimeType: 'image/webp',
    minLength: 12,
    matches: (b) =>
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50,
  },
]

const IMAGE_EXTENSION_BY_MIME: Record<ChatImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export function detectImageMimeFromMagicBytes(bytes: Uint8Array): ChatImageMimeType | null {
  for (const rule of IMAGE_MAGIC_RULES) {
    if (bytes.byteLength >= rule.minLength && rule.matches(bytes)) {
      return rule.mimeType
    }
  }
  return null
}

function statFileOrThrow(filePath: string, missingMessage: string) {
  let stat: ReturnType<typeof statSync> | undefined
  try {
    stat = statSync(filePath, { throwIfNoEntry: false })
  } catch {
    throw new Error(missingMessage)
  }
  if (!stat?.isFile()) {
    throw new Error(missingMessage)
  }
  return stat
}

export function readAndValidateTextFile(filePath: string, maxBytes = CHAT_TEXT_FILE_MAX_BYTES): ChatTextFileAttachment {
  const stat = statFileOrThrow(filePath, '文件不存在或不可读取')
  if (stat.size === 0) {
    throw new Error('文件内容为空')
  }
  if (stat.size > maxBytes) {
    throw new Error(`文本文件超过 ${Math.round(maxBytes / 1024)} KB 上限`)
  }

  const buffer = readFileSync(filePath)
  if (buffer.byteLength === 0) {
    throw new Error('文件内容为空')
  }
  if (buffer.byteLength > maxBytes) {
    throw new Error(`文本文件超过 ${Math.round(maxBytes / 1024)} KB 上限`)
  }
  if (buffer.includes(0)) {
    throw new Error('不支持二进制或非 UTF-8 编码文件')
  }

  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error('不支持二进制或非 UTF-8 编码文件')
  }

  const content = decoded.replace(/\r\n?/g, '\n')
  const lineCount = content.split('\n').length

  return {
    id: randomUUID(),
    fileName: basename(filePath),
    byteSize: stat.size,
    lineCount,
    content,
  }
}

export interface ImageThumbnailResult {
  width: number
  height: number
  thumbnailDataUrl: string
}

export interface ImageStageStore {
  stageFromPath: (filePath: string, sessionId?: string) => StagedImagePreview
  stageFromBytes: (bytes: Uint8Array, options?: { fileName?: string; sessionId?: string }) => StagedImagePreview
  takeImages: (ids: readonly string[]) => { images: ImageContent[]; previews: ChatImageAttachment[] }
  remove: (id: string) => boolean
  clearSession: (sessionId: string) => void
  clearAll: () => void
  getSessionCount: (sessionId?: string) => number
}

interface StagedImageEntry {
  id: string
  sessionKey: string
  fileName: string
  mimeType: ChatImageMimeType
  byteSize: number
  base64: string
  width: number
  height: number
  thumbnailDataUrl: string
}

const DEFAULT_SESSION_KEY = '__default__'

function normalizeSessionKey(sessionId?: string): string {
  const trimmed = sessionId?.trim()
  return trimmed ? trimmed : DEFAULT_SESSION_KEY
}

function formatImageSizeLimitError(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    return `图片超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`
  }
  return `图片超过 ${maxBytes} 字节上限`
}

function defaultCreateThumbnail(bytes: Buffer, mimeType: ChatImageMimeType): ImageThumbnailResult {
  return {
    width: 0,
    height: 0,
    thumbnailDataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
  }
}

export function createImageStageStore(options?: {
  createThumbnail?: (bytes: Buffer, mimeType: ChatImageMimeType) => ImageThumbnailResult
  maxPerSession?: number
  maxBytes?: number
}): ImageStageStore {
  const createThumbnail = options?.createThumbnail ?? defaultCreateThumbnail
  const maxPerSession = options?.maxPerSession ?? 10
  const maxBytes = options?.maxBytes ?? CHAT_IMAGE_MAX_BYTES
  const entries = new Map<string, StagedImageEntry>()

  function getSessionCount(sessionId?: string): number {
    const sessionKey = normalizeSessionKey(sessionId)
    let count = 0
    for (const entry of entries.values()) {
      if (entry.sessionKey === sessionKey) count += 1
    }
    return count
  }

  function stageBuffer(bytes: Buffer, fileName: string | undefined, sessionId: string | undefined): StagedImagePreview {
    if (bytes.byteLength === 0) {
      throw new Error('图片内容为空')
    }
    if (bytes.byteLength > maxBytes) {
      throw new Error(formatImageSizeLimitError(maxBytes))
    }

    const mimeType = detectImageMimeFromMagicBytes(bytes)
    if (!mimeType) {
      throw new Error('不支持的图片格式，仅支持 PNG、JPEG、WebP、GIF')
    }

    const sessionKey = normalizeSessionKey(sessionId)
    if (getSessionCount(sessionId) >= maxPerSession) {
      throw new Error(`当前会话最多暂存 ${maxPerSession} 张图片`)
    }

    const trimmedName = fileName?.trim()
    const resolvedFileName = trimmedName ? basename(trimmedName) : `粘贴图片.${IMAGE_EXTENSION_BY_MIME[mimeType]}`
    const thumb = createThumbnail(bytes, mimeType)
    const id = randomUUID()
    const base64 = bytes.toString('base64')

    entries.set(id, {
      id,
      sessionKey,
      fileName: resolvedFileName,
      mimeType,
      byteSize: bytes.byteLength,
      base64,
      width: thumb.width,
      height: thumb.height,
      thumbnailDataUrl: thumb.thumbnailDataUrl,
    })

    return {
      id,
      fileName: resolvedFileName,
      mimeType,
      byteSize: bytes.byteLength,
      width: thumb.width,
      height: thumb.height,
      thumbnailDataUrl: thumb.thumbnailDataUrl,
      dataUrl: `data:${mimeType};base64,${base64}`,
    }
  }

  return {
    stageFromPath(filePath: string, sessionId?: string): StagedImagePreview {
      const stat = statFileOrThrow(filePath, '图片文件不存在或不可读取')
      if (stat.size === 0) {
        throw new Error('图片内容为空')
      }
      if (stat.size > maxBytes) {
        throw new Error(formatImageSizeLimitError(maxBytes))
      }
      const bytes = readFileSync(filePath)
      return stageBuffer(bytes, basename(filePath), sessionId)
    },

    stageFromBytes(bytes: Uint8Array, stageOptions?: { fileName?: string; sessionId?: string }): StagedImagePreview {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return stageBuffer(buf, stageOptions?.fileName, stageOptions?.sessionId)
    },

    takeImages(ids: readonly string[]): { images: ImageContent[]; previews: ChatImageAttachment[] } {
      const resolved: StagedImageEntry[] = []
      const seen = new Set<string>()
      for (const id of ids) {
        if (seen.has(id)) {
          throw new Error(`暂存图片重复引用：${id}`)
        }
        const entry = entries.get(id)
        if (!entry) {
          throw new Error(`暂存图片不存在或已失效：${id}`)
        }
        seen.add(id)
        resolved.push(entry)
      }

      for (const entry of resolved) {
        entries.delete(entry.id)
      }

      const images: ImageContent[] = resolved.map((entry) => ({
        type: 'image',
        data: entry.base64,
        mimeType: entry.mimeType,
      }))
      const previews: ChatImageAttachment[] = resolved.map((entry) => ({
        mimeType: entry.mimeType,
        dataUrl: `data:${entry.mimeType};base64,${entry.base64}`,
        fileName: entry.fileName,
      }))
      return { images, previews }
    },

    remove(id: string): boolean {
      return entries.delete(id)
    },

    clearSession(sessionId: string): void {
      const sessionKey = normalizeSessionKey(sessionId)
      for (const [id, entry] of entries) {
        if (entry.sessionKey === sessionKey) {
          entries.delete(id)
        }
      }
    },

    clearAll(): void {
      entries.clear()
    },

    getSessionCount,
  }
}
