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
  sessionId: text('session_id'),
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
  // knowledge=永久知识库，temporary=聊天输入框临时上传（仅限当前会话，不入永久知识库与长期记忆）
  scope: text('scope').notNull().default('knowledge'),
  sessionId: text('session_id'),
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

export const imBindings = sqliteTable('im_bindings', {
  channel: text('channel').notNull(),
  externalChatId: text('external_chat_id').notNull(),
  sessionId: text('session_id').notNull(),
  replyContext: text('reply_context').notNull().default('{}'),
  cursorState: text('cursor_state'),
  updatedAt: text('updated_at').notNull(),
})

export const imPairings = sqliteTable('im_pairings', {
  code: text('code').primaryKey(),
  channel: text('channel').notNull(),
  senderId: text('sender_id').notNull(),
  senderLabel: text('sender_label').notNull().default(''),
  expiresAt: text('expires_at').notNull(),
  status: text('status').notNull().default('pending'),
  createdAt: text('created_at').notNull(),
})

export const imDedup = sqliteTable('im_dedup', {
  channel: text('channel').notNull(),
  messageId: text('message_id').notNull(),
  createdAt: text('created_at').notNull(),
})

export const automations = sqliteTable('automations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  prompt: text('prompt').notNull(),
  skillIds: text('skill_ids').notNull().default('[]'),
  sessionIdsJson: text('session_ids_json').notNull().default('[]'),
  scheduleJson: text('schedule_json').notNull(),
  pushTargetsJson: text('push_targets_json').notNull().default('[]'),
  enabled: integer('enabled').notNull().default(1),
  nextRunAt: text('next_run_at'),
  lastRunAt: text('last_run_at'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const automationRuns = sqliteTable('automation_runs', {
  id: text('id').primaryKey(),
  automationId: text('automation_id').notNull(),
  automationName: text('automation_name').notNull(),
  sessionId: text('session_id'),
  trigger: text('trigger').notNull(),
  status: text('status').notNull(),
  summary: text('summary').notNull().default(''),
  error: text('error'),
  imDeliveryJson: text('im_delivery_json').notNull().default('[]'),
  readAt: text('read_at'),
  archivedAt: text('archived_at'),
  promotedAt: text('promoted_at'),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
})
