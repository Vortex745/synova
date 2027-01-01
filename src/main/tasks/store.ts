import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { tasks } from '../db/schema.ts'
import type { ChatTaskEvent, ChatTaskSnapshot } from '../../shared/protocol.ts'

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'aborted' | 'interrupted'

const TERMINAL_STATUSES: readonly TaskStatus[] = ['done', 'failed', 'aborted', 'interrupted']

export const RECOVERY_QUEUED_REPORT = '上次未确认启动（应用重启时仍在排队）'
export const RECOVERY_RUNNING_REPORT = '执行中断（应用重启时仍在运行，请核对已产生的文件）'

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

export function listTasks(db: AppDb, taskId?: string): TaskRow[] {
  const query = taskId !== undefined ? db.select().from(tasks).where(eq(tasks.id, taskId)) : db.select().from(tasks)
  const rows = query.orderBy(asc(tasks.created), sql`rowid`).all()
  return rows.map((row) => ({ ...row, status: row.status as TaskStatus }))
}

export function listSessionTasks(db: AppDb, sessionId: string, taskId?: string): TaskRow[] {
  const condition =
    taskId !== undefined ? and(eq(tasks.sessionId, sessionId), eq(tasks.id, taskId)) : eq(tasks.sessionId, sessionId)
  const rows = db
    .select()
    .from(tasks)
    .where(condition)
    .orderBy(asc(tasks.created), sql`rowid`)
    .all()
  return rows.map((row) => ({ ...row, status: row.status as TaskStatus }))
}

export function listSessionTasksForHistory(db: AppDb, sessionId: string, terminalLimit = 20): TaskRow[] {
  const active = db
    .select()
    .from(tasks)
    .where(and(eq(tasks.sessionId, sessionId), inArray(tasks.status, ['queued', 'running'])))
    .orderBy(asc(tasks.created), sql`rowid`)
    .all()
  const terminal = db
    .select()
    .from(tasks)
    .where(and(eq(tasks.sessionId, sessionId), inArray(tasks.status, [...TERMINAL_STATUSES])))
    .orderBy(desc(tasks.created), desc(sql`rowid`))
    .limit(terminalLimit)
    .all()
  return [...active, ...terminal]
    .sort((a, b) => (a.created === b.created ? a.id.localeCompare(b.id) : a.created.localeCompare(b.created)))
    .map((row) => ({ ...row, status: row.status as TaskStatus }))
}

export function taskRowToSnapshot(row: TaskRow, resumable?: boolean): ChatTaskSnapshot {
  return {
    taskId: row.id,
    title: row.title,
    status: row.status,
    created: row.created,
    ...(row.report !== null ? { report: row.report } : {}),
    ...(row.sessionId !== null ? { sessionId: row.sessionId } : {}),
    ...(resumable !== undefined ? { resumable } : {}),
  }
}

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
    const report = raw.status === 'queued' ? RECOVERY_QUEUED_REPORT : RECOVERY_RUNNING_REPORT
    updateTask(db, raw.id, { status: 'interrupted', report, finishedAt })
    const row: TaskRow = {
      ...raw,
      status: 'interrupted',
      report,
      finished: finishedAt,
    }
    const resumable = options?.canResume ? options.canResume(row) : false
    onTaskEvent({
      taskId: row.id,
      title: row.title,
      status: 'interrupted',
      report,
      ...(resumable ? { resumable: true } : {}),
      ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    })
  }
  return rows.length
}
