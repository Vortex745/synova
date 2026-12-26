import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDb } from '../db/test-db.ts'
import { insertTask, updateTask } from '../tasks/store.ts'
import type { RagImportEvent } from '../../shared/protocol.ts'
import { createRagService, parseElectronLogText } from './service.ts'
import { insertDoc, insertPassages } from './store.ts'

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const check = (): void => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('waitFor timeout'))
        return
      }
      setTimeout(check, 10)
    }
    check()
  })
}

function createService(extra?: { agentDir?: string; logFilePath?: string }) {
  const db = createTestDb()
  const service = createRagService({
    db,
    workRoot: join(tmpdir(), 'synova-rag-service-test'),
    parsePdf: async () => {
      throw new Error('parsePdf 不应在本次测试中成功')
    },
    agentDir: extra?.agentDir,
    logFilePath: extra?.logFilePath,
  })
  return { db, service }
}

test('listDocs、getDocPassages 与 removeDoc 返回完整文档与切块明细', () => {
  const { db, service } = createService()
  insertDoc(db, {
    id: 'doc-1',
    title: '论文',
    summary: '摘要',
    sourcePath: '/tmp/a.pdf',
    pageCount: 3,
    status: 'needs-review',
    formatIssues: JSON.stringify(['title_accuracy', 'chunk_integrity']),
    chunkCount: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
  })
  insertPassages(db, 'doc-1', [
    { heading: '引言', content: '第一段正文' },
    { heading: '结论', content: '第二段正文' },
  ])
  insertDoc(db, {
    id: 'doc-2',
    title: '无问题文档',
    summary: '摘要二',
    sourcePath: '/tmp/b.pdf',
    pageCount: 1,
    status: 'ok',
    formatIssues: null,
    chunkCount: 0,
    createdAt: '2026-01-02T00:00:00.000Z',
  })

  const docs = service.listDocs()
  assert.deepEqual(
    docs.map((d) => ({ id: d.id, status: d.status, formatIssues: d.formatIssues })),
    [
      { id: 'doc-2', status: 'ok', formatIssues: [] },
      { id: 'doc-1', status: 'needs-review', formatIssues: ['title_accuracy', 'chunk_integrity'] },
    ]
  )

  const detail = service.getDocPassages('doc-1')
  assert.ok(detail)
  assert.equal(detail.doc.title, '论文')
  assert.deepEqual(
    detail.passages.map((p) => ({ seq: p.seq, heading: p.heading, content: p.content })),
    [
      { seq: 0, heading: '引言', content: '第一段正文' },
      { seq: 1, heading: '结论', content: '第二段正文' },
    ]
  )
  assert.equal(service.getDocPassages('missing'), null)

  service.removeDoc('doc-1')
  assert.deepEqual(
    service.listDocs().map((doc) => doc.id),
    ['doc-2']
  )
  assert.equal(service.getDocPassages('doc-1'), null)
})

test('空库检索测试支持开关生成回答并返回耗时与重排标记', async () => {
  const { service } = createService()
  const withAnswer = await service.searchTest('问题')
  assert.deepEqual(withAnswer.passages, [])
  assert.equal(withAnswer.answer, '知识库中还没有可用的文档段落。')
  assert.equal(withAnswer.reranked, false)
  assert.ok(withAnswer.elapsedMs >= 0)

  const retrievalOnly = await service.searchTest('问题', { generateAnswer: false, skipRerank: true, topK: 5 })
  assert.deepEqual(retrievalOnly.passages, [])
  assert.equal(retrievalOnly.answer, null)
  assert.equal(retrievalOnly.reranked, false)
})

