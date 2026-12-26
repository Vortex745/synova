import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createTestDb } from '../db/test-db.ts'
import type { AppDb } from '../db/client.ts'
import {
  ensureRagTables,
  insertDoc,
  insertPassages,
  insertEmbeddings,
  listPassages,
  listPassagesMissingEmbedding,
} from './store.ts'
import { retrieve, searchKnowledgeDigest } from './retrieval.ts'
import { MODEL_EMBED, RAW_CHUNK_VERSION } from './config.ts'
import type { RerankResult, SiliconFlowClient } from './siliconflow.ts'
import { normalize, toBuffer } from './vector.ts'

interface FakeScript {
  embed?: (texts: string[]) => number[][]
  rerank?: (query: string, documents: string[]) => RerankResult[]
  rerankThrow?: boolean
  embedThrow?: boolean
}

function fakeClient(script: FakeScript = {}): {
  client: SiliconFlowClient
  calls: {
    embed: string[][]
    rerank: Array<{ query: string; documents: string[] }>
  }
} {
  const calls = {
    embed: [] as string[][],
    rerank: [] as Array<{ query: string; documents: string[] }>,
  }
  const client: SiliconFlowClient = {
    async chatComplete() {
      throw new Error('chatComplete not expected in retrieval tests')
    },
    async systemOne() {
      throw new Error('systemOne not expected in retrieval tests')
    },
    async embed(req) {
      calls.embed.push(req.input)
      if (script.embedThrow) throw new Error('embed down')
      return script.embed ? script.embed(req.input) : req.input.map(() => [1, 0])
    },
    async rerank(req) {
      calls.rerank.push({ query: req.query, documents: req.documents })
      if (script.rerankThrow) throw new Error('rerank down')
      return script.rerank
        ? script.rerank(req.query, req.documents)
        : req.documents.map((_, index) => ({ index, score: 1 - index / 100 }))
    },
  }
  return { client, calls }
}

function seedDoc(
  db: AppDb,
  id: string,
  title: string,
  passages: Array<{ heading: string; content: string }>,
  vectors?: number[][]
): void {
  insertDoc(db, {
    id,
    title,
    summary: '',
    sourcePath: `C:/${id}.pdf`,
    pageCount: 1,
    status: 'ok',
    formatIssues: null,
    chunkCount: passages.length,
    chunkVersion: RAW_CHUNK_VERSION,
    createdAt: '2026-01-01T00:00:00Z',
  })
  insertPassages(db, id, passages)
  if (!vectors) return
  const rows = listPassages(db, id)
  insertEmbeddings(
    db,
    rows.map((passage, index) => ({
      passageId: passage.id,
      docId: id,
      model: MODEL_EMBED,
      vec: toBuffer(normalize(vectors[index])),
    }))
  )
}

test('empty corpus returns no passages and calls no API', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  const { client, calls } = fakeClient()
  assert.deepEqual(await retrieve(db, client, '随便问'), [])
  assert.equal(calls.embed.length, 0)
  assert.equal(calls.rerank.length, 0)
})

test('dense ranking feeds the reranker and rerank order wins', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  seedDoc(
    db,
    'd1',
    '文档',
    [
      { heading: 'A', content: '甲段内容' },
      { heading: 'B', content: '乙段内容' },
      { heading: 'C', content: '丙段内容' },
    ],
    [
      [1, 0],
      [0, 1],
      [0.8, 0.2],
    ]
  )
  const { client, calls } = fakeClient({
    embed: () => [[1, 0]],
    rerank: (_query, documents) =>
      documents.map((_, index) => ({ index, score: index === 0 ? 0.1 : index === 1 ? 0.9 : 0.8 })),
  })

  const result = await retrieve(db, client, '问题', { candidates: 3, topK: 3 })

  assert.deepEqual(
    result.map((passage) => passage.heading),
    ['C', 'B', 'A']
  )
  assert.equal(calls.embed.length, 1, 'only the query is embedded')
  assert.equal(calls.rerank[0].documents.length, 3)
  assert.equal(result[0].score, 0.9)
  assert.equal('vec' in result[0], false)
})

test('missing embeddings are backfilled before retrieval', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  seedDoc(db, 'd1', '文档', [
    { heading: 'A', content: '甲段内容' },
    { heading: 'B', content: '乙段内容' },
  ])
  const { client, calls } = fakeClient({
    embed: (texts) => texts.map((text) => (text === '问题' ? [1, 0] : [0, 1])),
  })

  const result = await retrieve(db, client, '问题', { candidates: 2, topK: 2 })

  assert.equal(listPassagesMissingEmbedding(db, MODEL_EMBED).length, 0)
  assert.equal(calls.embed.length, 2, 'one backfill batch plus the query')
  assert.equal(result.length, 2)
})

test('rerank failure falls back to dense order', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  seedDoc(
    db,
    'd1',
    '文档',
    [
      { heading: 'A', content: '甲段内容' },
      { heading: 'B', content: '乙段内容' },
    ],
    [
      [1, 0],
      [0, 1],
    ]
  )
  const { client } = fakeClient({ embed: () => [[1, 0]], rerankThrow: true })

  const result = await retrieve(db, client, '问题', { candidates: 2, topK: 2 })

  assert.deepEqual(
    result.map((passage) => passage.heading),
    ['A', 'B']
  )
})

test('rerank only sees the configured candidate count', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  seedDoc(
    db,
    'd1',
    '文档',
    [
      { heading: 'A', content: '甲段内容' },
      { heading: 'B', content: '乙段内容' },
      { heading: 'C', content: '丙段内容' },
    ],
    [
      [1, 0],
      [0.9, 0.1],
      [0, 1],
    ]
  )
  const { client, calls } = fakeClient({ embed: () => [[1, 0]] })

  await retrieve(db, client, '问题', { candidates: 2, topK: 2 })

  assert.equal(calls.rerank[0].documents.length, 2)
})

test('rerank indices outside the candidate list are ignored', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  seedDoc(
    db,
    'd1',
    '文档',
    [
      { heading: 'A', content: '甲段内容' },
      { heading: 'B', content: '乙段内容' },
    ],
    [
      [1, 0],
      [0, 1],
    ]
  )
  const { client } = fakeClient({
    embed: () => [[1, 0]],
    rerank: () => [{ index: 99, score: 1 }],
  })

  const result = await retrieve(db, client, '问题', { candidates: 2, topK: 2 })

  assert.deepEqual(
    result.map((passage) => passage.heading),
    ['A', 'B']
  )
})

test('searchKnowledgeDigest formats retrieved passages for the chat tool', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  seedDoc(
    db,
    'd1',
    '工程手册',
    [
      { heading: '检索', content: '向量召回取 top-128。' },
      { heading: '重排', content: 'cross-encoder 取 top-15。' },
    ],
    [
      [1, 0],
      [0, 1],
    ]
  )
  const { client } = fakeClient({ embed: () => [[1, 0]] })

  const digest = await searchKnowledgeDigest(db, client, '问题')

  assert.match(digest, /\[1\] 《工程手册》· 检索/)
  assert.match(digest, /向量召回取 top-128/)
})

test('empty corpus digest returns the fixed line', async () => {
  const db = createTestDb()
  ensureRagTables(db)
  const { client } = fakeClient()
  assert.equal(await searchKnowledgeDigest(db, client, '问题'), '知识库中还没有相关内容。')
})
