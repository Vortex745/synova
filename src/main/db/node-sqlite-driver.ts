import type { DatabaseSync, SQLInputValue, StatementResultingChanges, StatementSync } from 'node:sqlite'
import type { WithCacheConfig } from 'drizzle-orm/cache/core/types'
import { DefaultLogger } from 'drizzle-orm'
import type { Logger } from 'drizzle-orm'
import type { RelationalSchemaConfig, TablesRelationalConfig } from 'drizzle-orm/relations'
import { createTableRelationsHelpers, extractTablesRelationalConfig } from 'drizzle-orm/relations'
import type { Query } from 'drizzle-orm/sql'
import { fillPlaceholders, sql } from 'drizzle-orm/sql'
import { SQLiteSyncDialect, SQLiteTransaction } from 'drizzle-orm/sqlite-core'
import { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core/db'
import type { SelectedFieldsOrdered } from 'drizzle-orm/sqlite-core/query-builders/select.types'
import {
  SQLitePreparedQuery as PreparedQueryBase,
  SQLiteSession,
  type PreparedQueryConfig as PreparedQueryConfigBase,
  type SQLiteExecuteMethod,
  type SQLiteTransactionConfig,
} from 'drizzle-orm/sqlite-core/session'
import type { DrizzleConfig } from 'drizzle-orm/utils'
import * as drizzleUtils from 'drizzle-orm/utils'

// Drizzle 官方没有 node:sqlite 的同步驱动（0.45.4 只有 better-sqlite3 / bun / libsql / proxy）。
// 这里照 better-sqlite3 驱动的实现移植：node:sqlite 的 prepare/all/get/run 与其同形，
// 区别只在「数组行」用 StatementSync.setReturnArrays，事务用 BEGIN/COMMIT/ROLLBACK。
// 这样 app.db 保持全同步 API：ACP 熔断器、Router 的同步 settings 回调与 task_status 都不用改成 async。
// 上游内部导出（SQLiteSession/PreparedQuery/SQLiteTransaction）随 drizzle 小版本可能变动，升级时跑 DB 测试兜底。

export interface NodeSqliteRunResult {
  changes: number | bigint
  lastInsertRowid: number | bigint
}

type PreparedQueryConfig = Omit<PreparedQueryConfigBase, 'statement' | 'run'>

type MapResultRow = (
  fields: SelectedFieldsOrdered,
  row: unknown[],
  joinsNotNullableMap: Record<string, boolean> | undefined
) => Record<string, unknown>

// mapResultRow 在 drizzle-orm/utils.js 有运行时导出，但 0.45.4 的 .d.ts 漏了类型
const mapResultRow = (drizzleUtils as unknown as { mapResultRow: MapResultRow }).mapResultRow

export class NodeSqlitePreparedQuery<T extends PreparedQueryConfig = PreparedQueryConfig> extends PreparedQueryBase<{
  type: 'sync'
  run: NodeSqliteRunResult
  all: T['all']
  get: T['get']
  values: T['values']
  execute: T['execute']
}> {
  private stmt: StatementSync
  private fields: SelectedFieldsOrdered | undefined
  private customResultMapper?: (rows: unknown[][]) => unknown

  constructor(
    stmt: StatementSync,
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    customResultMapper?: (rows: unknown[][]) => unknown,
    queryMetadata?: { type: 'select' | 'update' | 'delete' | 'insert'; tables: string[] },
    cacheConfig?: WithCacheConfig
  ) {
    super('sync', executeMethod, query, undefined, queryMetadata, cacheConfig)
    this.stmt = stmt
    this.fields = fields
    this.customResultMapper = customResultMapper
  }

  private params(placeholderValues?: Record<string, unknown>): SQLInputValue[] {
    return fillPlaceholders(this.query.params, placeholderValues ?? {}) as SQLInputValue[]
  }

  run(placeholderValues?: Record<string, unknown>): NodeSqliteRunResult {
    return this.stmt.run(...this.params(placeholderValues)) as StatementResultingChanges
  }

  all(placeholderValues?: Record<string, unknown>): T['all'] {
    if (!this.fields && !this.customResultMapper) {
      return this.stmt.all(...this.params(placeholderValues)) as T['all']
    }
    const rows = this.values(placeholderValues) as unknown[][]
    if (this.customResultMapper) return this.customResultMapper(rows) as T['all']
    return rows.map((row) => mapResultRow(this.fields!, row, this.joinsMap())) as T['all']
  }

  get(placeholderValues?: Record<string, unknown>): T['get'] {
    if (!this.fields && !this.customResultMapper) {
      return this.stmt.get(...this.params(placeholderValues)) as T['get']
    }
    const rows = this.values(placeholderValues) as unknown[][]
    const row = rows[0]
    if (!row) return undefined as T['get']
    if (this.customResultMapper) return this.customResultMapper([row]) as T['get']
    return mapResultRow(this.fields!, row, this.joinsMap()) as T['get']
  }

  values(placeholderValues?: Record<string, unknown>): T['values'] {
    const params = this.params(placeholderValues)
    // Node 24+：让 statement 直接返回数组行，符合 Drizzle proxy 契约；老版本按列序把对象转数组
    if (typeof this.stmt.setReturnArrays === 'function') {
      this.stmt.setReturnArrays(true)
      return this.stmt.all(...params) as T['values']
    }
    return (this.stmt.all(...params) as Record<string, unknown>[]).map((row) => Object.values(row)) as T['values']
  }

  private joinsMap(): Record<string, boolean> | undefined {
    // select builder 在 _prepare() 里把可空性写到 prepared query 实例上
    // （select.js: query.joinsNotNullableMap = this.joinsNotNullableMap），0.45.4 的 d.ts 没声明
    return (this as unknown as { joinsNotNullableMap?: Record<string, boolean> }).joinsNotNullableMap
  }
}

export class NodeSqliteSession<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends SQLiteSession<'sync', NodeSqliteRunResult, TFullSchema, TSchema> {
  private client: DatabaseSync
  private syncDialect: SQLiteSyncDialect
  private schema: RelationalSchemaConfig<TSchema> | undefined
  private logger: Logger | undefined

  constructor(
    client: DatabaseSync,
    dialect: SQLiteSyncDialect,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    options: { logger?: Logger } = {}
  ) {
    super(dialect)
    this.client = client
    this.syncDialect = dialect
    this.schema = schema
    this.logger = options.logger
  }

  prepareQuery<T extends Omit<PreparedQueryConfig, 'run'>>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    executeMethod: SQLiteExecuteMethod,
    _isResponseInArrayMode: boolean,
    customResultMapper?: (rows: unknown[][]) => unknown,
    queryMetadata?: { type: 'select' | 'update' | 'delete' | 'insert'; tables: string[] },
    cacheConfig?: WithCacheConfig
  ): NodeSqlitePreparedQuery<T> {
    this.logger?.logQuery(query.sql, query.params)
    const stmt = this.client.prepare(query.sql)
    return new NodeSqlitePreparedQuery(
      stmt,
      query,
      fields,
      executeMethod,
      customResultMapper,
      queryMetadata,
      cacheConfig
    )
  }

  transaction<T>(
    transaction: (tx: NodeSqliteTransaction<TFullSchema, TSchema>) => T,
    config: SQLiteTransactionConfig = {}
  ): T {
    const behavior = config.behavior ?? 'deferred'
    this.client.exec(
      behavior === 'immediate' ? 'BEGIN IMMEDIATE' : behavior === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN'
    )
    const tx = new NodeSqliteTransaction<TFullSchema, TSchema>('sync', this.syncDialect, this, this.schema)
    try {
      const result = transaction(tx)
      this.client.exec('COMMIT')
      return result
    } catch (error) {
      this.client.exec('ROLLBACK')
      throw error
    }
  }
}

