import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { resetToastsForTest, useToastStore } from '@/components/motion/toast'
import type { RagImportPickResponse } from '../../../shared/protocol.ts'
import {
  computeStageProgress,
  formatUploadStageLabel,
  resetUploadGuardsForTest,
  selectSessionHasUploading,
  selectSessionUploads,
  selectSessionValidationError,
  useKnowledgeUploadStore,
} from './knowledge-upload-store.ts'

const originalWindow = globalThis.window

function resetStore(): void {
  resetUploadGuardsForTest()
  resetToastsForTest()
  useKnowledgeUploadStore.setState({
    uploadsBySessionId: {},
    validationErrorBySessionId: {},
  })
}

function stubWindow(overrides: {
  pickKnowledgePdf?: (sessionId?: string) => Promise<RagImportPickResponse>
  importKnowledgePdfPath?: (file: File, sessionId?: string) => Promise<RagImportPickResponse>
  discardTemporaryPdf?: (request: { jobId?: string; docId?: string }) => Promise<void>
}): void {
  ;(globalThis as unknown as { window: unknown }).window = {
    setTimeout: () => 0,
    clearTimeout: () => {},
    api: {
      pickKnowledgePdf: overrides.pickKnowledgePdf ?? (async () => ({ jobId: '' })),
      importKnowledgePdfPath: overrides.importKnowledgePdfPath ?? (async () => ({ jobId: '' })),
      discardTemporaryPdf: overrides.discardTemporaryPdf ?? (async () => {}),
    },
  }
}

beforeEach(() => {
  resetStore()
})

afterEach(() => {
  ;(globalThis as unknown as { window: unknown }).window = originalWindow
})

test('终态事件先于 invoke 返回到达时，不会把状态回退卡死在 parsing，且不弹跨会话 toast', async () => {
  let resolvePick!: (res: RagImportPickResponse) => void
  stubWindow({
    pickKnowledgePdf: () =>
      new Promise<RagImportPickResponse>((resolve) => {
        resolvePick = resolve
      }),
  })

  useKnowledgeUploadStore.getState().pickPdf('sess-a')
  useKnowledgeUploadStore.getState().applyImportEvent({
    jobId: 'job-fast-fail',
    sessionId: 'sess-a',
    fileName: 'broken.pdf',
    stage: 'failed',
    message: 'python 缺失',
  })
  resolvePick({ jobId: 'job-fast-fail', fileName: 'broken.pdf', sessionId: 'sess-a' })
  await Promise.resolve()
  await Promise.resolve()

  const itemsA = selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a')
  assert.equal(itemsA.length, 1)
  assert.equal(itemsA[0]!.status, 'failed')
  assert.equal(itemsA[0]!.error, 'python 缺失')
  assert.equal(selectSessionHasUploading(useKnowledgeUploadStore.getState(), 'sess-a'), false)
  assert.equal(useToastStore.getState().active, null)
})

