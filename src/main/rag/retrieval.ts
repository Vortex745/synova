import type { AppDb } from '../db/client.ts'
import { DENSE_CANDIDATES, EMBED_BATCH_SIZE, MODEL_EMBED, MODEL_RERANK, TOP_R } from './config.ts'
import type { SiliconFlowClient } from './siliconflow.ts'
import { insertEmbeddings, listEmbeddedPassages, listPassagesMissingEmbedding, type EmbeddedPassage } from './store.ts'
import { dot, fromBuffer, normalize, toBuffer } from './vector.ts'

export interface RetrievedPassage {
  id: string
  docId: string
  docTitle: string
  heading: string
  content: string
  score: number
}

export interface RetrieveOptions {
  candidates?: number
  topK?: number
  skipRerank?: boolean
  docIds?: string[]
}

export interface RetrieveWithMetaResult {
  passages: RetrievedPassage[]
  reranked: boolean
}

// RAW-RAG 的 retrieve 步：问题向量化，全库余弦取 top-K 候选；不做文档筛查、分组或 LLM 逐段打分
async function ensureEmbeddings(db: AppDb, client: SiliconFlowClient): Promise<void> {
  const missing = listPassagesMissingEmbedding(db, MODEL_EMBED)
  for (let start = 0; start < missing.length; start += EMBED_BATCH_SIZE) {
    const batch = missing.slice(start, start + EMBED_BATCH_SIZE)
    const vectors = await client.embed({ model: MODEL_EMBED, input: batch.map((passage) => passage.content) })
    insertEmbeddings(
      db,
      batch.map((passage, index) => ({
        passageId: passage.id,
        docId: passage.docId,
        model: MODEL_EMBED,
        vec: toBuffer(normalize(vectors[index])),
      }))
    )
  }
}

function toRetrieved(row: EmbeddedPassage, score: number): RetrievedPassage {
  return {
    id: row.id,
    docId: row.docId,
    docTitle: row.docTitle,
    heading: row.heading,
    content: row.content,
    score: Math.max(0, score),
  }
}

export async function retrieveWithMeta(
  db: AppDb,
  client: SiliconFlowClient,
  query: string,
  opts?: RetrieveOptions
): Promise<RetrieveWithMetaResult> {
  await ensureEmbeddings(db, client)
  const allRows = listEmbeddedPassages(db, MODEL_EMBED)
  const docIdFilter = opts?.docIds && opts.docIds.length > 0 ? new Set(opts.docIds) : null
  const rows = docIdFilter ? allRows.filter((row) => docIdFilter.has(row.docId)) : allRows
  if (rows.length === 0) return { passages: [], reranked: false }

  const [queryVector] = await client.embed({ model: MODEL_EMBED, input: [query] })
  if (queryVector === undefined) return { passages: [], reranked: false }
  const queryNorm = normalize(queryVector)

  const candidateLimit = opts?.candidates ?? DENSE_CANDIDATES
  const topK = opts?.topK ?? TOP_R
  const candidates = rows
    .map((row) => ({ row, score: dot(queryNorm, fromBuffer(row.vec, row.dim)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, candidateLimit)
  if (candidates.length === 0) return { passages: [], reranked: false }

  if (!opts?.skipRerank) {
    // RAW-RAG 的 rerank 步：一次请求把候选交给 cross-encoder，取 top-k。
    // 重排接口失败时退回向量召回 top-k，检索不整体失败。
    try {
      const results = await client.rerank({
        model: MODEL_RERANK,
        query,
        documents: candidates.map((candidate) => candidate.row.content),
        topN: topK,
      })
      const scores = new Map(results.map((result) => [result.index, result.score]))
      const reranked = candidates
        .flatMap((candidate, index) => {
          const score = scores.get(index)
          return score === undefined ? [] : [{ row: candidate.row, score }]
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, topK)
      if (reranked.length > 0) {
        return { passages: reranked.map(({ row, score }) => toRetrieved(row, score)), reranked: true }
      }
    } catch {
      // 见上：重排是增强项
    }
  }
  return { passages: candidates.slice(0, topK).map(({ row, score }) => toRetrieved(row, score)), reranked: false }
}

export async function retrieve(
  db: AppDb,
  client: SiliconFlowClient,
  query: string,
  opts?: RetrieveOptions
): Promise<RetrievedPassage[]> {
  const { passages } = await retrieveWithMeta(db, client, query, opts)
  return passages
}

// 聊天 search_knowledge 工具的检索出口：编号片段文本（文档标题·段落标题 + 正文），空库给固定提示
export async function searchKnowledgeDigest(
  db: AppDb,
  client: SiliconFlowClient,
  query: string,
  options?: { docId?: string }
): Promise<string> {
  const passages = await retrieve(db, client, query, options?.docId ? { docIds: [options.docId] } : undefined)
  if (passages.length === 0) {
    return options?.docId ? '未在指定文档中找到相关内容。' : '知识库中还没有相关内容。'
  }
  return passages.map((p, i) => `[${i + 1}] 《${p.docTitle}》· ${p.heading}\n${p.content}`).join('\n\n')
}
