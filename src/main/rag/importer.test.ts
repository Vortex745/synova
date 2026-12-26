import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createTestDb } from '../db/test-db.ts'
import type { AppDb } from '../db/client.ts'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ensureRagTables,
  listDocs,
  listPassages,
  getDoc,
  getImport,
  insertDoc,
  insertPassages,
  insertEmbeddings,
  listEmbeddedPassages,
} from './store.ts'
import { createImportQueue, rechunkLegacyDocs, sanitizeOcrText } from './importer.ts'
import {
  MODEL_OCR,
  MODEL_DECISION,
  MODEL_EMBED,
  OCR_MIN_TEXT_CHARS,
  RAW_CHUNK_VERSION,
  WINDOW_CHARS,
} from './config.ts'
import type { SiliconFlowClient, SystemOneAnswer } from './siliconflow.ts'
import type { RagImportEvent } from '../../shared/protocol.ts'
import { normalize, toBuffer } from './vector.ts'

interface FakeScript {
  judge?: Record<string, number> | 'throw'
  ocr?: string
  embed?: 'throw'
}

function fakeClient(script: FakeScript = {}): {
  client: SiliconFlowClient
  chatCalls: Array<{ model: string }>
  judgeCalls: Array<{ model: string; state: unknown }>
  embedCalls: Array<{ model: string; input: string[] }>
} {
  const chatCalls: Array<{ model: string }> = []
  const judgeCalls: Array<{ model: string; state: unknown }> = []
  const embedCalls: Array<{ model: string; input: string[] }> = []
  const client: SiliconFlowClient = {
    async chatComplete(req) {
      chatCalls.push({ model: req.model })
      if (req.model === MODEL_OCR) return script.ocr ?? '这是扫描页的OCR文本。'
      throw new Error('chatComplete only expected for OCR in import tests')
    },
    async systemOne(req) {
      judgeCalls.push({ model: req.model, state: req.state })
      if (script.judge === 'throw') throw new Error('judge down')
      const answers: Record<string, SystemOneAnswer> = {}
      for (const [key, value] of Object.entries(script.judge ?? {})) {
        answers[key] = { type: 'noul', noul: value }
      }
      return answers
    },
    async embed(req) {
      embedCalls.push({ model: req.model, input: req.input })
      if (script.embed === 'throw') throw new Error('embed down')
      return req.input.map((_, index) => [1, index + 1])
    },
    async rerank() {
      throw new Error('rerank not expected in import tests')
    },
  }
  return { client, chatCalls, judgeCalls, embedCalls }
}

const LONG_TEXT = '这是文本层的长内容。'.repeat(40)

function fakeParsePdf(pages: Array<{ text: string }>) {
  return async (_pdfPath: string, outDir: string) => {
    mkdirSync(outDir, { recursive: true })
    return {
      pageCount: pages.length,
      pages: pages.map((page, index) => {
        const imagePath = join(outDir, `page-${index}.png`)
        writeFileSync(imagePath, 'PNGDATA')
        return { index, imagePath, text: page.text }
      }),
    }
  }
}

function setup(script: FakeScript = {}, pages: Array<{ text: string }> = [{ text: LONG_TEXT }]) {
  const db = createTestDb()
  ensureRagTables(db)
  const { client, chatCalls, judgeCalls, embedCalls } = fakeClient(script)
  const events: RagImportEvent[] = []
  const queue = createImportQueue({
    db,
    client,
    parsePdf: fakeParsePdf(pages),
    onEvent: (event) => events.push(event),
    workRoot: join(tmpdir(), 'rag-importer-test'),
  })
  return { db, queue, events, chatCalls, judgeCalls, embedCalls }
}

function waitFor(events: RagImportEvent[], stage: string, timeoutMs = 3000): Promise<void> {
  return waitForPredicate(() => events.some((e) => e.stage === stage), timeoutMs)
}