test('上传进度严格按 sessionId 隔离，单调推进到全亮，且不发任何进度/完成 toast', async () => {
  let seenSession: string | undefined
  stubWindow({
    importKnowledgePdfPath: async (file, sessionId) => {
      seenSession = sessionId
      return { jobId: 'job-ok', fileName: file.name, sessionId }
    },
  })

  // 非 PDF 校验错误同样按会话隔离
  const fakeTxt = { name: 'readme.txt' } as File
  useKnowledgeUploadStore.getState().dropFiles('sess-a', [fakeTxt] as unknown as FileList)
  assert.equal(selectSessionValidationError(useKnowledgeUploadStore.getState(), 'sess-a'), '仅支持上传 PDF 文件')
  assert.equal(selectSessionValidationError(useKnowledgeUploadStore.getState(), 'sess-b'), null)
  assert.equal(useToastStore.getState().active, null)

  const fakePdf = { name: 'manual.pdf' } as File
  useKnowledgeUploadStore.getState().dropFiles('sess-a', [fakePdf] as unknown as FileList)
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(seenSession, 'sess-a')
  assert.equal(selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-b').length, 0)
  assert.equal(selectSessionHasUploading(useKnowledgeUploadStore.getState(), 'sess-a'), true)
  assert.equal(selectSessionHasUploading(useKnowledgeUploadStore.getState(), 'sess-b'), false)
  assert.equal(useToastStore.getState().active, null)

  useKnowledgeUploadStore.getState().applyImportEvent({
    jobId: 'job-ok',
    sessionId: 'sess-a',
    stage: 'extracting',
    pageDone: 2,
    pageCount: 5,
  })
  const extracting = selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a')[0]!
  assert.equal(formatUploadStageLabel(extracting), '识别中 2/5')
  assert.ok(extracting.progress > computeStageProgress({ stage: 'parsing' }))
  assert.ok(extracting.progress < 1)

  // 乱序旧阶段不会导致进度条回退
  useKnowledgeUploadStore.getState().applyImportEvent({
    jobId: 'job-ok',
    sessionId: 'sess-a',
    stage: 'parsing',
  })
  assert.equal(selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a')[0]!.progress, extracting.progress)

  useKnowledgeUploadStore.getState().applyImportEvent({
    jobId: 'job-ok',
    sessionId: 'sess-a',
    stage: 'done',
    docId: 'doc-1',
    pageCount: 5,
    status: 'ok',
  })

  const doneItem = selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a')[0]!
  assert.equal(doneItem.status, 'done')
  assert.equal(doneItem.progress, 1)
  assert.equal(formatUploadStageLabel(doneItem), '5 页 · 已就绪')
  assert.equal(selectSessionHasUploading(useKnowledgeUploadStore.getState(), 'sess-a'), false)
  assert.equal(useToastStore.getState().active, null)

  // 发送消息时只取出本会话已就绪附件并清空本会话暂存区
  const taken = useKnowledgeUploadStore.getState().takeReadyAttachments('sess-a')
  assert.deepEqual(taken, [{ docId: 'doc-1', fileName: 'manual.pdf', pageCount: 5, status: 'ok' }])
  assert.equal(selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a').length, 0)
})

test('解析中删除卡片会通知主进程取消并立即解除发送门卫，且后续事件不会让已删除卡片复活', async () => {
  const discarded: Array<{ jobId?: string; docId?: string }> = []
  stubWindow({
    pickKnowledgePdf: async (sessionId) => ({ jobId: 'job-cancel', fileName: 'paper.pdf', sessionId }),
    discardTemporaryPdf: async (req) => {
      discarded.push(req)
    },
  })

  useKnowledgeUploadStore.getState().pickPdf('sess-a')
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(selectSessionHasUploading(useKnowledgeUploadStore.getState(), 'sess-a'), true)
  useKnowledgeUploadStore.getState().removeItem('sess-a', 'job-cancel')
  assert.equal(selectSessionHasUploading(useKnowledgeUploadStore.getState(), 'sess-a'), false)
  assert.equal(selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a').length, 0)
  assert.deepEqual(discarded, [{ jobId: 'job-cancel' }])

  // 后台晚到的完成事件被忽略，不复活卡片，并兜底通知主进程清理已落盘的 docId
  useKnowledgeUploadStore.getState().applyImportEvent({
    jobId: 'job-cancel',
    sessionId: 'sess-a',
    stage: 'done',
    docId: 'doc-x',
    pageCount: 10,
  })
  assert.equal(selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-a').length, 0)
  assert.deepEqual(discarded, [{ jobId: 'job-cancel' }, { jobId: 'job-cancel', docId: 'doc-x' }])
})

test('失败卡片支持原地重试，需复核状态正确标注，且支持启动期 pending 会话迁移', async () => {
  let attempts = 0
  stubWindow({
    importKnowledgePdfPath: async (file, sessionId) => {
      attempts += 1
      if (attempts === 1) throw new Error('网络超时')
      return { jobId: 'job-retry', fileName: file.name, sessionId }
    },
  })

  const fakePdf = { name: 'report.pdf' } as File
  useKnowledgeUploadStore.getState().dropFiles(null, [fakePdf] as unknown as FileList)
  await Promise.resolve()
  await Promise.resolve()

  useKnowledgeUploadStore.getState().bindPendingSession('sess-init')
  const failedItems = selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-init')
  assert.equal(failedItems.length, 1)
  assert.equal(failedItems[0]!.status, 'failed')
  assert.equal(failedItems[0]!.error, '网络超时')

  useKnowledgeUploadStore.getState().retryItem('sess-init', failedItems[0]!.jobId)
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(attempts, 2)
  useKnowledgeUploadStore.getState().applyImportEvent({
    jobId: 'job-retry',
    sessionId: 'sess-init',
    stage: 'done',
    docId: 'doc-2',
    pageCount: 8,
    status: 'needs-review',
  })
  const done = selectSessionUploads(useKnowledgeUploadStore.getState(), 'sess-init')[0]!
  assert.equal(done.docStatus, 'needs-review')
  assert.equal(formatUploadStageLabel(done), '8 页 · 需复核')
  assert.equal(useToastStore.getState().active, null)
})
