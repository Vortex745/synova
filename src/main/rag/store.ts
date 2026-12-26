import { randomUUID } from 'node:crypto'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { ragDocuments, ragEmbeddings, ragImports, ragPassages } from '../db/schema.ts'

// rag_documents / rag_passages / rag_embeddings / rag_imports 四表唯一落账点（无 electron 依赖，测试可用 :memory:）
// 票据词汇：document=整份导入的 PDF，passage=RAW-RAG 的原文窗口，embedding=窗口向量，judgment=导入质量判定结果
export type RagDocStatus = 'ok' | 'needs-review' | 'unverified' | 'failed'
export type RagImportStatus = 'queued' | 'running' | 'done' | 'failed'

export interface RagDoc {
  id: string
  title: string
  summary: string
  sourcePath: string
  pageCount: number
  status: RagDocStatus
  formatIssues: string | null
  chunkCount: number
  chunkVersion: string
  createdAt: string
}

// 导入新文档时 chunkVersion 由 importer 写入；测试和老调用方可以不传
export type NewRagDoc = Omit<RagDoc, 'chunkVersion'> & { chunkVersion?: string }

export interface RagPassage {
  id: string
  docId: string
  seq: number
  heading: string
  content: string
}

export interface EmbeddedPassage extends RagPassage {
  docTitle: string
  dim: number
  vec: Buffer
}

export interface NewRagEmbedding {
  passageId: string
  docId: string
  model: string
  vec: Buffer
}

export interface RagImportRow {
  id: string
  filePath: string
  sessionId: string | null
  docId: string | null
  status: RagImportStatus
  stage: string
  message: string | null
  createdAt: string
  finishedAt: string | null
}

export function ensureRagTables(db: AppDb): void {
  db.$client.exec(`CREATE TABLE IF NOT EXISTS rag_documents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    source_path TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    status TEXT NOT NULL,
    format_issues TEXT,
    chunk_version TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`)
  // 老库补列：CREATE IF NOT EXISTS 不会给已存在的表加字段
  const columns = db.$client.prepare('PRAGMA table_info(rag_documents)').all() as Array<{ name: string }>
  if (!columns.some((column) => column.name === 'chunk_version')) {
    db.$client.exec("ALTER TABLE rag_documents ADD COLUMN chunk_version TEXT NOT NULL DEFAULT ''")
  }
  db.$client.exec(`CREATE TABLE IF NOT EXISTS rag_passages (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL
  )`)
  db.$client.exec(`CREATE TABLE IF NOT EXISTS rag_embeddings (
    passage_id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL
  )`)
  db.$client.exec('CREATE INDEX IF NOT EXISTS rag_embeddings_doc ON rag_embeddings(doc_id)')
  db.$client.exec(`CREATE TABLE IF NOT EXISTS rag_imports (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    session_id TEXT,
    doc_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT NOT NULL DEFAULT 'queued',
    message TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  )`)
  const importColumns = db.$client.prepare('PRAGMA table_info(rag_imports)').all() as Array<{ name: string }>
  if (!importColumns.some((column) => column.name === 'session_id')) {
    db.$client.exec('ALTER TABLE rag_imports ADD COLUMN session_id TEXT')
  }
  if (!importColumns.some((column) => column.name === 'doc_id')) {
    db.$client.exec('ALTER TABLE rag_imports ADD COLUMN doc_id TEXT')
  }
}

export function insertDoc(db: AppDb, doc: NewRagDoc): void {
  db.insert(ragDocuments)
    .values({ ...doc, chunkVersion: doc.chunkVersion ?? '' })
    .run()
}

export function getDoc(db: AppDb, id: string): RagDoc | undefined {
  const row = db.select().from(ragDocuments).where(eq(ragDocuments.id, id)).get()
  if (!row) return undefined
  return { ...row, status: row.status as RagDocStatus, chunkVersion: row.chunkVersion ?? '' }
}

export function listDocs(db: AppDb): RagDoc[] {
  const rows = db
    .select()
    .from(ragDocuments)
    .orderBy(desc(ragDocuments.createdAt), sql`rowid DESC`)
    .all()
  return rows.map((row) => ({ ...row, status: row.status as RagDocStatus, chunkVersion: row.chunkVersion ?? '' }))
}

export function updateDocStatus(db: AppDb, id: string, status: RagDocStatus, formatIssues: string | null): void {
  db.update(ragDocuments).set({ status, formatIssues }).where(eq(ragDocuments.id, id)).run()
}

export function deleteDoc(db: AppDb, id: string): void {
  db.transaction((tx) => {
    tx.delete(ragEmbeddings).where(eq(ragEmbeddings.docId, id)).run()
    tx.delete(ragPassages).where(eq(ragPassages.docId, id)).run()
    tx.delete(ragDocuments).where(eq(ragDocuments.id, id)).run()
  })
}

function passageRows(docId: string, passages: Array<{ heading: string; content: string }>) {
  return passages.map((passage, seq) => ({
    id: randomUUID(),
    docId,
    seq,
    heading: passage.heading,
    content: passage.content,
  }))
}

export function insertPassages(db: AppDb, docId: string, passages: Array<{ heading: string; content: string }>): void {
  if (passages.length === 0) return
  db.insert(ragPassages).values(passageRows(docId, passages)).run()
}

