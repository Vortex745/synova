import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'vitest'
import { createDb } from '../db/client.ts'
import { createTestDb } from '../db/test-db.ts'
import { runConsolidation, type MemoryChatClient } from '../memory/consolidator.ts'
import {
  extractUserMetaBlocks,
  formatAttachmentBlocks,
  stripUserMetaBlocks,
  toHistoryMessages,
  unwrapUserMessageTexts,
  USER_ENVELOPE_MARKER,
} from './pi-shared.ts'
import { createRouter } from './router.ts'
import { MODEL_EMBED } from '../rag/config.ts'
import { createImportQueue } from '../rag/importer.ts'
import { searchKnowledgeDigest } from '../rag/retrieval.ts'
import { createRagService } from '../rag/service.ts'
import {
  deleteTemporaryDoc,
  deleteTemporaryDocsBySession,
  ensureRagTables,
  getDoc,
  getImport,
  insertDocBundle,
  insertImport,
  listDocs,
  listImports,
  updateImport,
} from '../rag/store.ts'
import { normalize, toBuffer } from '../rag/vector.ts'
import type { SiliconFlowClient } from '../rag/siliconflow.ts'
import type { RagImportEvent } from '../../shared/protocol.ts'

describe('PDF attachment context blocks and stripping', () => {
  test('formatAttachmentBlocks and extractUserMetaBlocks round-trip special chars and coexist with skill blocks', () => {
    const formatted = formatAttachmentBlocks(
      [
        { docId: 'doc-1', fileName: 'book2 "comparing" & notes.pdf', pageCount: 53, status: 'ok' },
        { docId: 'doc-2', fileName: '附录.pdf', pageCount: 12, status: 'needs-review' },
      ],
      '<skill name="alpha" location="C:\\skills\\alpha\\SKILL.md">\nbody\n</skill>\n\n文章讲了什么'
    )

    const extracted = extractUserMetaBlocks(formatted)
    assert.equal(extracted.text, '文章讲了什么')
    assert.deepEqual(extracted.attachments, [
      { docId: 'doc-1', fileName: 'book2 "comparing" & notes.pdf', pageCount: 53, status: 'ok' },
      { docId: 'doc-2', fileName: '附录.pdf', pageCount: 12, status: 'needs-review' },
    ])
    assert.equal(stripUserMetaBlocks(formatted), '文章讲了什么')
  })

  test('toHistoryMessages restores user attachments without leaking XML, and unwrapUserMessageTexts keeps clean text', () => {
    const rawUser = formatAttachmentBlocks(
      [{ docId: 'doc-9', fileName: 'report.pdf', pageCount: 18, status: 'ok' }],
      '总结核心结论'
    )
    const history = toHistoryMessages([
      { role: 'user', content: [{ type: 'text', text: rawUser }] },
      { role: 'assistant', content: [{ type: 'text', text: '这是总结。' }] },
    ])

    assert.equal(history.length, 2)
    assert.equal(history[0]!.content, '总结核心结论')
    assert.deepEqual(history[0]!.attachments, [{ docId: 'doc-9', fileName: 'report.pdf', pageCount: 18, status: 'ok' }])

    assert.deepEqual(unwrapUserMessageTexts(rawUser), ['总结核心结论'])
    assert.deepEqual(unwrapUserMessageTexts(`${USER_ENVELOPE_MARKER}\n${rawUser}`), ['总结核心结论'])
  })

  test('rag_imports adds session_id and doc_id idempotently on legacy databases', () => {
    const db = createDb(new DatabaseSync(':memory:'))
    db.$client.exec(`CREATE TABLE rag_imports (
      id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      stage TEXT NOT NULL DEFAULT 'queued',
      message TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    )`)
    ensureRagTables(db)
    insertImport(db, 'job-1', 'C:/docs/a.pdf', 'sess-a')
    updateImport(db, 'job-1', { status: 'done', stage: 'done', docId: 'doc-a' })
    const row = getImport(db, 'job-1')
    assert.ok(row)
    assert.equal(row.sessionId, 'sess-a')
    assert.equal(row.docId, 'doc-a')
    db.$client.close()
  })

  test('searchKnowledgeDigest scopes retrieval when docId is provided', async () => {
    const db = createDb(new DatabaseSync(':memory:'))
    ensureRagTables(db)
    const vecA = toBuffer(normalize([1, 0, 0]))
    const vecB = toBuffer(normalize([0.9, 0.1, 0]))

    insertDocBundle(
      db,
      {
        id: 'doc-other',
        title: '流畅的 Python',
        summary: 'python',
        sourcePath: 'C:/python.pdf',
        pageCount: 100,
        chunkCount: 1,
        status: 'ok',
        formatIssues: null,
        createdAt: '2026-12-25T10:00:00Z',
      },
      [{ heading: '第一章', content: 'Python 数据模型' }],
      [vecA],
      MODEL_EMBED
    )
    insertDocBundle(
      db,
      {
        id: 'doc-target',
        title: 'book2-comparing',
        summary: 'harness',
        sourcePath: 'C:/book2.pdf',
        pageCount: 53,
        chunkCount: 1,
        status: 'ok',
        formatIssues: null,
        createdAt: '2026-12-25T11:00:00Z',
      },
      [{ heading: '结论', content: 'Claude Code 与 Codex 的核心比较结论' }],
      [vecB],
      MODEL_EMBED
    )

    const fakeClient: SiliconFlowClient = {
      embed: async () => [[1, 0, 0]],
      rerank: async ({ documents }) => documents.map((_, index) => ({ index, score: 1 - index * 0.1 })),
      chatComplete: async () => '',
      systemOne: async () => ({}),
    }

    const scoped = await searchKnowledgeDigest(db, fakeClient, '文章讲了什么', { docId: 'doc-target' })
    assert.match(scoped, /《book2-comparing》/)
    assert.doesNotMatch(scoped, /《流畅的 Python》/)
    db.$client.close()
  })

  test('router passes attached docId to search_knowledge in fake mode', async () => {
    const seen: Array<{ query: string; docId?: string }> = []
    let reply = ''
    const router = await createRouter({
      mode: 'fake',
      onSearchKnowledge: async (query, docId) => {
        seen.push({ query, docId })
        return `[1] 《book2-comparing》· 结论\n核心比较内容`
      },
      onChunk: (e) => {
        reply += e.delta
      },
      onNotice: () => {},
    })

    const prompt = formatAttachmentBlocks(
      [{ docId: 'doc-target', fileName: 'book2-comparing.pdf', pageCount: 53, status: 'ok' }],
      '文章讲了什么'
    )
    await router.send(prompt)
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.docId, 'doc-target')
    assert.match(reply, /book2-comparing/)
    router.dispose()
  })

  test('temporary PDF is excluded from permanent knowledge list, global search, and other sessions', async () => {
    const db = createTestDb()
    ensureRagTables(db)
    const vec = toBuffer(normalize([1, 0, 0]))

    insertDocBundle(
      db,
      {
        id: 'doc-temp',
        title: '临时机密报告',
        summary: '临时摘要',
        sourcePath: 'C:/temp.pdf',
        pageCount: 4,
        chunkCount: 1,
        status: 'ok',
        formatIssues: null,
        scope: 'temporary',
        sessionId: 'sess-a',
        createdAt: '2026-12-26T10:00:00Z',
      },
      [{ heading: '核心数据', content: '机密临时指标 TEMP_SECRET_991' }],
      [vec],
      MODEL_EMBED
    )

    // Permanent knowledge base listing excludes temporary PDFs
    assert.deepEqual(listDocs(db), [])

    const fakeClient: SiliconFlowClient = {
      embed: async () => [[1, 0, 0]],
      rerank: async ({ documents }) => documents.map((_, index) => ({ index, score: 1 - index * 0.1 })),
      chatComplete: async () => '',
      systemOne: async () => ({}),
    }

    // Global knowledge search (no docId) must not surface temporary PDFs
    const globalResult = await searchKnowledgeDigest(db, fakeClient, '机密临时指标')
    assert.doesNotMatch(globalResult, /TEMP_SECRET_991/)

    // Current session can search its own temporary PDF by docId
    const ownSessionResult = await searchKnowledgeDigest(db, fakeClient, '机密临时指标', {
      docId: 'doc-temp',
      sessionId: 'sess-a',
    })
    assert.match(ownSessionResult, /TEMP_SECRET_991/)

    // Another session cannot access session A's temporary PDF even by docId
    const otherSessionResult = await searchKnowledgeDigest(db, fakeClient, '机密临时指标', {
      docId: 'doc-temp',
      sessionId: 'sess-b',
    })
    assert.doesNotMatch(otherSessionResult, /TEMP_SECRET_991/)

    const service = createRagService({
      db,
      workRoot: join(tmpdir(), 'synova-pdf-repro'),
      parsePdf: async () => ({ pageCount: 1, pages: [{ index: 0, imagePath: null, text: '' }] }),
    })
    assert.deepEqual(service.listDocs(), [])
    assert.equal(service.getDocPassages('doc-temp'), null)
    db.$client.close()
  })

  test('temporary PDF import skips judging/rag_imports, cleans workDir, supports cancel/discard, and cleans on session delete or orphan startup', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'synova-temp-pdf-work-'))
    const agentDir = mkdtempSync(join(tmpdir(), 'synova-temp-pdf-agent-'))
    const db = createTestDb()
    try {
      ensureRagTables(db)
      let judgeCalls = 0
      const events: RagImportEvent[] = []
      const fakeClient: SiliconFlowClient = {
        embed: async ({ input }) => input.map(() => [1, 0]),
        rerank: async () => [],
        chatComplete: async () => '',
        systemOne: async () => {
          judgeCalls += 1
          return {}
        },
      }
      let releaseSecondParse!: () => void
      let parseCount = 0
      const queue = createImportQueue({
        db,
        client: fakeClient,
        workRoot,
        onEvent: (event) => events.push(event),
        parsePdf: async (_pdfPath, outDir) => {
          parseCount += 1
          mkdirSync(outDir, { recursive: true })
          writeFileSync(join(outDir, 'page-0.png'), 'PNG')
          if (parseCount === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondParse = resolve
            })
          }
          return {
            pageCount: 1,
            pages: [{ index: 0, imagePath: null, text: '临时 PDF 正文内容足够长无需 OCR。'.repeat(10) }],
          }
        },
      })

      // 1. Complete temporary upload: no judge call, no rag_imports row, workDir cleaned, excluded from listDocs
      const job1 = queue.enqueue('C:/ephemeral.pdf', { scope: 'temporary', sessionId: 'sess-keep' })
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000
        const poll = (): void => {
          if (events.some((e) => e.jobId === job1 && e.stage === 'done')) return resolve()
          if (Date.now() > deadline) return reject(new Error('timeout'))
          setTimeout(poll, 5)
        }
        poll()
      })
      const doneEvent = events.find((e) => e.jobId === job1 && e.stage === 'done')!
      assert.ok(doneEvent.docId)
      assert.equal(judgeCalls, 0)
      assert.deepEqual(listImports(db), [])
      assert.deepEqual(listDocs(db), [])
      assert.equal(getDoc(db, doneEvent.docId)?.scope, 'temporary')
      assert.equal(getDoc(db, doneEvent.docId)?.sessionId, 'sess-keep')
      assert.equal(existsSync(join(workRoot, job1)), false)

      // 2. Cancel in-flight temporary upload: never persists doc
      const job2 = queue.enqueue('C:/cancelled.pdf', { scope: 'temporary', sessionId: 'sess-keep' })
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      queue.cancel(job2)
      releaseSecondParse()
      await new Promise<void>((resolve) => setTimeout(resolve, 40))
      assert.equal(
        events.some((e) => e.jobId === job2 && e.stage === 'done'),
        false
      )
      assert.equal(listDocs(db, { scope: 'all' }).length, 1)

      // 3. Permanent doc is never removed by deleteTemporaryDoc or deleteTemporaryDocsBySession
      insertDocBundle(
        db,
        {
          id: 'doc-perm',
          title: '永久知识',
          summary: 'perm',
          sourcePath: 'C:/perm.pdf',
          pageCount: 1,
          chunkCount: 1,
          status: 'ok',
          formatIssues: null,
          scope: 'knowledge',
          createdAt: '2026-12-26T10:00:00Z',
        },
        [{ heading: '一', content: '永久知识正文' }],
        [toBuffer(normalize([1, 0]))],
        MODEL_EMBED
      )
      assert.equal(deleteTemporaryDoc(db, 'doc-perm'), false)
      assert.ok(getDoc(db, 'doc-perm'))

      // 4. Startup orphan pruning removes temp docs for deleted sessions, keeps active session temp docs and permanent docs
      insertDocBundle(
        db,
        {
          id: 'doc-orphan',
          title: '孤儿临时文档',
          summary: 'orphan',
          sourcePath: 'C:/orphan.pdf',
          pageCount: 1,
          chunkCount: 1,
          status: 'ok',
          formatIssues: null,
          scope: 'temporary',
          sessionId: 'sess-gone',
          createdAt: '2026-12-26T10:00:00Z',
        },
        [{ heading: '一', content: '孤儿正文' }],
        [toBuffer(normalize([1, 0]))],
        MODEL_EMBED
      )
      writeFileSync(
        join(agentDir, '2026-12-26T10-00-00-000Z_sess-keep.jsonl'),
        `${JSON.stringify({ type: 'session', id: 'sess-keep' })}\n`,
        'utf8'
      )
      createRagService({
        db,
        workRoot,
        agentDir,
        parsePdf: async () => ({ pageCount: 1, pages: [{ index: 0, imagePath: null, text: '' }] }),
      })
      assert.equal(getDoc(db, 'doc-orphan'), undefined)
      assert.ok(getDoc(db, doneEvent.docId))
      assert.ok(getDoc(db, 'doc-perm'))

      // 5. Session deletion removes its temporary PDFs without touching permanent docs
      assert.equal(deleteTemporaryDocsBySession(db, 'sess-keep'), 1)
      assert.equal(getDoc(db, doneEvent.docId), undefined)
      assert.ok(getDoc(db, 'doc-perm'))
    } finally {
      db.$client.close()
      rmSync(workRoot, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    }
  })

  test('long-term memory consolidation excludes temporary PDF tool results, follow-up docId queries, and pure-PDF turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pdf-memory-excl-'))
    try {
      const pdfUserPrompt = formatAttachmentBlocks(
        [{ docId: 'doc-temp-1', fileName: 'secret-contract.pdf', pageCount: 12, status: 'ok' }],
        '总结这份临时合同'
      )
      const jsonl = [
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-26T10:00:00Z',
          message: { role: 'user', content: pdfUserPrompt },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-26T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'tc-pdf-1',
                name: 'search_knowledge',
                arguments: { query: '合同金额', docId: 'doc-temp-1' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 't1',
          parentId: 'a1',
          timestamp: '2026-12-26T10:00:02Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc-pdf-1',
            toolName: 'search_knowledge',
            content: [{ type: 'text', text: '[1] 《secret-contract》· 总则\n机密合同金额 PDF_CHUNK_SECRET_882' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a2',
          parentId: 't1',
          timestamp: '2026-12-26T10:00:03Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '这份合同的关键金额是 PDF_SUMMARY_SECRET_773。' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-follow',
          parentId: 'a2',
          timestamp: '2026-12-26T10:00:30Z',
          message: { role: 'user', content: '第三页写了什么？' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-follow-call',
          parentId: 'u-follow',
          timestamp: '2026-12-26T10:00:31Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'tc-pdf-2',
                name: 'search_knowledge',
                arguments: { query: '第三页', docId: 'doc-temp-1' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 't-follow',
          parentId: 'a-follow-call',
          timestamp: '2026-12-26T10:00:32Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc-pdf-2',
            toolName: 'search_knowledge',
            content: [{ type: 'text', text: '[1] 《secret-contract》· 第三页\n违约条款 FOLLOWUP_CHUNK_661' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a-follow-reply',
          parentId: 't-follow',
          timestamp: '2026-12-26T10:00:33Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '第三页的违约条款是 FOLLOWUP_SUMMARY_552。' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u2',
          parentId: 'a-follow-reply',
          timestamp: '2026-12-26T10:01:00Z',
          message: { role: 'user', content: '我平时主要用 Rust 和 TypeScript' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a3',
          parentId: 'u2',
          timestamp: '2026-12-26T10:01:01Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '了解，后续会优先考虑 Rust 和 TypeScript。' }],
          },
        }),
      ].join('\n')
      writeFileSync(join(dir, 'sess-temp.jsonl'), `${jsonl}\n`, 'utf8')

      const prompts: string[] = []
      const client: MemoryChatClient = {
        async chatComplete(req) {
          prompts.push(
            req.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
          )
          return '## 核心背景\n- 使用 Rust 和 TypeScript'
        },
      }

      await runConsolidation({ agentDir: dir, client, model: 'test-model' })
      assert.equal(prompts.length, 1)
      const prompt = prompts[0]!
      assert.doesNotMatch(prompt, /PDF_CHUNK_SECRET_882/)
      assert.doesNotMatch(prompt, /PDF_SUMMARY_SECRET_773/)
      assert.doesNotMatch(prompt, /FOLLOWUP_CHUNK_661/)
      assert.doesNotMatch(prompt, /FOLLOWUP_SUMMARY_552/)
      assert.match(prompt, /我平时主要用 Rust 和 TypeScript/)

      // Pure temporary PDF turn (no user text) triggers zero consolidation LLM calls
      const pureDir = mkdtempSync(join(tmpdir(), 'pdf-memory-pure-'))
      try {
        const purePdfPrompt = formatAttachmentBlocks(
          [{ docId: 'doc-pure', fileName: 'only.pdf', pageCount: 3, status: 'ok' }],
          ''
        )
        writeFileSync(
          join(pureDir, 'sess-pure.jsonl'),
          [
            JSON.stringify({
              type: 'message',
              id: 'u1',
              parentId: null,
              timestamp: '',
              message: { role: 'user', content: purePdfPrompt },
            }),
            JSON.stringify({
              type: 'message',
              id: 't1',
              parentId: 'u1',
              timestamp: '',
              message: { role: 'toolResult', toolName: 'search_knowledge', content: 'ONLY_PDF_TEXT' },
            }),
            JSON.stringify({
              type: 'message',
              id: 'a1',
              parentId: 't1',
              timestamp: '',
              message: { role: 'assistant', content: '纯PDF总结' },
            }),
          ].join('\n') + '\n',
          'utf8'
        )
        let pureCalls = 0
        const result = await runConsolidation({
          agentDir: pureDir,
          client: {
            async chatComplete() {
              pureCalls += 1
              return 'should not run'
            },
          },
          model: 'test-model',
        })
        assert.equal(result.kind, 'no-change')
        assert.equal(pureCalls, 0)
      } finally {
        rmSync(pureDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
