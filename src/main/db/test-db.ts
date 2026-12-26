import { DatabaseSync } from 'node:sqlite'
import { ensureRagTables } from '../rag/store.ts'
import { ensureTasksTable } from '../tasks/store.ts'
import { createDb, type AppDb } from './client.ts'

// 测试专用：:memory: + 全部幂等建表，避免每个用例重复拼 DDL。生产入口是 openDb()。
export function createTestDb(): AppDb {
  const db = createDb(new DatabaseSync(':memory:'))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureTasksTable(db)
  ensureRagTables(db)
  return db
}