function waitForPredicate(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (predicate()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout waiting for condition'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

test('mixed pages: text-layer page skips OCR, scanned page goes to DeepSeek-OCR, doc lands ok', async () => {
  const longText = '字'.repeat(OCR_MIN_TEXT_CHARS + 10)
  const { db, queue, events, chatCalls, judgeCalls, embedCalls } = setup(
    { judge: { title_accuracy: 0.9, chunk_integrity: 0.9, structure_clarity: 0.9 } },
    [{ text: longText }, { text: 'x' }]
  )
  const jobId = queue.enqueue('C:/论文.pdf')
  await waitFor(events, 'done')

  assert.equal(chatCalls.filter((call) => call.model === MODEL_OCR).length, 1)
  assert.equal(chatCalls.length, 1, 'no LLM summary call any more')
  assert.equal(judgeCalls.length, 1)
  assert.equal(judgeCalls[0].model, MODEL_DECISION)
  assert.equal(embedCalls[0].model, MODEL_EMBED)

  const docs = listDocs(db)
  assert.equal(docs.length, 1)
  const doc = docs[0]
  assert.equal(doc.status, 'ok')
  assert.equal(doc.chunkVersion, RAW_CHUNK_VERSION)
  assert.equal(doc.pageCount, 2)
  assert.ok(doc.summary.length <= 120)
  assert.equal(doc.chunkCount, listPassages(db, doc.id).length)
  assert.equal(listEmbeddedPassages(db, MODEL_EMBED).length, doc.chunkCount)

  const stages = [...new Set(events.map((e) => e.stage))]
  assert.deepEqual(stages, ['parsing', 'extracting', 'chunking', 'indexing', 'judging', 'done'])
  assert.ok(events.some((e) => e.pageDone === 1 && e.pageCount === 2))
  assert.equal(
    events.some((e) => e.jobId === jobId),
    true
  )
  assert.equal(getImport(db, jobId)?.status, 'done')
})

test('judgement below threshold marks needs-review with the failing question names', async () => {
  const { db, queue, events } = setup(
    { judge: { title_accuracy: 0.95, chunk_integrity: 0.3, structure_clarity: 0.8 } },
    [{ text: LONG_TEXT }]
  )
  queue.enqueue('C:/t.pdf')
  await waitFor(events, 'done')
  const doc = listDocs(db)[0]
  assert.equal(doc.status, 'needs-review')
  assert.deepEqual(JSON.parse(doc.formatIssues ?? '[]'), ['chunk_integrity'])
})

test('judge API failure degrades to unverified without failing the import', async () => {
  const { db, queue, events } = setup({ judge: 'throw' }, [{ text: LONG_TEXT }])
  queue.enqueue('C:/t.pdf')
  await waitFor(events, 'done')
  const doc = listDocs(db)[0]
  assert.equal(doc.status, 'unverified')
  assert.equal(getImport(db, getImportIds(db)[0])?.status, 'done')
})

test('embedding failure fails the import and persists no doc', async () => {
  const { db, queue, events } = setup({ embed: 'throw' }, [{ text: LONG_TEXT }])
  queue.enqueue('C:/t.pdf')
  await waitFor(events, 'failed')
  assert.deepEqual(listDocs(db), [])
  assert.match(getImport(db, getImportIds(db)[0])?.message ?? '', /embed down/)
})

function getImportIds(db: AppDb): string[] {
  return (db.$client.prepare('SELECT id FROM rag_imports').all() as Array<{ id: string }>).map((r) => r.id)
}

test('OCR grounding layout markers are stripped from passage content', () => {
  assert.equal(
    sanitizeOcrText(
      '<|ref|>title<|/ref|><|det|>[[132, 107, 841, 131]]<|/det|>\n# 标题\n<|ref|>text<|/ref|><|det|>[[1, 2, 3, 4]]<|/det|>\n正文内容。'
    ),
    '# 标题\n正文内容。'
  )
})

test('parse failure fails the import with the error message and persists no doc', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  const { client } = fakeClient()
  const events: RagImportEvent[] = []
  const queue = createImportQueue({
    db,
    client,
    parsePdf: async () => {
      throw new Error('python not found')
    },
    onEvent: (event) => events.push(event),
    workRoot: join(tmpdir(), 'rag-importer-test'),
  })
  queue.enqueue('C:/bad.pdf')
  await waitFor(events, 'failed')
  assert.deepEqual(listDocs(db), [])
  const failed = getImport(db, getImportIds(db)[0])
  assert.equal(failed?.status, 'failed')
  assert.match(failed?.message ?? '', /python not found/)
})

test('two enqueued jobs run sequentially, not interleaved', async () => {
  const { db, queue, events } = setup(
    { judge: { title_accuracy: 0.9, chunk_integrity: 0.9, structure_clarity: 0.9 } },
    [{ text: LONG_TEXT }]
  )
  const first = queue.enqueue('C:/1.pdf')
  const second = queue.enqueue('C:/2.pdf')
  await waitForPredicate(() => events.some((e) => e.jobId === second && e.stage === 'done'))
  const firstDoneIndex = events.findIndex((e) => e.jobId === first && e.stage === 'done')
  const secondStartIndex = events.findIndex((e) => e.jobId === second && e.stage === 'parsing')
  assert.ok(
    firstDoneIndex >= 0 && secondStartIndex > firstDoneIndex,
    'second job must start only after the first is done'
  )
  assert.equal(listDocs(db).length, 2)
})

test('legacy passages are re-chunked into windows once at startup', () => {
  const db = createTestDb()
  ensureRagTables(db)
  insertDoc(db, {
    id: 'd1',
    title: '旧文档',
    summary: '摘要',
    sourcePath: 'C:/old.pdf',
    pageCount: 1,
    status: 'ok',
    formatIssues: null,
    chunkCount: 1,
    createdAt: '2026-01-01T00:00:00Z',
  })
  const content = '旧段落内容。'.repeat(300)
  insertPassages(db, 'd1', [{ heading: '旧标题', content }])
  const old = listPassages(db, 'd1')
  insertEmbeddings(db, [{ passageId: old[0].id, docId: 'd1', model: 'old-model', vec: toBuffer(normalize([1, 0])) }])

  rechunkLegacyDocs(db)

  const doc = getDoc(db, 'd1')
  assert.equal(doc?.chunkVersion, RAW_CHUNK_VERSION)
  assert.ok((doc?.chunkCount ?? 0) > 1)
  const windows = listPassages(db, 'd1')
  assert.equal(windows.length, doc?.chunkCount)
  assert.ok(windows.every((window) => window.content.length <= WINDOW_CHARS))
  assert.equal(windows[0].heading, '旧标题')
  assert.deepEqual(listEmbeddedPassages(db, 'old-model'), [])

  const countAfterFirstRun = windows.length
  rechunkLegacyDocs(db)
  assert.equal(listPassages(db, 'd1').length, countAfterFirstRun)
})

test('completed doc keeps source path and can be read back by id', async () => {
  const { db, queue, events } = setup(
    { judge: { title_accuracy: 0.9, chunk_integrity: 0.9, structure_clarity: 0.9 } },
    [{ text: LONG_TEXT }]
  )
  queue.enqueue('C:/论文.pdf')
  await waitFor(events, 'done')
  const doc = listDocs(db)[0]
  assert.equal(doc.sourcePath, 'C:/论文.pdf')
  assert.ok(getDoc(db, doc.id))
})
