import { asc, eq, inArray, sql } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { tasks } from '../db/schema.ts'
import type { ChatTaskEvent } from '../../shared/protocol.ts'

// tasks 表唯一落账点：id/title/status/report/created/finished（票据 03 定义的列）
// interrupted：重启恢复时仍处于 running/queued 的任务（子代理随进程消亡，不会再有终态事件来；区别于用户主动中止的 aborted）
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'aborted' | 'interrupted'

export interface TaskRow {
  id: string
  title: string
  status: TaskStatus
  report: string | null
  created: string
  finished: string | null
  prompt: string | null
  turnsUsed: number
  sessionFile: string | null
  sessionId: string | null
}

export function ensureTasksTable(db: AppDb): void {
  db.$client.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    report TEXT,
    created TEXT NOT NULL,
    finished TEXT,
    prompt TEXT,
    turns_used INTEGER NOT NULL DEFAULT 0,
    session_file TEXT,
    session_id TEXT
  )`)
  // 幂等增量列迁移：老库无感知补齐断点续跑与会话归属列
  const columns = new Set(
    (db.$client.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((col) => col.name)
  )
  if (!columns.has('prompt')) db.$client.exec('ALTER TABLE tasks ADD COLUMN prompt TEXT')
  if (!columns.has('turns_used')) db.$client.exec('ALTER TABLE tasks ADD COLUMN turns_used INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('session_file')) db.$client.exec('ALTER TABLE tasks ADD COLUMN session_file TEXT')
  if (!columns.has('session_id')) db.$client.exec('ALTER TABLE tasks ADD COLUMN session_id TEXT')
}

export function insertTask(
  db: AppDb,
  task: { id: string; title: string; status: TaskStatus; createdAt: string; prompt?: string; sessionId?: string }
): void {
  db.insert(tasks)
    .values({
      id: task.id,
      title: task.title,
      status: task.status,
      created: task.createdAt,
      ...(task.prompt !== undefined ? { prompt: task.prompt } : {}),
      ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
    })
    .run()
}

export function updateTask(
  db: AppDb,
  id: string,
  patch: {
    status?: TaskStatus
    report?: string | null
    finishedAt?: string | null
    turnsUsed?: number
    sessionFile?: string | null
  }
): void {
  const set: Partial<typeof tasks.$inferInsert> = {}
  if (patch.status !== undefined) set.status = patch.status
  if (patch.report !== undefined) set.report = patch.report
  if (patch.finishedAt !== undefined) set.finished = patch.finishedAt
  if (patch.turnsUsed !== undefined) set.turnsUsed = patch.turnsUsed
  if (patch.sessionFile !== undefined) set.sessionFile = patch.sessionFile
  if (Object.keys(set).length === 0) return
  db.update(tasks).set(set).where(eq(tasks.id, id)).run()
}

export function getTask(db: AppDb, id: string): TaskRow | undefined {
  const row = db.select().from(tasks).where(eq(tasks.id, id)).get()
  if (!row) return undefined
  return { ...row, status: row.status as TaskStatus }
}

// 任务列表（按创建时间升序，同刻按 rowid）；给定 taskId 时只返回该任务
export function listTasks(db: AppDb, taskId?: string): TaskRow[] {
  const query = taskId !== undefined ? db.select().from(tasks).where(eq(tasks.id, taskId)) : db.select().from(tasks)
  const rows = query.orderBy(asc(tasks.created), sql`rowid`).all()
  return rows.map((row) => ({ ...row, status: row.status as TaskStatus }))
}

// 启动恢复：子代理随进程消亡，重启时 running/queued 都是幽灵（不会再有终态事件到达），
// 批量改为 interrupted 并对每条发出 task-event 行；done/failed/aborted 原样保留。
// 返回被恢复的任务数（幂等：再次调用为 0）。
export function recoverInterruptedTasks(
  db: AppDb,
  onTaskEvent: (event: ChatTaskEvent) => void,
  options?: { canResume?: (row: TaskRow) => boolean }
): number {
  const rows = db
    .select()
    .from(tasks)
    .where(inArray(tasks.status, ['running', 'queued']))
    .all()
  const finishedAt = new Date().toISOString()
  for (const raw of rows) {
    const row: TaskRow = { ...raw, status: 'interrupted', finished: finishedAt }
    updateTask(db, row.id, { status: 'interrupted', finishedAt })
    const resumable = options?.canResume ? options.canResume(row) : undefined
    onTaskEvent({
      taskId: row.id,
      title: row.title,
      status: 'interrupted',
      ...(resumable ? { resumable: true } : {}),
    })
  }
  return rows.length
}