export class NodeSqliteTransaction<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends SQLiteTransaction<'sync', NodeSqliteRunResult, TFullSchema, TSchema> {
  private txDialect: SQLiteSyncDialect
  private txSession: NodeSqliteSession<TFullSchema, TSchema>

  constructor(
    resultType: 'sync',
    dialect: SQLiteSyncDialect,
    session: NodeSqliteSession<TFullSchema, TSchema>,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    nestedIndex?: number
  ) {
    super(resultType, dialect, session, schema, nestedIndex)
    this.txDialect = dialect
    this.txSession = session
  }

  transaction<T>(transaction: (tx: NodeSqliteTransaction<TFullSchema, TSchema>) => T): T {
    const savepointName = `sp${this.nestedIndex}`
    const tx = new NodeSqliteTransaction<TFullSchema, TSchema>(
      'sync',
      this.txDialect,
      this.txSession,
      this.schema,
      this.nestedIndex + 1
    )
    this.txSession.run(sql.raw(`savepoint ${savepointName}`))
    try {
      const result = transaction(tx)
      this.txSession.run(sql.raw(`release savepoint ${savepointName}`))
      return result
    } catch (error) {
      this.txSession.run(sql.raw(`rollback to savepoint ${savepointName}`))
      throw error
    }
  }
}

export class NodeSqliteDatabase<
  TSchema extends Record<string, unknown> = Record<string, never>,
> extends BaseSQLiteDatabase<'sync', NodeSqliteRunResult, TSchema> {}

export type NodeSqliteDb<TSchema extends Record<string, unknown> = Record<string, never>> =
  NodeSqliteDatabase<TSchema> & {
    $client: DatabaseSync
  }

export function drizzleNodeSqlite<TSchema extends Record<string, unknown> = Record<string, never>>(
  client: DatabaseSync,
  config: DrizzleConfig<TSchema> = {}
): NodeSqliteDb<TSchema> {
  const dialect = new SQLiteSyncDialect({ casing: config.casing })
  let logger: Logger | undefined
  if (config.logger === true) logger = new DefaultLogger()
  else if (config.logger !== false) logger = config.logger

  let schema: RelationalSchemaConfig<TablesRelationalConfig> | undefined
  if (config.schema) {
    const tablesConfig = extractTablesRelationalConfig(config.schema, createTableRelationsHelpers)
    schema = {
      fullSchema: config.schema,
      schema: tablesConfig.tables,
      tableNamesMap: tablesConfig.tableNamesMap,
    }
  }

  const session = new NodeSqliteSession(client, dialect, schema, { logger })
  const db = new NodeSqliteDatabase('sync', dialect, session, schema) as NodeSqliteDb<TSchema>
  db.$client = client
  return db
}
