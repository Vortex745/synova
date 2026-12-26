import { openSync, readSync, closeSync, statSync, existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { AppDb } from '../db/client.ts'
import type {
  AdminLogEntry,
  AdminLogsResponse,
  AdminMemoryStats,
  AdminOverviewResponse,
  AdminTaskRecord,
  RagDocInfo,
  RagGetPassagesResponse,
  RagImportEvent,
  RagImportRecord,
  RagSearchTestOptions,
  RagSearchTestResponse,
} from '../../shared/protocol.ts'
import { MEMORY_INDEX_FILE_NAME } from '../memory/fts-index.ts'
import { MEMORY_TOPICS_DIR } from '../memory/store.ts'
import { getModelSlotConfig, getRagRuntimeFromSettings } from '../models/service.ts'
import { listTasks } from '../tasks/store.ts'
import { answerQuestion } from './answer.ts'
import { DENSE_CANDIDATES, MODEL_DECISION, TOP_R, WINDOW_CHARS, WINDOW_OVERLAP } from './config.ts'
import { createImportQueue, rechunkLegacyDocs } from './importer.ts'
import type { ParseResult } from './pymupdf.ts'
import { retrieveWithMeta } from './retrieval.ts'
import { createRagClientFromSettings } from './siliconflow.ts'
import {
  deleteDoc,
  deleteTemporaryDoc,
  deleteTemporaryDocsBySession,
  getDoc,
  listDocs,
  listImports,
  listPassages,
  pruneOrphanTemporaryDocs,
  type RagDoc,
} from './store.ts'

// 后台治理与观测业务服务：与 Electron 无关（不 import electron），供本地 HTTP 后台、桌面上传 IPC 与测试调用
export interface AdminRagService {
  getOverview(): AdminOverviewResponse
  listDocs(): RagDocInfo[]
  getDocPassages(docId: string): RagGetPassagesResponse | null
  listImports(): RagImportRecord[]
  enqueueImport(filePath: string, sessionId?: string): string
  enqueueTemporaryPdf(filePath: string, sessionId?: string): string
  discardTemporaryPdf(params: { jobId?: string; docId?: string }): void
  removeTemporaryDocsBySession(sessionId: string): number
  removeDoc(docId: string): void
  searchTest(query: string, options?: RagSearchTestOptions): Promise<RagSearchTestResponse>
  listTasks(): AdminTaskRecord[]
  getLogs(params?: { scope?: string; level?: string; limit?: number }): AdminLogsResponse
  onImportEvent(listener: (event: RagImportEvent) => void): () => void
}

const LOG_TAIL_MAX_BYTES = 256 * 1024
const LOG_DEFAULT_LIMIT = 200
const LOG_MAX_LIMIT = 500
const LOG_LINE_RE = /^\[([^\]]+)\]\s+\[([a-zA-Z]+)\]\s+(?:\(([^)]+)\)\s+)?(.*)$/

function mapDocInfo(doc: RagDoc): RagDocInfo {
  return {
    id: doc.id,
    title: doc.title,
    summary: doc.summary,
    pageCount: doc.pageCount,
    chunkCount: doc.chunkCount,
    status: doc.status,
    formatIssues: JSON.parse(doc.formatIssues ?? '[]') as string[],
    createdAt: doc.createdAt,
  }
}

function safeFileSize(filePath: string): number {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  return stat?.isFile() ? stat.size : 0
}

function readMemoryStats(agentDir: string | undefined, logFilePath: string): AdminMemoryStats {
  if (!agentDir) {
    return { memoryBytes: 0, topicCount: 0, indexBytes: 0, indexExists: false, logFilePath }
  }
  const memoryBytes = safeFileSize(join(agentDir, 'MEMORY.md'))
  const topicsDir = join(agentDir, MEMORY_TOPICS_DIR)
  let topicCount = 0
  if (existsSync(topicsDir)) {
    try {
      topicCount = readdirSync(topicsDir).filter((name) => name.endsWith('.md')).length
    } catch {
      topicCount = 0
    }
  }
  const indexPath = join(agentDir, MEMORY_INDEX_FILE_NAME)
  const indexStat = statSync(indexPath, { throwIfNoEntry: false })
  return {
    memoryBytes,
    topicCount,
    indexBytes: indexStat?.isFile() ? indexStat.size : 0,
    indexExists: Boolean(indexStat?.isFile()),
    logFilePath,
  }
}