export function listPassages(db: AppDb, docId: string): RagPassage[] {
  return db.select().from(ragPassages).where(eq(ragPassages.docId, docId)).orderBy(ragPassages.seq).all()
}

// 重新切块：旧向量跟着旧 passage id 一起作废，文档的 chunk_count / chunk_version 同事务更新
export function replaceDocPassages(
  db: AppDb,
  docId: string,
  passages: Array<{ heading: string; content: string }>,
  chunkVersion: string
): void {
  db.transaction((tx) => {
    tx.delete(ragEmbeddings).where(eq(ragEmbeddings.docId, docId)).run()
    tx.delete(ragPassages).where(eq(ragPassages.docId, docId)).run()
    if (passages.length > 0) tx.insert(ragPassages).values(passageRows(docId, passages)).run()
    tx.update(ragDocuments).set({ chunkCount: passages.length, chunkVersion }).where(eq(ragDocuments.id, docId)).run()
  })
}

// 导入落账：文档、窗口、向量一次事务写入，检索不会看到半份文档
export function insertDocBundle(
  db: AppDb,
  doc: NewRagDoc,
  passages: Array<{ heading: string; content: string }>,
  vectors: Buffer[],
  model: string
): void {
  if (passages.length !== vectors.length) throw new Error('passages and vectors length mismatch')
  const rows = passageRows(doc.id, passages)
  db.transaction((tx) => {
    tx.insert(ragDocuments)
      .values({ ...doc, chunkVersion: doc.chunkVersion ?? '' })
      .run()
    if (rows.length === 0) return
    tx.insert(ragPassages).values(rows).run()
    tx.insert(ragEmbeddings)
      .values(
        rows.map((row, index) => ({
          passageId: row.id,
          docId: doc.id,
          model,
          dim: vectors[index].byteLength / 4,
          vec: vectors[index],
        }))
      )
      .run()
  })
}

export function insertEmbeddings(db: AppDb, rows: NewRagEmbedding[]): void {
  if (rows.length === 0) return
  db.insert(ragEmbeddings)
    .values(rows.map((row) => ({ ...row, dim: row.vec.byteLength / 4 })))
    .onConflictDoUpdate({
      target: ragEmbeddings.passageId,
      set: { model: sql`excluded.model`, dim: sql`excluded.dim`, vec: sql`excluded.vec` },
    })
    .run()
}

// 回填用：当前模型下还没有向量的窗口（老文档、上次导入中途失败）
export function listPassagesMissingEmbedding(
  db: AppDb,
  model: string
): Array<{ id: string; docId: string; content: string }> {
  return db
    .select({ id: ragPassages.id, docId: ragPassages.docId, content: ragPassages.content })
    .from(ragPassages)
    .leftJoin(ragEmbeddings, and(eq(ragEmbeddings.passageId, ragPassages.id), eq(ragEmbeddings.model, model)))
    .where(isNull(ragEmbeddings.passageId))
    .all()
}

export function listEmbeddedPassages(db: AppDb, model: string): EmbeddedPassage[] {
  return db
    .select({
      id: ragPassages.id,
      docId: ragPassages.docId,
      seq: ragPassages.seq,
      heading: ragPassages.heading,
      content: ragPassages.content,
      docTitle: ragDocuments.title,
      dim: ragEmbeddings.dim,
      vec: ragEmbeddings.vec,
    })
    .from(ragEmbeddings)
    .innerJoin(ragPassages, eq(ragEmbeddings.passageId, ragPassages.id))
    .innerJoin(ragDocuments, eq(ragPassages.docId, ragDocuments.id))
    .where(eq(ragEmbeddings.model, model))
    .orderBy(ragDocuments.createdAt, ragPassages.seq)
    .all()
}

export function insertImport(db: AppDb, id: string, filePath: string, sessionId?: string): void {
  db.insert(ragImports)
    .values({
      id,
      filePath,
      sessionId: sessionId ?? null,
      status: 'queued',
      stage: 'queued',
      createdAt: new Date().toISOString(),
    })
    .run()
}

export function updateImport(
  db: AppDb,
  id: string,
  patch: {
    status?: RagImportStatus
    stage?: string
    docId?: string | null
    message?: string | null
    finishedAt?: string
  }
): void {
  const set: Partial<typeof ragImports.$inferInsert> = {}
  if (patch.status !== undefined) set.status = patch.status
  if (patch.stage !== undefined) set.stage = patch.stage
  if (patch.docId !== undefined) set.docId = patch.docId
  if (patch.message !== undefined) set.message = patch.message
  if (patch.finishedAt !== undefined) set.finishedAt = patch.finishedAt
  if (Object.keys(set).length === 0) return
  db.update(ragImports).set(set).where(eq(ragImports.id, id)).run()
}

export function getImport(db: AppDb, id: string): RagImportRow | undefined {
  const row = db.select().from(ragImports).where(eq(ragImports.id, id)).get()
  if (!row) return undefined
  return { ...row, status: row.status as RagImportStatus }
}

export function listImports(db: AppDb): RagImportRow[] {
  const rows = db
    .select()
    .from(ragImports)
    .orderBy(desc(ragImports.createdAt), sql`rowid DESC`)
    .all()
  return rows.map((row) => ({ ...row, status: row.status as RagImportStatus }))
}
