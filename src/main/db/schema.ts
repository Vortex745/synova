import { blob, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// app.db 的唯一 schema 定义。运行时建表仍走幂等 CREATE TABLE IF NOT EXISTS（见 db.ts / 各 store），
// 这里只提供 Drizzle 的列类型与查询构建能力；老库不需要迁移即可继续读写。

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  status: text('status').notNull(),
  report: text('report'),
  created: text('created').notNull(),
  finished: text('finished'),
  prompt: text('prompt'),
  turnsUsed: integer('turns_used').notNull().default(0),
  sessionFile: text('session_file'),
})

export const ragDocuments = sqliteTable('rag_documents', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  summary: text('summary').notNull().default(''),
  sourcePath: text('source_path').notNull(),
  pageCount: integer('page_count').notNull(),
  chunkCount: integer('chunk_count').notNull(),
  status: text('status').notNull(),
  formatIssues: text('format_issues'),
  // 切块版本：老库为 ''，启动时按 RAW_CHUNK_VERSION 从已存段落重新切窗
  chunkVersion: text('chunk_version').notNull().default(''),
  createdAt: text('created_at').notNull(),
})

export const ragPassages = sqliteTable('rag_passages', {
  id: text('id').primaryKey(),
  docId: text('doc_id').notNull(),
  seq: integer('seq').notNull(),
  heading: text('heading').notNull().default(''),
  content: text('content').notNull(),
})

// 检索向量：passage_id 一换（重新切块）就跟着重建，model 记下量化版本
export const ragEmbeddings = sqliteTable('rag_embeddings', {
  passageId: text('passage_id').primaryKey(),
  docId: text('doc_id').notNull(),
  model: text('model').notNull(),
  dim: integer('dim').notNull(),
  vec: blob('vec', { mode: 'buffer' }).notNull(),
})

export const ragImports = sqliteTable('rag_imports', {
  id: text('id').primaryKey(),
  filePath: text('file_path').notNull(),
  sessionId: text('session_id'),
  docId: text('doc_id'),
  status: text('status').notNull().default('queued'),
  stage: text('stage').notNull().default('queued'),
  message: text('message'),
  createdAt: text('created_at').notNull(),
  finishedAt: text('finished_at'),
})
