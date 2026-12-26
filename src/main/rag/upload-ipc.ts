import { statSync } from 'node:fs'
import { basename } from 'node:path'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import {
  RAG_IMPORT_EVENT_CHANNEL,
  RAG_IMPORT_FILE_CHANNEL,
  RAG_IMPORT_PICK_CHANNEL,
  type RagImportPickResponse,
} from '../../shared/protocol.ts'
import { createLogger } from '../logger.ts'
import { parseIpcRequest, ragImportFileRequestSchema, ragImportPickRequestSchema } from '../ipc-schemas.ts'
import type { AdminRagService } from './service.ts'

const ragLog = createLogger('rag')

// 桌面前台知识库 PDF 上传 IPC 边界：文件对话框与拖拽路径校验在这里完成，业务全委托给 RagService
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
  service: AdminRagService
): () => void {
  const unsubscribe = service.onImportEvent((event) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(RAG_IMPORT_EVENT_CHANNEL, event)
    }
  })

  ipcMain.handle(RAG_IMPORT_PICK_CHANNEL, async (_event, request?: unknown): Promise<RagImportPickResponse> => {
    const parsed = parseIpcRequest(ragImportPickRequestSchema, RAG_IMPORT_PICK_CHANNEL, request)
    const sessionId = parsed?.sessionId
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择要导入知识库的 PDF',
      properties: ['openFile'],
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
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
      jobId: service.enqueueImport(filePath, sessionId),
      fileName: basename(filePath),
      ...(sessionId ? { sessionId } : {}),
    }
  })

  ipcMain.handle(RAG_IMPORT_FILE_CHANNEL, (_event, request: unknown): RagImportPickResponse => {
    const { filePath, sessionId } = parseIpcRequest(ragImportFileRequestSchema, RAG_IMPORT_FILE_CHANNEL, request)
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
      jobId: service.enqueueImport(filePath, sessionId),
      fileName: basename(filePath),
      ...(sessionId ? { sessionId } : {}),
    }
  })

  return () => {
    unsubscribe()
    ipcMain.removeHandler(RAG_IMPORT_PICK_CHANNEL)
    ipcMain.removeHandler(RAG_IMPORT_FILE_CHANNEL)
  }
}
