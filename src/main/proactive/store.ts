import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { proactiveCalendarCache, proactiveEvents, proactiveLedger, settings } from '../db/schema.ts'
import {
  PROACTIVE_TERMINAL_STATUSES,
  type InsertProactiveLedgerInput,
  type ProactiveCalendarCacheRow,
  type ProactiveChannel,
  type ProactiveEventPatch,
  type ProactiveEventRow,
  type ProactiveEventStatus,
  type ProactiveHistoryStatus,
  type ProactiveLedgerAction,
  type ProactiveLedgerRow,
  type ProactiveRecurrence,
  type UpsertProactiveEventInput,
} from './types.ts'

const IN_FLIGHT_STATUSES: ReadonlySet<ProactiveEventStatus> = new Set(['generating', 'delivering'])
const MUTABLE_ACTIVE_STATUSES: ReadonlyArray<ProactiveEventStatus> = ['candidate', 'pending', 'retry_wait']
const SESSION_ENDED_MAP_KEY = 'proactive.sessionEndedAtMap'
const MAX_SESSION_ENDED_ENTRIES = 200

export function ensureProactiveTables(db: AppDb): void {
  db.$client.exec(`CREATE TABLE IF NOT EXISTS proactive_calendar_cache (
    year INTEGER PRIMARY KEY,
    payload_json TEXT NOT NULL,
    source_url TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`)

  db.$client.exec(`CREATE TABLE IF NOT EXISTS proactive_events (
    id TEXT PRIMARY KEY,
    dedup_key TEXT NOT NULL UNIQUE,
    event_key TEXT NOT NULL,
    source_message_id TEXT,
    source_sent_at TEXT,
    source_timezone TEXT,
    source TEXT NOT NULL,
    category TEXT NOT NULL,
    priority INTEGER NOT NULL,
    merge_window_key TEXT NOT NULL,
    tense_switch_at TEXT,
    allow_model_skip INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    change_summary TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    trigger_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    recurrence TEXT NOT NULL DEFAULT 'none',
    target_date TEXT,
    status TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    next_check_at TEXT NOT NULL,
    merged_into_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)

  db.$client.exec(`CREATE TABLE IF NOT EXISTS proactive_ledger (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    merged_event_ids_json TEXT NOT NULL DEFAULT '[]',
    action TEXT NOT NULL,
    channel TEXT NOT NULL,
    target_chat_id TEXT,
    session_id TEXT,
    message_text TEXT,
    delivery_id TEXT,
    history_status TEXT NOT NULL DEFAULT 'none',
    reason TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (event_id) REFERENCES proactive_events(id)
  )`)

  db.$client.exec(
    `CREATE INDEX IF NOT EXISTS idx_proactive_events_status_check ON proactive_events(status, next_check_at)`
  )
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_events_event_key ON proactive_events(event_key)`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_events_source_msg ON proactive_events(source_message_id)`)
  db.$client.exec(
    `CREATE INDEX IF NOT EXISTS idx_proactive_ledger_action_created ON proactive_ledger(action, created_at)`
  )
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_ledger_delivery_id ON proactive_ledger(delivery_id)`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_ledger_history_status ON proactive_ledger(history_status)`)
}

function compareIsoTimes(a: string, b: string): number {
  const pa = Date.parse(a)
  const pb = Date.parse(b)
  if (Number.isFinite(pa) && Number.isFinite(pb)) return pa - pb
  return a < b ? -1 : a > b ? 1 : 0
}

function isStrictlyOlder(incoming: string | null | undefined, existing: string | null | undefined): boolean {
  if (!incoming || !existing) return false
  return compareIsoTimes(incoming, existing) < 0
}

function toEventRow(row: typeof proactiveEvents.$inferSelect): ProactiveEventRow {
  return {
    id: row.id,
    dedupKey: row.dedupKey,
    eventKey: row.eventKey,
    sourceMessageId: row.sourceMessageId,
    sourceSentAt: row.sourceSentAt,
    sourceTimezone: row.sourceTimezone,
    source: row.source,
    category: row.category,
    priority: row.priority,
    mergeWindowKey: row.mergeWindowKey,
    tenseSwitchAt: row.tenseSwitchAt,
    allowModelSkip: row.allowModelSkip === 1,
    title: row.title,
    changeSummary: row.changeSummary,
    payloadJson: row.payloadJson,
    triggerAt: row.triggerAt,
    expiresAt: row.expiresAt,
    recurrence: row.recurrence as ProactiveRecurrence,
    targetDate: row.targetDate,
    status: row.status as ProactiveEventStatus,
    retryCount: row.retryCount,
    nextRetryAt: row.nextRetryAt,
    nextCheckAt: row.nextCheckAt,
    mergedIntoId: row.mergedIntoId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function toLedgerRow(row: typeof proactiveLedger.$inferSelect): ProactiveLedgerRow {
  return {
    id: row.id,
    eventId: row.eventId,
    mergedEventIdsJson: row.mergedEventIdsJson,
    action: row.action as ProactiveLedgerAction,
    channel: row.channel as ProactiveChannel,
    targetChatId: row.targetChatId,
    sessionId: row.sessionId,
    messageText: row.messageText,
    deliveryId: row.deliveryId,
    historyStatus: row.historyStatus as ProactiveHistoryStatus,
    reason: row.reason,
    createdAt: row.createdAt,
  }
}

export function getCalendarCache(db: AppDb, year: number): ProactiveCalendarCacheRow | undefined {
  return db.select().from(proactiveCalendarCache).where(eq(proactiveCalendarCache.year, year)).get()
}

export function upsertCalendarCache(db: AppDb, row: ProactiveCalendarCacheRow): ProactiveCalendarCacheRow {
  db.insert(proactiveCalendarCache)
    .values(row)
    .onConflictDoUpdate({
      target: proactiveCalendarCache.year,
      set: {
        payloadJson: row.payloadJson,
        sourceUrl: row.sourceUrl,
        fetchedAt: row.fetchedAt,
        expiresAt: row.expiresAt,
      },
    })
    .run()
  return getCalendarCache(db, row.year)!
}

export function getProactiveEventById(db: AppDb, id: string): ProactiveEventRow | undefined {
  const row = db.select().from(proactiveEvents).where(eq(proactiveEvents.id, id)).get()
  return row ? toEventRow(row) : undefined
}

export function getProactiveEventByDedupKey(db: AppDb, dedupKey: string): ProactiveEventRow | undefined {
  const row = db.select().from(proactiveEvents).where(eq(proactiveEvents.dedupKey, dedupKey)).get()
  return row ? toEventRow(row) : undefined
}

export function upsertProactiveEvent(
  db: AppDb,
  input: UpsertProactiveEventInput
): { row: ProactiveEventRow; inserted: boolean; updated: boolean } {
  const nowIso = input.nowIso ?? new Date().toISOString()
  const existing = getProactiveEventByDedupKey(db, input.dedupKey)
  if (!existing) {
    const id = input.id ?? randomUUID()
    db.insert(proactiveEvents)
      .values({
        id,
        dedupKey: input.dedupKey,
        eventKey: input.eventKey,
        sourceMessageId: input.sourceMessageId ?? null,
        sourceSentAt: input.sourceSentAt ?? null,
        sourceTimezone: input.sourceTimezone ?? null,
        source: input.source,
        category: input.category,
        priority: input.priority,
        mergeWindowKey: input.mergeWindowKey,
        tenseSwitchAt: input.tenseSwitchAt ?? null,
        allowModelSkip: input.allowModelSkip ? 1 : 0,
        title: input.title,
        changeSummary: input.changeSummary,
        payloadJson: input.payloadJson ?? '{}',
        triggerAt: input.triggerAt,
        expiresAt: input.expiresAt,
        recurrence: input.recurrence ?? 'none',
        targetDate: input.targetDate ?? null,
        status: input.status ?? 'pending',
        retryCount: input.retryCount ?? 0,
        nextRetryAt: input.nextRetryAt ?? null,
        nextCheckAt: input.nextCheckAt ?? input.triggerAt,
        mergedIntoId: input.mergedIntoId ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .run()
    return { row: getProactiveEventById(db, id)!, inserted: true, updated: false }
  }

  // Never resurrect or overwrite terminal or in-flight events.
  if (PROACTIVE_TERMINAL_STATUSES.has(existing.status) || IN_FLIGHT_STATUSES.has(existing.status)) {
    return { row: existing, inserted: false, updated: false }
  }

  if (isStrictlyOlder(input.sourceSentAt, existing.sourceSentAt)) {
    return { row: existing, inserted: false, updated: false }
  }

  const nextCheckAt =
    existing.status === 'retry_wait'
      ? existing.nextCheckAt
      : (input.nextCheckAt ?? (input.triggerAt === existing.triggerAt ? existing.nextCheckAt : input.triggerAt))

  db.update(proactiveEvents)
    .set({
      eventKey: input.eventKey,
      ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.sourceSentAt !== undefined ? { sourceSentAt: input.sourceSentAt } : {}),
      ...(input.sourceTimezone !== undefined ? { sourceTimezone: input.sourceTimezone } : {}),
      source: input.source,
      category: input.category,
      priority: input.priority,
      mergeWindowKey: input.mergeWindowKey,
      ...(input.tenseSwitchAt !== undefined ? { tenseSwitchAt: input.tenseSwitchAt } : {}),
      ...(input.allowModelSkip !== undefined ? { allowModelSkip: input.allowModelSkip ? 1 : 0 } : {}),
      title: input.title,
      changeSummary: input.changeSummary,
      ...(input.payloadJson !== undefined ? { payloadJson: input.payloadJson } : {}),
      triggerAt: input.triggerAt,
      expiresAt: input.expiresAt,
      ...(input.recurrence !== undefined ? { recurrence: input.recurrence } : {}),
      ...(input.targetDate !== undefined ? { targetDate: input.targetDate } : {}),
      nextCheckAt,
      ...(input.mergedIntoId !== undefined ? { mergedIntoId: input.mergedIntoId } : {}),
      updatedAt: nowIso,
    })
    .where(eq(proactiveEvents.id, existing.id))
    .run()

  return { row: getProactiveEventById(db, existing.id)!, inserted: false, updated: true }
}

export function hasSourceMessageEvent(db: AppDb, sourceMessageId: string, eventKey?: string): boolean {
  const condition =
    eventKey !== undefined
      ? and(eq(proactiveEvents.sourceMessageId, sourceMessageId), eq(proactiveEvents.eventKey, eventKey))
      : eq(proactiveEvents.sourceMessageId, sourceMessageId)
  const row = db.select({ id: proactiveEvents.id }).from(proactiveEvents).where(condition).get()
  return Boolean(row)
}

export function listProactiveEventsByEventKey(db: AppDb, eventKey: string): ProactiveEventRow[] {
  return db
    .select()
    .from(proactiveEvents)
    .where(eq(proactiveEvents.eventKey, eventKey))
    .orderBy(asc(proactiveEvents.createdAt), asc(proactiveEvents.id))
    .all()
    .map(toEventRow)
}

export function listEventsByStatus(db: AppDb, statuses: readonly ProactiveEventStatus[]): ProactiveEventRow[] {
  if (statuses.length === 0) return []
  return db
    .select()
    .from(proactiveEvents)
    .where(inArray(proactiveEvents.status, [...statuses]))
    .orderBy(desc(proactiveEvents.priority), asc(proactiveEvents.triggerAt), asc(proactiveEvents.id))
    .all()
    .map(toEventRow)
}

export function listActionableEvents(db: AppDb, nowIso: string): ProactiveEventRow[] {
  return db
    .select()
    .from(proactiveEvents)
    .where(and(inArray(proactiveEvents.status, ['pending', 'retry_wait']), lte(proactiveEvents.nextCheckAt, nowIso)))
    .orderBy(desc(proactiveEvents.priority), asc(proactiveEvents.triggerAt), asc(proactiveEvents.id))
    .all()
    .map(toEventRow)
}

export function getEarliestWakeAt(db: AppDb): string | null {
  const row = db
    .select({ minAt: sql<string | null>`min(${proactiveEvents.nextCheckAt})` })
    .from(proactiveEvents)
    .where(inArray(proactiveEvents.status, ['pending', 'retry_wait']))
    .get()
  return row?.minAt ?? null
}

export function updateProactiveEvent(db: AppDb, id: string, patch: ProactiveEventPatch): ProactiveEventRow | undefined {
  const existing = getProactiveEventById(db, id)
  if (!existing) return undefined
  db.update(proactiveEvents)
    .set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.retryCount !== undefined ? { retryCount: patch.retryCount } : {}),
      ...(patch.nextRetryAt !== undefined ? { nextRetryAt: patch.nextRetryAt } : {}),
      ...(patch.nextCheckAt !== undefined ? { nextCheckAt: patch.nextCheckAt } : {}),
      ...(patch.mergedIntoId !== undefined ? { mergedIntoId: patch.mergedIntoId } : {}),
      ...(patch.tenseSwitchAt !== undefined ? { tenseSwitchAt: patch.tenseSwitchAt } : {}),
      ...(patch.allowModelSkip !== undefined ? { allowModelSkip: patch.allowModelSkip ? 1 : 0 } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.changeSummary !== undefined ? { changeSummary: patch.changeSummary } : {}),
      ...(patch.payloadJson !== undefined ? { payloadJson: patch.payloadJson } : {}),
      ...(patch.triggerAt !== undefined ? { triggerAt: patch.triggerAt } : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      ...(patch.targetDate !== undefined ? { targetDate: patch.targetDate } : {}),
      ...(patch.mergeWindowKey !== undefined ? { mergeWindowKey: patch.mergeWindowKey } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    })
    .where(eq(proactiveEvents.id, id))
    .run()
  return getProactiveEventById(db, id)
}

function hasNewerSourceSentAt(
  events: readonly ProactiveEventRow[],
  incomingSentAt: string | null | undefined
): boolean {
  if (!incomingSentAt) return false
  return events.some((event) => isStrictlyOlder(incomingSentAt, event.sourceSentAt))
}

export function rescheduleEventByKey(
  db: AppDb,
  params: { eventKey: string; sourceSentAt?: string | null; nextEvent: UpsertProactiveEventInput }
): {
  applied: boolean
  reason?: 'stale'
  cancelledIds: string[]
  event: ProactiveEventRow | null
  inserted: boolean
  updated: boolean
} {
  const existingEvents = listProactiveEventsByEventKey(db, params.eventKey)
  const incomingSentAt = params.sourceSentAt ?? params.nextEvent.sourceSentAt ?? null
  if (hasNewerSourceSentAt(existingEvents, incomingSentAt)) {
    return { applied: false, reason: 'stale', cancelledIds: [], event: null, inserted: false, updated: false }
  }

  const nowIso = params.nextEvent.nowIso ?? new Date().toISOString()
  const cancelledIds: string[] = []
  for (const event of existingEvents) {
    if (event.dedupKey === params.nextEvent.dedupKey) continue
    if (!MUTABLE_ACTIVE_STATUSES.includes(event.status)) continue
    db.update(proactiveEvents)
      .set({ status: 'cancelled', updatedAt: nowIso })
      .where(eq(proactiveEvents.id, event.id))
      .run()
    cancelledIds.push(event.id)
  }

  const upserted = upsertProactiveEvent(db, {
    ...params.nextEvent,
    eventKey: params.eventKey,
    sourceSentAt: incomingSentAt,
    nowIso,
  })
  return {
    applied: true,
    cancelledIds,
    event: upserted.row,
    inserted: upserted.inserted,
    updated: upserted.updated,
  }
}

export function cancelEventsByKey(
  db: AppDb,
  params: { eventKey: string; sourceSentAt?: string | null; reason?: string; nowIso?: string }
): { cancelledCount: number; stale: boolean } {
  const existingEvents = listProactiveEventsByEventKey(db, params.eventKey)
  if (hasNewerSourceSentAt(existingEvents, params.sourceSentAt)) {
    return { cancelledCount: 0, stale: true }
  }

  const nowIso = params.nowIso ?? new Date().toISOString()
  const activeIds = existingEvents.filter((event) => MUTABLE_ACTIVE_STATUSES.includes(event.status)).map((e) => e.id)
  if (activeIds.length === 0) return { cancelledCount: 0, stale: false }

  db.update(proactiveEvents)
    .set({
      status: 'cancelled',
      ...(params.reason !== undefined ? { changeSummary: params.reason } : {}),
      updatedAt: nowIso,
    })
    .where(inArray(proactiveEvents.id, activeIds))
    .run()

  return { cancelledCount: activeIds.length, stale: false }
}

export function recoverInterruptedProactiveState(
  db: AppDb,
  nowIso: string
): { recoveredGenerating: number; markedUncertain: number } {
  const gen = db
    .update(proactiveEvents)
    .set({ status: 'pending', nextCheckAt: nowIso, updatedAt: nowIso })
    .where(eq(proactiveEvents.status, 'generating'))
    .run()
  const del = db
    .update(proactiveEvents)
    .set({ status: 'uncertain', updatedAt: nowIso })
    .where(eq(proactiveEvents.status, 'delivering'))
    .run()
  return {
    recoveredGenerating: Number(gen.changes),
    markedUncertain: Number(del.changes),
  }
}

export function insertProactiveLedger(db: AppDb, input: InsertProactiveLedgerInput): ProactiveLedgerRow {
  const id = input.id ?? randomUUID()
  const createdAt = input.createdAt ?? new Date().toISOString()
  db.insert(proactiveLedger)
    .values({
      id,
      eventId: input.eventId,
      mergedEventIdsJson: JSON.stringify(input.mergedEventIds ?? []),
      action: input.action,
      channel: input.channel,
      targetChatId: input.targetChatId ?? null,
      sessionId: input.sessionId ?? null,
      messageText: input.messageText ?? null,
      deliveryId: input.deliveryId ?? null,
      historyStatus: input.historyStatus ?? 'none',
      reason: input.reason ?? null,
      createdAt,
    })
    .run()
  return toLedgerRow(db.select().from(proactiveLedger).where(eq(proactiveLedger.id, id)).get()!)
}

export function getLedgerByDeliveryId(db: AppDb, deliveryId: string): ProactiveLedgerRow | undefined {
  const row = db.select().from(proactiveLedger).where(eq(proactiveLedger.deliveryId, deliveryId)).get()
  return row ? toLedgerRow(row) : undefined
}

export function updateLedgerHistoryStatus(
  db: AppDb,
  id: string,
  historyStatus: ProactiveHistoryStatus,
  sessionId?: string | null
): ProactiveLedgerRow | undefined {
  db.update(proactiveLedger)
    .set({
      historyStatus,
      ...(sessionId !== undefined ? { sessionId } : {}),
    })
    .where(eq(proactiveLedger.id, id))
    .run()
  const row = db.select().from(proactiveLedger).where(eq(proactiveLedger.id, id)).get()
  return row ? toLedgerRow(row) : undefined
}

export function listPendingHistoryWritebacks(db: AppDb): ProactiveLedgerRow[] {
  return db
    .select()
    .from(proactiveLedger)
    .where(and(eq(proactiveLedger.action, 'sent'), eq(proactiveLedger.historyStatus, 'pending')))
    .orderBy(asc(proactiveLedger.createdAt), asc(proactiveLedger.id))
    .all()
    .map(toLedgerRow)
}

export function listRecentSentSummaries(db: AppDb, sinceIso: string, limit = 10): ProactiveLedgerRow[] {
  const safeLimit = Math.max(0, Math.floor(limit))
  return db
    .select()
    .from(proactiveLedger)
    .where(and(eq(proactiveLedger.action, 'sent'), gte(proactiveLedger.createdAt, sinceIso)))
    .orderBy(desc(proactiveLedger.createdAt), desc(proactiveLedger.id))
    .limit(safeLimit)
    .all()
    .map(toLedgerRow)
}

function getSettingValue(db: AppDb, key: string): string | undefined {
  return db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value
}

function upsertSettingValue(db: AppDb, key: string, value: string): void {
  db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run()
}

function lastConversationKey(channel: ProactiveChannel): string {
  return `proactive.lastConversationAt.${channel}`
}

export function getLastConversationAt(db: AppDb, channel: ProactiveChannel): number | null {
  const raw = getSettingValue(db, lastConversationKey(channel))
  if (!raw) return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

export function recordLastConversationAt(db: AppDb, channel: ProactiveChannel, ms: number): void {
  if (!Number.isFinite(ms)) return
  const current = getLastConversationAt(db, channel)
  if (current !== null && current >= ms) return
  upsertSettingValue(db, lastConversationKey(channel), String(ms))
}

function readSessionEndedMap(db: AppDb): Record<string, number> {
  const raw = getSettingValue(db, SESSION_ENDED_MAP_KEY)
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function getSessionLastEndedAt(db: AppDb, sessionId: string): number | null {
  const map = readSessionEndedMap(db)
  return Object.prototype.hasOwnProperty.call(map, sessionId) ? map[sessionId]! : null
}

export function recordSessionLastEndedAt(db: AppDb, sessionId: string, ms: number): void {
  if (!sessionId || !Number.isFinite(ms)) return
  const map = readSessionEndedMap(db)
  const current = Object.prototype.hasOwnProperty.call(map, sessionId) ? map[sessionId]! : null
  if (current !== null && current >= ms) return
  map[sessionId] = ms
  const entries = Object.entries(map)
  if (entries.length > MAX_SESSION_ENDED_ENTRIES) {
    entries.sort((a, b) => b[1] - a[1])
    const pruned = Object.fromEntries(entries.slice(0, MAX_SESSION_ENDED_ENTRIES))
    upsertSettingValue(db, SESSION_ENDED_MAP_KEY, JSON.stringify(pruned))
    return
  }
  upsertSettingValue(db, SESSION_ENDED_MAP_KEY, JSON.stringify(map))
}

export function deleteSessionLastEndedAt(db: AppDb, sessionId: string): void {
  if (!sessionId) return
  const map = readSessionEndedMap(db)
  if (!Object.prototype.hasOwnProperty.call(map, sessionId)) return
  delete map[sessionId]
  upsertSettingValue(db, SESSION_ENDED_MAP_KEY, JSON.stringify(map))
}
