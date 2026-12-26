import type { DatabaseSync } from 'node:sqlite'
import { drizzleNodeSqlite, type NodeSqliteDb } from './node-sqlite-driver.ts'
import * as schema from './schema.ts'

// app.db 的业务句柄：Drizzle 查询构建器 + 原始连接（DDL/PRAGMA 仍走 $client）。
export type AppDb = NodeSqliteDb<typeof schema>

export function createDb(client: DatabaseSync): AppDb {
  return drizzleNodeSqlite(client, { schema })
}
