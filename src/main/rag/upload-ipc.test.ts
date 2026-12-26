import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import {
  RAG_IMPORT_EVENT_CHANNEL,
  RAG_IMPORT_FILE_CHANNEL,
  RAG_IMPORT_PICK_CHANNEL,
  type RagImportEvent,
} from '../../shared/protocol.ts'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
let mockDialogResult: { canceled: boolean; filePaths: string[] } = { canceled: true, filePaths: [] }

vi.mock('electron', () => ({
  dialog: {
    showOpenDialog: async () => mockDialogResult,
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    },
  },
}))

const { registerKnowledgeUploadIpc, validateLocalPdfPath } = await import('./upload-ipc.ts')

afterEach(() => {
  handlers.clear()
  mockDialogResult = { canceled: true, filePaths: [] }
})

test('validateLocalPdfPath 接受真实 PDF 文件，拒绝非 PDF、目录与不存在路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'synova-upload-ipc-'))
  try {
    const pdfPath = join(dir, 'sample.pdf')
    const txtPath = join(dir, 'note.txt')
    const fakePdfDir = join(dir, 'folder.pdf')
    writeFileSync(pdfPath, '%PDF-1.4')
    writeFileSync(txtPath, 'hello')
    mkdirSync(fakePdfDir)

    assert.doesNotThrow(() => validateLocalPdfPath(pdfPath))
    assert.throws(() => validateLocalPdfPath(txtPath), /仅支持 PDF 文件/)
    assert.throws(() => validateLocalPdfPath(join(dir, 'missing.pdf')), /文件不存在/)
    assert.throws(() => validateLocalPdfPath(fakePdfDir), /文件不存在/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('registerKnowledgeUploadIpc 处理选文件、取消、拖拽校验、事件转发与反注册', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'synova-upload-ipc-'))
  try {
    const pdfPath = join(dir, 'report.pdf')
    writeFileSync(pdfPath, '%PDF-1.4')

    const enqueued: Array<{ path: string; sessionId?: string }> = []
    const listeners = new Set<(event: RagImportEvent) => void>()
    const sent: Array<{ channel: string; payload: unknown }> = []
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        },
      },
    }

    const dispose = registerKnowledgeUploadIpc(() => fakeWindow as never, {
      enqueueImport: (path: string, sessionId?: string) => {
        enqueued.push({ path, sessionId })
        return `job-${enqueued.length}`
      },
      onImportEvent: (listener: (event: RagImportEvent) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    } as never)

    const pickHandler = handlers.get(RAG_IMPORT_PICK_CHANNEL)
    const fileHandler = handlers.get(RAG_IMPORT_FILE_CHANNEL)
    assert.ok(pickHandler && fileHandler)

    // 1. 取消文件框返回空 jobId
    mockDialogResult = { canceled: true, filePaths: [] }
    assert.deepEqual(await pickHandler({}, { sessionId: 'sess-1' }), { jobId: '' })
    assert.equal(enqueued.length, 0)

    // 2. 选中 PDF 入队并返回 jobId + fileName + sessionId
    mockDialogResult = { canceled: false, filePaths: [pdfPath] }
    assert.deepEqual(await pickHandler({}, { sessionId: 'sess-1' }), {
      jobId: 'job-1',
      fileName: 'report.pdf',
      sessionId: 'sess-1',
    })
    assert.deepEqual(enqueued, [{ path: pdfPath, sessionId: 'sess-1' }])

    // 3. 拖拽入队校验有效与无效路径并透传 sessionId
    assert.deepEqual(fileHandler({}, { filePath: pdfPath, sessionId: 'sess-2' }), {
      jobId: 'job-2',
      fileName: 'report.pdf',
      sessionId: 'sess-2',
    })
    assert.throws(() => fileHandler({}, { filePath: join(dir, 'nope.txt') }), /仅支持 PDF 文件/)
    assert.throws(() => fileHandler({}, {}), /invalid rag:import-file request/)

    // 4. 导入事件转发到 BrowserWindow
    const event: RagImportEvent = { jobId: 'job-1', stage: 'extracting', pageDone: 1, pageCount: 3 }
    for (const listener of listeners) listener(event)
    assert.deepEqual(sent, [{ channel: RAG_IMPORT_EVENT_CHANNEL, payload: event }])

    // 5. 清理后移除 handler 与事件订阅
    dispose()
    assert.equal(handlers.size, 0)
    assert.equal(listeners.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
