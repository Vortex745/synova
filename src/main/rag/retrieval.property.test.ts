import assert from 'node:assert/strict'
import { asyncProperty, array, tuple, record, integer, string, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import { EMBED_BATCH_SIZE, MODEL_EMBED, RAW_CHUNK_VERSION, TOP_R } from './config.ts'
import { retrieve } from './retrieval.ts'
import {
  ensureRagTables,
  insertDoc,
  insertEmbeddings,
  insertPassages,
  listPassages,
  listPassagesMissingEmbedding,
} from './store.ts'
import type { RerankResult, SiliconFlowClient } from './siliconflow.ts'
import { normalize, toBuffer } from './vector.ts'

// 不变量：检索链的请求数、候选数与排序语义。
// - 首次回填按 EMBED_BATCH_SIZE 分批，每批不超过上限（429 事故的根因是请求预算，不是分数）；
// - 查询向量只算一次；
// - 重排只看到 ≤ candidates 个候选；
// - 重排失败必须回落到稠密余弦序，且结果不重不漏、分数非负。

const passageArb = array(
  record({
    heading: string({ minLength: 1, maxLength: 10 }),
    content: string({ minLength: 1, maxLength: 40 }),
    vec: tuple(integer({ min: -50, max: 50 }), integer({ min: -50, max: 50 })).map(([x, y]) => {
      const nx = x === 0 && y === 0 ? 1 : x
      const ny = x === 0 && y === 0 ? 0 : y
      return [nx, ny]
    }),
  }),
  { minLength: 1, maxLength: 12 }
)

function seed(
  db: ReturnType<typeof createTestDb>,
  passages: Array<{ heading: string; content: string; vec: number[] }>
): void {
  insertDoc(db, {
    id: 'd1',
    title: '随机文档',
    summary: '',
    sourcePath: 'C:/random.pdf',
    pageCount: 1,
    status: 'ok',
    formatIssues: null,
    chunkCount: passages.length,
    chunkVersion: RAW_CHUNK_VERSION,
    createdAt: '2026-01-01T00:00:00Z',
  })
  insertPassages(
    db,
    'd1',
    passages.map((passage) => ({ heading: passage.heading, content: passage.content }))
  )
  const rows = listPassages(db, 'd1')
  insertEmbeddings(
    db,
    rows.map((row, index) => ({
      passageId: row.id,
      docId: 'd1',
      model: MODEL_EMBED,
      vec: toBuffer(normalize(passages[index]!.vec)),
    }))
  )
}

function fakeClient(options: {
  queryVec: number[]
  onRerank?: (documents: string[]) => RerankResult[]
  rerankThrow?: boolean
}): SiliconFlowClient & { embedCalls: string[][] } {
  const self = {
    embedCalls: [] as string[][],
    async chatComplete() {
      throw new Error('not expected')
    },
    async systemOne() {
      throw new Error('not expected')
    },
    async embed(req: { model: string; input: string[] }): Promise<number[][]> {
      self.embedCalls.push(req.input)
      if (req.input.length === 1 && req.input[0] === 'QUERY') return [options.queryVec]
      return req.input.map(() => [1, 0])
    },
    async rerank(req: { model: string; query: string; documents: string[]; topN: number }): Promise<RerankResult[]> {
      if (options.rerankThrow) throw new Error('rerank down')
      if (options.onRerank) return options.onRerank(req.documents)
      return req.documents.map((_, index) => ({ index, score: 1 - index / 100 }))
    },
  }
  return self
}

function cosine(query: number[], vec: number[]): number {
  const q = normalize(query)
  const v = normalize(vec)
  return Math.max(0, q[0]! * v[0]! + q[1]! * v[1]!)
}

test('重排失败时回落到稠密余弦序：不重不漏、分数非负、查询只嵌入一次', async () => {
  await fcAssert(
    asyncProperty(
      passageArb,
      tuple(integer({ min: -20, max: 20 }), integer({ min: -20, max: 20 })).map(([x, y]) =>
        x === 0 && y === 0 ? [1, 0] : [x, y]
      ),
      integer({ min: 1, max: 6 }),
      async (passages, queryVec, topKRaw) => {
        const topK = Math.min(topKRaw, passages.length)
        const db = createTestDb()
        ensureRagTables(db)
        seed(db, passages)
        const client = fakeClient({ queryVec, rerankThrow: true })

        const result = await retrieve(db, client, 'QUERY', { candidates: passages.length, topK })

        assert.ok(result.length <= topK)
        assert.equal(new Set(result.map((passage) => passage.id)).size, result.length, '结果不得重复')
        assert.ok(
          result.every((passage) => passage.score >= 0),
          '分数必须非负'
        )
        assert.equal(
          client.embedCalls.filter((input) => input.length === 1 && input[0] === 'QUERY').length,
          1,
          '查询只嵌入一次'
        )

        const scores = passages.map((passage, index) => ({
          index,
          score: cosine(queryVec, passage.vec),
        }))
        const unique = new Set(scores.map((entry) => entry.score.toFixed(9))).size === scores.length
        if (unique) {
          const expected = [...scores]
            .sort((a, b) => b.score - a.score)
            .slice(0, topK)
            .map((entry) => listPassages(db, 'd1')[entry.index]!.id)
          assert.deepEqual(
            result.map((passage) => passage.id),
            expected,
            '回落序必须等于稠密余弦 top-K'
          )
        }
      }
    ),
    { numRuns: 80 }
  )
})

test('重排只收到候选子集，最终顺序由重排分数决定', async () => {
  await fcAssert(
    asyncProperty(passageArb, integer({ min: 1, max: 8 }), async (passages, candidatesRaw) => {
      const candidates = Math.min(candidatesRaw, passages.length)
      const db = createTestDb()
      ensureRagTables(db)
      seed(db, passages)
      let seen = 0
      const client = fakeClient({
        queryVec: [1, 0],
        onRerank: (documents) => {
          seen = documents.length
          return documents.map((_, index) => ({ index, score: index }))
        },
      })

      const result = await retrieve(db, client, 'QUERY', { candidates, topK: TOP_R })

      assert.equal(seen, candidates, '重排必须只看到候选数，不是全库')
      assert.equal(result.length, Math.min(TOP_R, candidates))
      for (let i = 1; i < result.length; i++) {
        assert.ok(result[i - 1]!.score >= result[i]!.score, '结果必须按重排分数降序')
      }
    }),
    { numRuns: 60 }
  )
})

test('首次回填按批次上限切分，绝不整库一发', async () => {
  await fcAssert(
    asyncProperty(integer({ min: 1, max: EMBED_BATCH_SIZE * 2 + 3 }), async (count) => {
      const passages = Array.from({ length: count }, (_, index) => ({
        heading: `H${index}`,
        content: `C${index}`,
      }))
      const db = createTestDb()
      ensureRagTables(db)
      insertDoc(db, {
        id: 'd1',
        title: '文档',
        summary: '',
        sourcePath: 'C:/x.pdf',
        pageCount: 1,
        status: 'ok',
        formatIssues: null,
        chunkCount: passages.length,
        chunkVersion: RAW_CHUNK_VERSION,
        createdAt: '2026-01-01T00:00:00Z',
      })
      insertPassages(db, 'd1', passages)
      assert.equal(listPassagesMissingEmbedding(db, MODEL_EMBED).length, count)

      const client = fakeClient({
        queryVec: [1, 0],
        onRerank: (documents) => documents.map((_, index) => ({ index, score: 1 })),
      })
      await retrieve(db, client, 'QUERY', { candidates: 5, topK: 5 })

      const backfillBatches = client.embedCalls.filter((input) => !(input.length === 1 && input[0] === 'QUERY'))
      assert.equal(backfillBatches.length, Math.ceil(count / EMBED_BATCH_SIZE))
      assert.ok(backfillBatches.every((batch) => batch.length <= EMBED_BATCH_SIZE))
      assert.equal(
        backfillBatches.reduce((total, batch) => total + batch.length, 0),
        count
      )
      assert.equal(listPassagesMissingEmbedding(db, MODEL_EMBED).length, 0, '回填后不得再有缺口')
    }),
    { numRuns: 20 }
  )
})