test('getOverview、listTasks 与 getLogs 汇总已有存储和日志', () => {
  const root = mkdtempSync(join(tmpdir(), 'synova-rag-obs-'))
  try {
    const agentDir = join(root, 'pi-agent')
    mkdirSync(join(agentDir, 'memory'), { recursive: true })
    writeFileSync(join(agentDir, 'MEMORY.md'), '# memory\nhello')
    writeFileSync(join(agentDir, 'memory', 'topic-a.md'), 'topic content')
    writeFileSync(join(agentDir, 'memory-index.sqlite'), 'sqlite-bytes')
    const logFilePath = join(root, 'main.log')
    writeFileSync(
      logFilePath,
      [
        '[2026-12-24 10:00:00.000] [info] (main) app starting',
        '[2026-12-24 10:01:00.000] [warn] (router) retry once',
        '[2026-12-24 10:02:00.000] [error] (rag) import failed',
        '  at parsePdf (pymupdf.ts:42)',
      ].join('\n')
    )

    const { db, service } = createService({ agentDir, logFilePath })
    insertTask(db, { id: 't-1', title: '任务一', status: 'done', createdAt: '2026-12-24T01:00:00.000Z' })
    updateTask(db, 't-1', { report: '已完成', finishedAt: '2026-12-24T01:01:00.000Z' })
    insertTask(db, { id: 't-2', title: '任务二', status: 'failed', createdAt: '2026-12-24T02:00:00.000Z' })

    const overview = service.getOverview()
    assert.equal(overview.tasksCount, 2)
    assert.equal(overview.memory.topicCount, 1)
    assert.ok(overview.memory.memoryBytes > 0)
    assert.equal(overview.memory.indexExists, true)
    assert.ok(overview.memory.indexBytes > 0)
    assert.equal(overview.ragConfig.windowChars, 600)

    const tasks = service.listTasks()
    assert.deepEqual(
      tasks.map((t) => t.id),
      ['t-2', 't-1']
    )
    assert.equal(tasks[1].report, '已完成')

    const allLogs = service.getLogs()
    assert.deepEqual(allLogs.scopes, ['main', 'rag', 'router'])
    assert.equal(allLogs.entries.length, 3)
    assert.equal(allLogs.entries[0].scope, 'rag')
    assert.match(allLogs.entries[0].message, /parsePdf/)

    const warnLogs = service.getLogs({ level: 'warn' })
    assert.deepEqual(
      warnLogs.entries.map((entry) => entry.level),
      ['error', 'warn']
    )

    const routerLogs = service.getLogs({ scope: 'router' })
    assert.equal(routerLogs.entries.length, 1)
    assert.equal(routerLogs.entries[0].message, 'retry once')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseElectronLogText 合并续行堆栈并处理无 scope 日志', () => {
  const entries = parseElectronLogText('[2026-12-24 09:00:00.001] [error] fatal error\nstack line 1\nstack line 2')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].scope, 'app')
  assert.equal(entries[0].level, 'error')
  assert.equal(entries[0].message, 'fatal error\nstack line 1\nstack line 2')
})

test('onImportEvent 扇出事件并落库导入记录，退订后不再收到', async () => {
  const { service } = createService()
  const first: RagImportEvent[] = []
  const unsubscribe = service.onImportEvent((event) => first.push(event))
  const firstJobId = service.enqueueImport('C:\\docs\\first.pdf')
  await waitFor(() => first.some((event) => event.jobId === firstJobId && event.stage === 'failed'))
  assert.deepEqual(
    first.filter((event) => event.jobId === firstJobId).map((event) => event.stage),
    ['parsing', 'failed']
  )
  const imports = service.listImports()
  assert.equal(imports.length, 1)
  assert.equal(imports[0].fileName, 'first.pdf')
  assert.equal(imports[0].status, 'failed')
  unsubscribe()

  const second: RagImportEvent[] = []
  service.onImportEvent((event) => second.push(event))
  const secondJobId = service.enqueueImport('second.pdf')
  await waitFor(() => second.some((event) => event.jobId === secondJobId && event.stage === 'failed'))
  assert.equal(
    first.some((event) => event.jobId === secondJobId),
    false
  )
})
