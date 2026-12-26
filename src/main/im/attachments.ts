import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ImageContent } from '@earendil-works/pi-ai'
import {
  CHAT_IMAGE_DEFAULT_MAX_PER_MESSAGE,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_PER_MESSAGE,
  type ChatPdfAttachment,
  type ChatTextFileAttachment,
  type RagImportEvent,
} from '../../shared/protocol.ts'
import { classifyLocalFilePath, detectImageMimeFromMagicBytes, readAndValidateTextFile } from '../chat/attachments.ts'
import { errorMessageOf, formatAttachmentBlocks, formatTextFileBlocks } from '../chat/pi-shared.ts'
import type { SessionHub } from '../chat/session-hub.ts'
import type { AdminRagService } from '../rag/service.ts'
import type { ProcessedImAttachments } from './gateway.ts'
import type { ImAdapter, InboundAttachment } from './types.ts'

const PDF_WAIT_TIMEOUT_MS = 120_000

export interface ImAttachmentProcessorDeps {
  tempRoot: string
  sessionHub: Pick<SessionHub, 'resolveRouterForSession'>
  ragService?: Pick<AdminRagService, 'enqueueTemporaryPdf' | 'onImportEvent'>
  pdfWaitTimeoutMs?: number
}

function sanitizeFileName(raw: string | undefined, fallback: string): string {
  const base = basename((raw ?? '').trim()).replace(/[<>:"/\\|?*\0]/g, '_')
  return base || fallback
}

function waitForPdfImport(
  ragService: Pick<AdminRagService, 'enqueueTemporaryPdf' | 'onImportEvent'>,
  filePath: string,
  sessionId: string,
  fileName: string,
  timeoutMs: number
): Promise<ChatPdfAttachment> {
  return new Promise<ChatPdfAttachment>((resolve, reject) => {
    let jobId = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      unsubscribe()
      reject(new Error(`PDF 解析超时：${fileName}`))
    }, timeoutMs)
    timer.unref?.()

    const unsubscribe = ragService.onImportEvent((event: RagImportEvent) => {
      if (settled || !jobId || event.jobId !== jobId) return
      if (event.stage === 'done') {
        settled = true
        clearTimeout(timer)
        unsubscribe()
        if (!event.docId) {
          reject(new Error(`PDF 解析未返回文档 ID：${fileName}`))
          return
        }
        const docStatus =
          event.status === 'ok' || event.status === 'needs-review' || event.status === 'unverified'
            ? event.status
            : undefined
        resolve({
          docId: event.docId,
          fileName: event.fileName ?? fileName,
          pageCount: event.pageCount ?? 0,
          ...(docStatus ? { status: docStatus } : {}),
        })
      } else if (event.stage === 'failed') {
        settled = true
        clearTimeout(timer)
        unsubscribe()
        reject(new Error(event.message || `PDF 解析失败：${fileName}`))
      }
    })

    try {
      jobId = ragService.enqueueTemporaryPdf(filePath, sessionId)
    } catch (err) {
      settled = true
      clearTimeout(timer)
      unsubscribe()
      reject(err instanceof Error ? err : new Error(errorMessageOf(err)))
    }
  })
}

export function createImAttachmentProcessor(deps: ImAttachmentProcessorDeps) {
  const pdfWaitTimeoutMs = deps.pdfWaitTimeoutMs ?? PDF_WAIT_TIMEOUT_MS

  return async function processAttachments(params: {
    adapter: ImAdapter
    attachments: InboundAttachment[]
    sessionId: string
  }): Promise<ProcessedImAttachments> {
    const { adapter, attachments, sessionId } = params
    if (!adapter.downloadAttachment || attachments.length === 0) return {}

    const router = await deps.sessionHub.resolveRouterForSession(sessionId)
    const caps = router?.getInputCapabilities()
    const supportsImage = caps ? caps.modalities.includes('image') : false
    const maxImages = caps?.maxImagesPerMessage ?? CHAT_IMAGE_DEFAULT_MAX_PER_MESSAGE

    const images: ImageContent[] = []
    const textFiles: ChatTextFileAttachment[] = []
    const pdfs: ChatPdfAttachment[] = []
    const warnings: string[] = []

    mkdirSync(deps.tempRoot, { recursive: true })

    for (const attachment of attachments) {
      let downloaded: { bytes: Buffer; fileName: string; mimeType?: string } | null
      try {
        downloaded = await adapter.downloadAttachment(attachment)
      } catch (err) {
        warnings.push(`附件下载失败：${errorMessageOf(err)}`)
        continue
      }
      if (!downloaded || downloaded.bytes.byteLength === 0) continue

      const fileName = sanitizeFileName(downloaded.fileName || attachment.fileName, 'attachment')
      const magicImageMime = detectImageMimeFromMagicBytes(downloaded.bytes)
      const classified = magicImageMime ? 'image' : classifyLocalFilePath(fileName)

      if (classified === 'image' || attachment.kind === 'image') {
        if (!supportsImage) {
          warnings.push('当前主模型未开启图片识别，请在桌面端「设置 → 模型」开启图片识别后重试')
          continue
        }
        if (!magicImageMime) {
          warnings.push(`不支持的图片格式：${fileName}`)
          continue
        }
        if (downloaded.bytes.byteLength > CHAT_IMAGE_MAX_BYTES) {
          warnings.push(`图片超过 10 MB 上限：${fileName}`)
          continue
        }
        if (images.length >= maxImages) {
          warnings.push(`单条消息最多附带 ${maxImages} 张图片，已忽略多余图片`)
          continue
        }
        images.push({
          type: 'image',
          mimeType: magicImageMime,
          data: downloaded.bytes.toString('base64'),
        })
        continue
      }

      if (classified === 'text-file') {
        if (textFiles.length >= CHAT_TEXT_FILE_MAX_PER_MESSAGE) {
          warnings.push(`单条消息最多附带 ${CHAT_TEXT_FILE_MAX_PER_MESSAGE} 个文本文件，已忽略：${fileName}`)
          continue
        }
        const tempPath = join(deps.tempRoot, `${randomUUID()}-${fileName}`)
        try {
          writeFileSync(tempPath, downloaded.bytes)
          const validated = readAndValidateTextFile(tempPath)
          textFiles.push({ ...validated, fileName })
        } catch (err) {
          warnings.push(`${fileName}：${errorMessageOf(err)}`)
        } finally {
          rmSync(tempPath, { force: true })
        }
        continue
      }

      if (classified === 'pdf') {
        if (!deps.ragService) {
          warnings.push(`当前未启用 PDF 解析：${fileName}`)
          continue
        }
        const tempPath = join(deps.tempRoot, `${randomUUID()}-${fileName}`)
        try {
          writeFileSync(tempPath, downloaded.bytes)
          const pdf = await waitForPdfImport(deps.ragService, tempPath, sessionId, fileName, pdfWaitTimeoutMs)
          pdfs.push(pdf)
        } catch (err) {
          warnings.push(`${fileName}：${errorMessageOf(err)}`)
        } finally {
          rmSync(tempPath, { force: true })
        }
        continue
      }

      warnings.push(`暂不支持的附件格式：${fileName}`)
    }

    let promptPrefix = ''
    if (textFiles.length > 0) {
      promptPrefix = formatTextFileBlocks(textFiles, promptPrefix)
    }
    if (pdfs.length > 0) {
      promptPrefix = formatAttachmentBlocks(pdfs, promptPrefix)
    }

    return {
      ...(promptPrefix ? { promptPrefix } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }
}