function readTailText(filePath: string, maxBytes: number): string {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size === 0) return ''
  const bytesToRead = Math.min(stat.size, maxBytes)
  const offset = stat.size - bytesToRead
  const buf = Buffer.allocUnsafe(bytesToRead)
  const fd = openSync(filePath, 'r')
  try {
    readSync(fd, buf, 0, bytesToRead, offset)
  } finally {
    closeSync(fd)
  }
  let text = buf.toString('utf8')
  if (offset > 0) {
    const firstNewline = text.indexOf('\n')
    if (firstNewline >= 0) text = text.slice(firstNewline + 1)
  }
  return text
}

export function parseElectronLogText(text: string): AdminLogEntry[] {
  const entries: AdminLogEntry[] = []
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (!line) continue
    const match = LOG_LINE_RE.exec(line)
    if (match) {
      entries.push({
        timestamp: match[1],
        level: match[2].toLowerCase(),
        scope: match[3] ?? 'app',
        message: match[4],
        raw: line,
      })
    } else if (entries.length > 0) {
      const prev = entries[entries.length - 1]
      prev.message = `${prev.message}\n${line}`
      prev.raw = `${prev.raw}\n${line}`
    }
  }
  return entries
}

const LEVEL_RANK: Record<string, number> = {
  debug: 10,
  verbose: 15,
  info: 20,
  warn: 30,
  error: 40,
}

function collectActiveSessionIds(agentDir: string): Set<string> {
  const ids = new Set<string>()
  if (!existsSync(agentDir)) return ids
  for (const name of readdirSync(agentDir)) {
    if (!name.endsWith('.jsonl')) continue
    const filePath = join(agentDir, name)
    try {
      const fd = openSync(filePath, 'r')
      try {
        const buf = Buffer.allocUnsafe(512)
        const bytes = readSync(fd, buf, 0, buf.length, 0)
        const firstLine = buf.toString('utf8', 0, bytes).split('\n')[0]?.trim()
        if (firstLine) {
          const parsed = JSON.parse(firstLine) as { type?: string; id?: unknown }
          if (parsed.type === 'session' && typeof parsed.id === 'string' && parsed.id.trim()) {
            ids.add(parsed.id.trim())
            continue
          }
        }
      } finally {
        closeSync(fd)
      }
    } catch {
      // 回落按文件名后缀提取
    }
    const suffixMatch = /_([^_]+)\.jsonl$/.exec(name)
    if (suffixMatch?.[1]) ids.add(suffixMatch[1])
  }
  return ids
}

