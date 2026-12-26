import { statSync } from 'node:fs'
import { basename } from 'node:path'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import {
  RAG_DISCARD_TEMP_CHANNEL,
  RAG_IMPORT_EVENT_CHANNEL,
  RAG_IMPORT_FILE_CHANNEL,
  RAG_IMPORT_PICK_CHANNEL,
  type RagImportPickResponse,
} from '../../shared/protocol.ts'
import { createLogger } from '../logger.ts'
import {
  parseIpcRequest,
  ragDiscardTempRequestSchema,
  ragImportFileRequestSchema,
  ragImportPickRequestSchema,
} from '../ipc-schemas.ts'
import type { AdminRagService } from './service.ts'

const ragLog = createLogger('rag')

// 桌面前台临时 PDF 上传 IPC 边界：文件对话框与拖拽路径校验在这里完成，仅限当前会话使用，不入永久知识库
export function validateLocalPdfPath(filePath: string): void {
  if (!/\.pdf$/i.test(filePath)) {
    throw new Error('仅支持 PDF 文件')
  }
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    throw new Error('文件不存在或不可读取')
  }
}

export function registerKnowledgeUploadIpc(
  getWindow: () => BrowserWindow | null,
  service: AdminRagService,
  options?: { getCurrentSessionId?: () => string | undefined }
): () => void {
  const unsubscribe = service.onImportEvent((event) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(RAG_IMPORT_EVENT_CHANNEL, event)
    }
  })

  ipcMain.handle(RAG_IMPORT_PICK_CHANNEL, async (_event, request?: unknown): Promise<RagImportPickResponse> => {
    const parsed = parseIpcRequest(ragImportPickRequestSchema, RAG_IMPORT_PICK_CHANNEL, request)
    const sessionId = parsed?.sessionId ?? options?.getCurrentSessionId?.()
    const win = getWindow()
    const dialogOptions: Electron.OpenDialogOptions = {
      title: '选择要上传的 PDF',
      properties: ['openFile'],
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    }
    const result = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions)
    const filePath = result.canceled ? undefined : result.filePaths[0]
    if (!filePath) return { jobId: '' }
    try {
      validateLocalPdfPath(filePath)
    } catch (err) {
      ragLog.warn('pick pdf validation failed', {
        sessionId,
        filePath,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
    return {
      jobId: service.enqueueTemporaryPdf(filePath, sessionId),
      fileName: basename(filePath),
      ...(sessionId ? { sessionId } : {}),
    }
  })

  ipcMain.handle(RAG_IMPORT_FILE_CHANNEL, (_event, request: unknown): RagImportPickResponse => {
    const { filePath, sessionId: requestedSessionId } = parseIpcRequest(
      ragImportFileRequestSchema,
      RAG_IMPORT_FILE_CHANNEL,
      request
    )
    const sessionId = requestedSessionId ?? options?.getCurrentSessionId?.()
    try {
      validateLocalPdfPath(filePath)
    } catch (err) {
      ragLog.warn('drop pdf validation failed', {
        sessionId,
        filePath,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
    return {
      jobId: service.enqueueTemporaryPdf(filePath, sessionId),
      fileName: basename(filePath),
      ...(sessionId ? { sessionId } : {}),
    }
  })

  ipcMain.handle(RAG_DISCARD_TEMP_CHANNEL, (_event, request: unknown): void => {
    const parsed = parseIpcRequest(ragDiscardTempRequestSchema, RAG_DISCARD_TEMP_CHANNEL, request)
    service.discardTemporaryPdf(parsed)
  })

  return () => {
    unsubscribe()
    ipcMain.removeHandler(RAG_IMPORT_PICK_CHANNEL)
    ipcMain.removeHandler(RAG_IMPORT_FILE_CHANNEL)
    ipcMain.removeHandler(RAG_DISCARD_TEMP_CHANNEL)
  }
}
