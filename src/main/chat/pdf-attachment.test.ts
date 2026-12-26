import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'vitest'
import { createDb } from '../db/client.ts'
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
import { searchKnowledgeDigest } from '../rag/retrieval.ts'
import { ensureRagTables, getImport, insertDocBundle, insertImport, updateImport } from '../rag/store.ts'
import { normalize, toBuffer } from '../rag/vector.ts'
import type { SiliconFlowClient } from '../rag/siliconflow.ts'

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
})