export function createRagService(deps: {
  db: AppDb
  workRoot: string
  parsePdf: (pdfPath: string, outDir: string) => Promise<ParseResult>
  agentDir?: string
  logFilePath?: string
}): AdminRagService {
  const { db, workRoot, parsePdf, agentDir, logFilePath = '' } = deps
  // 老库升级：已存原文直接重新切窗，不依赖原始 PDF；向量由检索时懒回填
  rechunkLegacyDocs(db)
  if (agentDir) {
    pruneOrphanTemporaryDocs(db, collectActiveSessionIds(agentDir))
  }

  const client = createRagClientFromSettings(db)
  const listeners = new Set<(event: RagImportEvent) => void>()
  const queue = createImportQueue({
    db,
    client,
    parsePdf,
    workRoot,
    resolveModels: () => {
      const runtime = getRagRuntimeFromSettings(db, agentDir)
      return {
        ocr: runtime.ocr,
        embedding: runtime.embedding,
        decision: { client: createRagClientFromSettings(db), model: MODEL_DECISION },
      }
    },
    onEvent: (event) => {
      for (const listener of listeners) listener(event)
    },
  })

  return {
    getOverview: () => {
      const docs = listDocs(db)
      const imports = listImports(db)
      const tasks = listTasks(db)
      const embedCfg = getModelSlotConfig(db, 'embedding', agentDir)
      const rerankCfg = getModelSlotConfig(db, 'rerank', agentDir)
      const ocrCfg = getModelSlotConfig(db, 'ocr', agentDir)
      const chatCfg = getModelSlotConfig(db, 'chat', agentDir)
      return {
        docsCount: docs.length,
        needsReviewCount: docs.filter((doc) => doc.status === 'needs-review').length,
        passagesCount: docs.reduce((sum, doc) => sum + doc.chunkCount, 0),
        importsFailedCount: imports.filter((item) => item.status === 'failed').length,
        tasksCount: tasks.length,
        memory: readMemoryStats(agentDir, logFilePath),
        ragConfig: {
          embedModel: embedCfg.model,
          rerankModel: rerankCfg.model,
          ocrModel: ocrCfg.model,
          llmModel: chatCfg.model,
          windowChars: WINDOW_CHARS,
          windowOverlap: WINDOW_OVERLAP,
          denseCandidates: DENSE_CANDIDATES,
          topR: TOP_R,
        },
      }
    },
    listDocs: () => listDocs(db).map(mapDocInfo),
    getDocPassages: (docId) => {
      const doc = getDoc(db, docId)
      if (!doc || doc.scope !== 'knowledge') return null
      return {
        doc: mapDocInfo(doc),
        passages: listPassages(db, docId),
      }
    },
    listImports: () =>
      listImports(db).map((row) => ({
        id: row.id,
        fileName: basename(row.filePath.replace(/\\/g, '/')),
        filePath: row.filePath,
        status: row.status,
        stage: row.stage,
        message: row.message,
        createdAt: row.createdAt,
        finishedAt: row.finishedAt,
      })),
    enqueueImport: (filePath, sessionId) => queue.enqueue(filePath, { sessionId, scope: 'knowledge' }),
    enqueueTemporaryPdf: (filePath, sessionId) => queue.enqueue(filePath, { sessionId, scope: 'temporary' }),
    discardTemporaryPdf: ({ jobId, docId }) => {
      if (jobId) queue.cancel(jobId)
      if (docId) deleteTemporaryDoc(db, docId)
    },
    removeTemporaryDocsBySession: (sessionId) => deleteTemporaryDocsBySession(db, sessionId),
    removeDoc: (docId) => deleteDoc(db, docId),
    searchTest: async (query, options) => {
      const started = Date.now()
      const runtime = getRagRuntimeFromSettings(db, agentDir)
      const { passages, reranked } = await retrieveWithMeta(db, runtime.embedding.client, query, {
        topK: options?.topK,
        skipRerank: options?.skipRerank,
        embedModel: runtime.embedding.model,
        rerankModel: runtime.rerank.model,
        embedClient: runtime.embedding.client,
        rerankClient: runtime.rerank.client,
      })
      const shouldGenerate = options?.generateAnswer !== false
      const answer = shouldGenerate
        ? (await answerQuestion(runtime.chat.client, query, passages, runtime.chat.model)).answer
        : null
      return {
        passages: passages.map(({ docId, docTitle, heading, content, score }) => ({
          docId,
          docTitle,
          heading,
          content,
          score,
        })),
        answer,
        elapsedMs: Math.max(0, Date.now() - started),
        reranked,
      }
    },
    listTasks: () =>
      listTasks(db)
        .slice()
        .reverse()
        .map((row) => ({
          id: row.id,
          title: row.title,
          status: row.status,
          report: row.report,
          created: row.created,
          finished: row.finished,
        })),
    getLogs: (params) => {
      if (!logFilePath) return { entries: [], scopes: [], logFilePath: '' }
      const parsed = parseElectronLogText(readTailText(logFilePath, LOG_TAIL_MAX_BYTES))
      const scopes = Array.from(new Set(parsed.map((entry) => entry.scope))).sort()
      const scopeFilter = params?.scope?.trim()
      const levelFilter = params?.level?.trim().toLowerCase()
      const minRank = levelFilter && levelFilter !== 'all' ? (LEVEL_RANK[levelFilter] ?? 0) : 0
      const rawLimit = params?.limit ?? LOG_DEFAULT_LIMIT
      const limit = Math.max(
        1,
        Math.min(LOG_MAX_LIMIT, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : LOG_DEFAULT_LIMIT)
      )

      const filtered = parsed.filter((entry) => {
        if (scopeFilter && scopeFilter !== 'all' && entry.scope !== scopeFilter) return false
        if (minRank > 0 && (LEVEL_RANK[entry.level] ?? 0) < minRank) return false
        return true
      })

      return {
        entries: filtered.slice(-limit).reverse(),
        scopes,
        logFilePath,
      }
    },
    onImportEvent: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
