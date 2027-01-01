import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import {
  AUTOMATION_MAX_SESSIONS,
  type AutomationImDeliveryResult,
  type AutomationPushTarget,
  type AutomationRuleView,
  type AutomationRunStatus,
  type AutomationRunTrigger,
  type AutomationRunView,
  type AutomationSaveInput,
  type AutomationSchedule,
  type AutomationsStateResponse,
  type ImChannel,
} from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import { automationRuns, automations } from '../db/schema.ts'
import { computeNextRunAt, validateSchedule } from './schedule.ts'

export function ensureAutomationsTables(db: AppDb): void {
  db.$client.exec(`CREATE TABLE IF NOT EXISTS automations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    skill_ids TEXT NOT NULL DEFAULT '[]',
    session_ids_json TEXT NOT NULL DEFAULT '[]',
    schedule_json TEXT NOT NULL,
    push_targets_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at TEXT,
    last_run_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)

  const columns = db.$client.prepare(`PRAGMA table_info(automations)`).all() as Array<{ name: string }>
  if (!columns.some((col) => col.name === 'session_ids_json')) {
    db.$client.exec(`ALTER TABLE automations ADD COLUMN session_ids_json TEXT NOT NULL DEFAULT '[]'`)
  }

  db.$client.exec(`CREATE TABLE IF NOT EXISTS automation_runs (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    automation_name TEXT NOT NULL,
    session_id TEXT,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    error TEXT,
    im_delivery_json TEXT NOT NULL DEFAULT '[]',
    read_at TEXT,
    archived_at TEXT,
    promoted_at TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  )`)

  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_id ON automation_runs(automation_id)`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_automation_runs_started_at ON automation_runs(started_at)`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_automation_runs_session_id ON automation_runs(session_id)`)
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function parseSchedule(raw: string): AutomationSchedule {
  try {
    return JSON.parse(raw) as AutomationSchedule
  } catch {
    return { kind: 'daily', hour: 9, minute: 0 }
  }
}

function normalizeStringList(values: string[] | undefined): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizePushTargets(values: AutomationPushTarget[] | undefined): AutomationPushTarget[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: AutomationPushTarget[] = []
  for (const item of values) {
    const chatId = item.chatId.trim()
    if (!chatId) continue
    const key = `${item.channel}:${chatId}`
    if (seen.has(key)) continue
    seen.add(key)
    const channel: ImChannel = item.channel
    const chatKind = channel === 'qq' ? (item.chatKind === 'group' ? 'group' : 'c2c') : undefined
    out.push({
      channel,
      chatId,
      ...(chatKind ? { chatKind } : {}),
      label: item.label.trim() || chatId,
    })
  }
  return out
}

function toIsoOrNull(ms: number | null): string | null {
  return ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function toRuleView(row: typeof automations.$inferSelect): AutomationRuleView {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    skillIds: parseJsonArray<string>(row.skillIds),
    sessionIds: parseJsonArray<string>(row.sessionIdsJson),
    schedule: parseSchedule(row.scheduleJson),
    pushTargets: parseJsonArray<AutomationPushTarget>(row.pushTargetsJson),
    enabled: row.enabled === 1,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    consecutiveFailures: row.consecutiveFailures,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toRunView(row: typeof automationRuns.$inferSelect): AutomationRunView {
  return {
    id: row.id,
    automationId: row.automationId,
    automationName: row.automationName,
    sessionId: row.sessionId,
    trigger: row.trigger as AutomationRunTrigger,
    status: row.status as AutomationRunStatus,
    summary: row.summary,
    error: row.error,
    imDelivery: parseJsonArray<AutomationImDeliveryResult>(row.imDeliveryJson),
    readAt: row.readAt,
    archivedAt: row.archivedAt,
    promotedAt: row.promotedAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  }
}

export function listAutomationRules(db: AppDb): AutomationRuleView[] {
  return db
    .select()
    .from(automations)
    .orderBy(asc(automations.createdAt), sql`rowid`)
    .all()
    .map(toRuleView)
}

export function getAutomationRule(db: AppDb, id: string): AutomationRuleView | undefined {
  const row = db.select().from(automations).where(eq(automations.id, id)).get()
  return row ? toRuleView(row) : undefined
}

export function saveAutomationRule(db: AppDb, input: AutomationSaveInput, nowMs = Date.now()): AutomationRuleView {
  const name = input.name.trim()
  const prompt = input.prompt.trim()
  if (!name) throw new Error('自动化名称不能为空')
  if (!prompt) throw new Error('自动化提示词不能为空')

  const valid = validateSchedule(input.schedule)
  if (!valid.ok) throw new Error(valid.error)

  const skillIds = normalizeStringList(input.skillIds)
  const sessionIds = normalizeStringList(input.sessionIds)
  if (sessionIds.length === 0) throw new Error('请至少添加一个运行会话')
  if (sessionIds.length > AUTOMATION_MAX_SESSIONS) {
    throw new Error(`单条自动化最多绑定 ${AUTOMATION_MAX_SESSIONS} 个会话`)
  }
  const pushTargets = normalizePushTargets(input.pushTargets)
  const nowIso = new Date(nowMs).toISOString()

  if (input.id) {
    const existing = db.select().from(automations).where(eq(automations.id, input.id)).get()
    if (!existing) throw new Error(`自动化规则不存在：${input.id}`)
    const enabled = input.enabled ?? existing.enabled === 1
    const nextRunAt = enabled ? toIsoOrNull(computeNextRunAt(input.schedule, nowMs)) : null
    db.update(automations)
      .set({
        name,
        prompt,
        skillIds: JSON.stringify(skillIds),
        sessionIdsJson: JSON.stringify(sessionIds),
        scheduleJson: JSON.stringify(input.schedule),
        pushTargetsJson: JSON.stringify(pushTargets),
        enabled: enabled ? 1 : 0,
        nextRunAt,
        updatedAt: nowIso,
      })
      .where(eq(automations.id, input.id))
      .run()
    return getAutomationRule(db, input.id)!
  }

  const id = randomUUID()
  const enabled = input.enabled ?? true
  const nextRunAt = enabled ? toIsoOrNull(computeNextRunAt(input.schedule, nowMs)) : null
  db.insert(automations)
    .values({
      id,
      name,
      prompt,
      skillIds: JSON.stringify(skillIds),
      sessionIdsJson: JSON.stringify(sessionIds),
      scheduleJson: JSON.stringify(input.schedule),
      pushTargetsJson: JSON.stringify(pushTargets),
      enabled: enabled ? 1 : 0,
      nextRunAt,
      lastRunAt: null,
      consecutiveFailures: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .run()
  return getAutomationRule(db, id)!
}

export function deleteAutomationRule(db: AppDb, id: string): boolean {
  db.delete(automationRuns).where(eq(automationRuns.automationId, id)).run()
  const result = db.delete(automations).where(eq(automations.id, id)).run()
  return Number(result.changes) > 0
}

export function toggleAutomationRule(db: AppDb, id: string, enabled: boolean, nowMs = Date.now()): AutomationRuleView {
  const existing = getAutomationRule(db, id)
  if (!existing) throw new Error(`自动化规则不存在：${id}`)
  const nextRunAt = enabled ? toIsoOrNull(computeNextRunAt(existing.schedule, nowMs)) : null
  db.update(automations)
    .set({
      enabled: enabled ? 1 : 0,
      nextRunAt,
      updatedAt: new Date(nowMs).toISOString(),
    })
    .where(eq(automations.id, id))
    .run()
  return getAutomationRule(db, id)!
}

export function updateAutomationNextRunAt(db: AppDb, id: string, nextRunAt: string | null, nowMs = Date.now()): void {
  db.update(automations)
    .set({
      nextRunAt,
      updatedAt: new Date(nowMs).toISOString(),
    })
    .where(eq(automations.id, id))
    .run()
}

export function recordRuleRunOutcome(
  db: AppDb,
  id: string,
  params: {
    status: 'done' | 'failed'
    lastRunAt: string
    nextRunAt?: string | null
    nowMs?: number
  }
): void {
  const existing = db.select().from(automations).where(eq(automations.id, id)).get()
  if (!existing) return
  const consecutiveFailures = params.status === 'done' ? 0 : existing.consecutiveFailures + 1
  db.update(automations)
    .set({
      lastRunAt: params.lastRunAt,
      consecutiveFailures,
      ...(params.nextRunAt !== undefined ? { nextRunAt: params.nextRunAt } : {}),
      updatedAt: new Date(params.nowMs ?? Date.now()).toISOString(),
    })
    .where(eq(automations.id, id))
    .run()
}

export function insertAutomationRun(
  db: AppDb,
  params: {
    id?: string
    automationId: string
    automationName: string
    trigger: AutomationRunTrigger
    startedAt: string
    sessionId?: string | null
    promotedAt?: string | null
  }
): AutomationRunView {
  const id = params.id ?? randomUUID()
  db.insert(automationRuns)
    .values({
      id,
      automationId: params.automationId,
      automationName: params.automationName,
      sessionId: params.sessionId ?? null,
      trigger: params.trigger,
      status: 'running',
      summary: '',
      error: null,
      imDeliveryJson: '[]',
      readAt: null,
      archivedAt: null,
      promotedAt: params.promotedAt ?? null,
      startedAt: params.startedAt,
      finishedAt: null,
    })
    .run()
  return getAutomationRun(db, id)!
}

export function setAutomationRunSessionId(db: AppDb, runId: string, sessionId: string): void {
  db.update(automationRuns).set({ sessionId }).where(eq(automationRuns.id, runId)).run()
}

export function finishAutomationRun(
  db: AppDb,
  runId: string,
  params: {
    status: 'done' | 'failed'
    summary: string
    error: string | null
    imDelivery: AutomationImDeliveryResult[]
    finishedAt: string
  }
): AutomationRunView | undefined {
  db.update(automationRuns)
    .set({
      status: params.status,
      summary: params.summary,
      error: params.error,
      imDeliveryJson: JSON.stringify(params.imDelivery),
      finishedAt: params.finishedAt,
    })
    .where(eq(automationRuns.id, runId))
    .run()
  return getAutomationRun(db, runId)
}

export function listAutomationRuns(db: AppDb, limit = 200): AutomationRunView[] {
  const safeLimit = Math.max(0, Math.floor(limit))
  return db
    .select()
    .from(automationRuns)
    .orderBy(desc(automationRuns.startedAt), desc(sql`rowid`))
    .limit(safeLimit)
    .all()
    .map(toRunView)
}

export function getAutomationRun(db: AppDb, runId: string): AutomationRunView | undefined {
  const row = db.select().from(automationRuns).where(eq(automationRuns.id, runId)).get()
  return row ? toRunView(row) : undefined
}

export function markAutomationRunRead(db: AppDb, runId: string, nowMs = Date.now()): AutomationRunView | undefined {
  const existing = db.select().from(automationRuns).where(eq(automationRuns.id, runId)).get()
  if (!existing) return undefined
  if (!existing.readAt) {
    db.update(automationRuns)
      .set({ readAt: new Date(nowMs).toISOString() })
      .where(eq(automationRuns.id, runId))
      .run()
  }
  return getAutomationRun(db, runId)
}

export function markAllAutomationRunsRead(db: AppDb, nowMs = Date.now()): number {
  const result = db
    .update(automationRuns)
    .set({ readAt: new Date(nowMs).toISOString() })
    .where(and(ne(automationRuns.status, 'running'), isNull(automationRuns.readAt), isNull(automationRuns.archivedAt)))
    .run()
  return Number(result.changes)
}

export function archiveAutomationRun(
  db: AppDb,
  runId: string,
  archived: boolean,
  nowMs = Date.now()
): AutomationRunView | undefined {
  const existing = db.select().from(automationRuns).where(eq(automationRuns.id, runId)).get()
  if (!existing) return undefined
  db.update(automationRuns)
    .set({ archivedAt: archived ? new Date(nowMs).toISOString() : null })
    .where(eq(automationRuns.id, runId))
    .run()
  return getAutomationRun(db, runId)
}

export function promoteAutomationSession(db: AppDb, runId: string, nowMs = Date.now()): AutomationRunView | undefined {
  const existing = db.select().from(automationRuns).where(eq(automationRuns.id, runId)).get()
  if (!existing) return undefined
  if (!existing.promotedAt) {
    db.update(automationRuns)
      .set({ promotedAt: new Date(nowMs).toISOString() })
      .where(eq(automationRuns.id, runId))
      .run()
  }
  return getAutomationRun(db, runId)
}

export function promoteAutomationSessionsBySessionId(db: AppDb, sessionId: string, nowMs = Date.now()): number {
  const result = db
    .update(automationRuns)
    .set({ promotedAt: new Date(nowMs).toISOString() })
    .where(and(eq(automationRuns.sessionId, sessionId), isNull(automationRuns.promotedAt)))
    .run()
  return Number(result.changes)
}

export function listHiddenAutomationSessionIds(db: AppDb): Set<string> {
  const rows = db
    .select({ sessionId: automationRuns.sessionId })
    .from(automationRuns)
    .where(and(isNotNull(automationRuns.sessionId), isNull(automationRuns.promotedAt)))
    .all()
  const hidden = new Set<string>()
  for (const row of rows) {
    if (row.sessionId) hidden.add(row.sessionId)
  }
  return hidden
}

export function recoverInterruptedAutomationRuns(db: AppDb, nowMs = Date.now()): number {
  const result = db
    .update(automationRuns)
    .set({
      status: 'failed',
      error: '应用重启，上次运行已中断',
      finishedAt: new Date(nowMs).toISOString(),
    })
    .where(eq(automationRuns.status, 'running'))
    .run()
  return Number(result.changes)
}

export function countUnreadAutomationRuns(db: AppDb): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(automationRuns)
    .where(and(ne(automationRuns.status, 'running'), isNull(automationRuns.readAt), isNull(automationRuns.archivedAt)))
    .get()
  return Number(row?.count ?? 0)
}

export function countActiveAutomationRules(db: AppDb): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(automations)
    .where(eq(automations.enabled, 1))
    .get()
  return Number(row?.count ?? 0)
}

export function pruneOldArchivedRuns(db: AppDb, keepMax = 200): number {
  const safeKeep = Math.max(0, Math.floor(keepMax))
  const result = db.$client
    .prepare(
      `DELETE FROM automation_runs
       WHERE id IN (
         SELECT id FROM automation_runs
         WHERE archived_at IS NOT NULL
         ORDER BY archived_at DESC, started_at DESC, rowid DESC
         LIMIT -1 OFFSET ?
       )`
    )
    .run(safeKeep)
  return Number(result.changes)
}

export function buildAutomationsState(db: AppDb, pushTargets: AutomationPushTarget[] = []): AutomationsStateResponse {
  return {
    rules: listAutomationRules(db),
    runs: listAutomationRuns(db),
    unreadCount: countUnreadAutomationRuns(db),
    pushTargets,
    activeRuleCount: countActiveAutomationRules(db),
  }
}
