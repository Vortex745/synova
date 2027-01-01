import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { proactiveCalendarCache, proactiveDecisions, proactiveEvents, proactiveLedger, settings } from '../db/schema.ts'
import {
  PROACTIVE_TERMINAL_STATUSES,
  type InsertProactiveLedgerInput,
  type ProactiveCalendarCacheRow,
  type ProactiveChannel,
  type ProactiveDecisionAction,
  type ProactiveDecisionRow,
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
const DECISION_MUTABLE_STATUSES: ReadonlyArray<ProactiveEventStatus> = [
  'candidate',
  'pending',
  'retry_wait',
  'generating',
]
const PROTECTED_OCCURRENCE_STATUSES: ReadonlySet<ProactiveEventStatus> = new Set(['sent', 'merged', 'uncertain'])
const SESSION_ENDED_MAP_KEY = 'proactive.sessionEndedAtMap'
const MAX_SESSION_ENDED_ENTRIES = 200

function ensureColumn(db: AppDb, table: string, column: string, definition: string): void {
  const cols = db.$client.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
  if (cols.some((c) => c.name === column)) return
  db.$client.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function runProactiveTransaction<T>(db: AppDb, fn: () => T): T {
  db.$client.exec('SAVEPOINT proactive_tx')
  try {
    const result = fn()
    db.$client.exec('RELEASE SAVEPOINT proactive_tx')
    return result
  } catch (err) {
    db.$client.exec('ROLLBACK TO SAVEPOINT proactive_tx')
    db.$client.exec('RELEASE SAVEPOINT proactive_tx')
    throw err
  }
}

export function stripCachedDraftFromPayload(payloadJson: string): string {
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return payloadJson
    const obj = parsed as Record<string, unknown>
    if (!('_cachedDraft' in obj)) return payloadJson
    delete obj._cachedDraft
    return JSON.stringify(obj)
  } catch {
    return payloadJson
  }
}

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
    group_id TEXT,
    delivery_id TEXT,
    fallback_channel TEXT,
    decision_revision INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)

  ensureColumn(db, 'proactive_events', 'group_id', 'TEXT')
  ensureColumn(db, 'proactive_events', 'delivery_id', 'TEXT')
  ensureColumn(db, 'proactive_events', 'fallback_channel', 'TEXT')
  ensureColumn(db, 'proactive_events', 'decision_revision', 'INTEGER')

  db.$client.exec(`CREATE TABLE IF NOT EXISTS proactive_decisions (
    event_key TEXT PRIMARY KEY,
    last_action TEXT NOT NULL,
    target_date TEXT,
    source_session_id TEXT,
    source_message_id TEXT,
    source_sent_at TEXT,
    source_timezone TEXT,
    reason TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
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
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_events_group_id ON proactive_events(group_id)`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_events_delivery_id ON proactive_events(delivery_id)`)
  db.$client.exec(
    `CREATE INDEX IF NOT EXISTS idx_proactive_ledger_action_created ON proactive_ledger(action, created_at)`
  )
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_ledger_delivery_id ON proactive_ledger(delivery_id)`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_proactive_ledger_history_status ON proactive_ledger(history_status)`)
}

function parseValidTimeMs(iso: string | null | undefined): number | null {
  if (!iso || !iso.trim()) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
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

function toDecisionRow(row: typeof proactiveDecisions.$inferSelect): ProactiveDecisionRow {
  return {
    eventKey: row.eventKey,
    lastAction: row.lastAction as ProactiveDecisionAction,
    targetDate: row.targetDate,
    sourceSessionId: row.sourceSessionId,
    sourceMessageId: row.sourceMessageId,
    sourceSentAt: row.sourceSentAt,
    sourceTimezone: row.sourceTimezone,
    reason: row.reason,
    revision: row.revision,
    updatedAt: row.updatedAt,
  }
}

export function getProactiveDecision(db: AppDb, eventKey: string): ProactiveDecisionRow | undefined {
  const row = db.select().from(proactiveDecisions).where(eq(proactiveDecisions.eventKey, eventKey)).get()
  return row ? toDecisionRow(row) : undefined
}

function saveProactiveDecision(
  db: AppDb,
  params: {
    eventKey: string
    lastAction: ProactiveDecisionAction
    targetDate: string | null
    sourceSessionId?: string | null
    sourceMessageId?: string | null
    sourceSentAt?: string | null
    sourceTimezone?: string | null
    reason?: string | null
    nowIso: string
  }
): ProactiveDecisionRow {
  const current = getProactiveDecision(db, params.eventKey)
  const revision = (current?.revision ?? 0) + 1
  db.insert(proactiveDecisions)
    .values({
      eventKey: params.eventKey,
      lastAction: params.lastAction,
      targetDate: params.targetDate,
      sourceSessionId: params.sourceSessionId ?? null,
      sourceMessageId: params.sourceMessageId ?? null,
      sourceSentAt: params.sourceSentAt ?? null,
      sourceTimezone: params.sourceTimezone ?? null,
      reason: params.reason ?? null,
      revision,
      updatedAt: params.nowIso,
    })
    .onConflictDoUpdate({
      target: proactiveDecisions.eventKey,
      set: {
        lastAction: params.lastAction,
        targetDate: params.targetDate,
        sourceSessionId: params.sourceSessionId ?? null,
        sourceMessageId: params.sourceMessageId ?? null,
        sourceSentAt: params.sourceSentAt ?? null,
        sourceTimezone: params.sourceTimezone ?? null,
        reason: params.reason ?? null,
        revision,
        updatedAt: params.nowIso,
      },
    })
    .run()
  return getProactiveDecision(db, params.eventKey)!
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
    groupId: row.groupId,
    deliveryId: row.deliveryId,
    fallbackChannel: (row.fallbackChannel as ProactiveChannel | null) ?? null,
    decisionRevision: row.decisionRevision,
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
        groupId: input.groupId ?? null,
        deliveryId: input.deliveryId ?? null,
        fallbackChannel: input.fallbackChannel ?? null,
        decisionRevision: input.decisionRevision ?? null,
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
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
      ...(input.fallbackChannel !== undefined ? { fallbackChannel: input.fallbackChannel } : {}),
      ...(input.decisionRevision !== undefined ? { decisionRevision: input.decisionRevision } : {}),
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

export function getProactiveEventsByIds(db: AppDb, ids: readonly string[]): ProactiveEventRow[] {
  if (ids.length === 0) return []
  return db
    .select()
    .from(proactiveEvents)
    .where(inArray(proactiveEvents.id, [...ids]))
    .all()
    .map(toEventRow)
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
      ...(patch.groupId !== undefined ? { groupId: patch.groupId } : {}),
      ...(patch.deliveryId !== undefined ? { deliveryId: patch.deliveryId } : {}),
      ...(patch.fallbackChannel !== undefined ? { fallbackChannel: patch.fallbackChannel } : {}),
      ...(patch.decisionRevision !== undefined ? { decisionRevision: patch.decisionRevision } : {}),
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

type DecisionRejectReason = 'stale' | 'duplicate' | 'missing-timestamp' | 'conflict-same-timestamp' | 'tie-cancel-wins'

function maxEventSentAtMs(events: readonly ProactiveEventRow[]): number | null {
  let max: number | null = null
  for (const event of events) {
    const ms = parseValidTimeMs(event.sourceSentAt)
    if (ms !== null && (max === null || ms > max)) max = ms
  }
  return max
}

function evaluateDecisionOrder(params: {
  decision: ProactiveDecisionRow | undefined
  existingEvents: readonly ProactiveEventRow[]
  op: ProactiveDecisionAction
  sourceMessageId?: string | null
  sourceSentAt?: string | null
  targetDate?: string | null
}): { allow: true } | { allow: false; reason: DecisionRejectReason } {
  const { decision, existingEvents, op, sourceMessageId, sourceSentAt, targetDate } = params
  const normalizedTarget = targetDate ?? null
  const incomingMs = parseValidTimeMs(sourceSentAt)

  if (decision && sourceMessageId && decision.sourceMessageId === sourceMessageId) {
    if (op === decision.lastAction && normalizedTarget === decision.targetDate) {
      return { allow: false, reason: 'duplicate' }
    }
    if (op === 'cancel' && decision.lastAction !== 'cancel') return { allow: true }
    if (op !== 'cancel' && decision.lastAction === 'cancel') return { allow: false, reason: 'tie-cancel-wins' }
  }

  const eventMaxMs = maxEventSentAtMs(existingEvents)
  const decisionMs = decision ? parseValidTimeMs(decision.sourceSentAt) : null
  const anchorMs =
    decisionMs !== null && eventMaxMs !== null ? Math.max(decisionMs, eventMaxMs) : (decisionMs ?? eventMaxMs)

  if (incomingMs === null) {
    if (anchorMs !== null) return { allow: false, reason: 'missing-timestamp' }
    if (decision?.lastAction === 'cancel' && op !== 'cancel') return { allow: false, reason: 'stale' }
    if (decision && op !== 'cancel') return { allow: false, reason: 'missing-timestamp' }
    return { allow: true }
  }

  if (anchorMs === null) return { allow: true }
  if (incomingMs < anchorMs) return { allow: false, reason: 'stale' }
  if (incomingMs > anchorMs) return { allow: true }

  // Identical timestamp: cancel wins; conflicting reschedule preserves original arrangement.
  if (op === 'cancel') {
    if (decision?.lastAction === 'cancel') return { allow: false, reason: 'duplicate' }
    return { allow: true }
  }
  if (decision?.lastAction === 'cancel') {
    return { allow: false, reason: 'tie-cancel-wins' }
  }
  if (decision && decision.targetDate !== normalizedTarget) {
    return { allow: false, reason: 'conflict-same-timestamp' }
  }
  if (
    !decision &&
    existingEvents.some((ev) => DECISION_MUTABLE_STATUSES.includes(ev.status) && ev.targetDate !== normalizedTarget)
  ) {
    return { allow: false, reason: 'conflict-same-timestamp' }
  }
  return { allow: true }
}

export function rescheduleEventByKey(
  db: AppDb,
  params: {
    eventKey: string
    op?: 'add' | 'update'
    sourceSessionId?: string | null
    sourceMessageId?: string | null
    sourceSentAt?: string | null
    sourceTimezone?: string | null
    reason?: string | null
    nextEvent: UpsertProactiveEventInput
  }
): {
  applied: boolean
  reason?: DecisionRejectReason | 'protected' | 'legacy-cancelled'
  cancelledIds: string[]
  event: ProactiveEventRow | null
  inserted: boolean
  updated: boolean
} {
  return runProactiveTransaction(db, () => {
    const existingEvents = listProactiveEventsByEventKey(db, params.eventKey)
    const decision = getProactiveDecision(db, params.eventKey)
    const incomingSentAt = params.sourceSentAt ?? params.nextEvent.sourceSentAt ?? null
    const incomingMsgId = params.sourceMessageId ?? params.nextEvent.sourceMessageId ?? null
    const incomingTz = params.sourceTimezone ?? params.nextEvent.sourceTimezone ?? null
    const op: 'add' | 'update' = params.op ?? 'update'

    const order = evaluateDecisionOrder({
      decision,
      existingEvents,
      op,
      sourceMessageId: incomingMsgId,
      sourceSentAt: incomingSentAt,
      targetDate: params.nextEvent.targetDate ?? null,
    })
    if (!order.allow) {
      return { applied: false, reason: order.reason, cancelledIds: [], event: null, inserted: false, updated: false }
    }

    const existingSameDedup = existingEvents.find((e) => e.dedupKey === params.nextEvent.dedupKey)
    if (existingSameDedup) {
      if (PROTECTED_OCCURRENCE_STATUSES.has(existingSameDedup.status) || existingSameDedup.status === 'delivering') {
        return {
          applied: false,
          reason: 'protected',
          cancelledIds: [],
          event: existingSameDedup,
          inserted: false,
          updated: false,
        }
      }
      // Legacy cancelled row without any recorded origin or decision must not auto-reactivate.
      if (existingSameDedup.status === 'cancelled' && !decision && !parseValidTimeMs(existingSameDedup.sourceSentAt)) {
        return {
          applied: false,
          reason: 'legacy-cancelled',
          cancelledIds: [],
          event: existingSameDedup,
          inserted: false,
          updated: false,
        }
      }
    }

    const nowIso = params.nextEvent.nowIso ?? new Date().toISOString()
    const savedDecision = saveProactiveDecision(db, {
      eventKey: params.eventKey,
      lastAction: op,
      targetDate: params.nextEvent.targetDate ?? null,
      sourceSessionId: params.sourceSessionId ?? null,
      sourceMessageId: incomingMsgId,
      sourceSentAt: incomingSentAt,
      sourceTimezone: incomingTz,
      reason: params.reason ?? params.nextEvent.changeSummary,
      nowIso,
    })

    const cancelledIds: string[] = []
    for (const event of existingEvents) {
      if (event.dedupKey === params.nextEvent.dedupKey) continue
      if (!DECISION_MUTABLE_STATUSES.includes(event.status)) continue
      db.update(proactiveEvents)
        .set({
          status: 'cancelled',
          payloadJson: stripCachedDraftFromPayload(event.payloadJson),
          groupId: null,
          deliveryId: null,
          fallbackChannel: null,
          decisionRevision: savedDecision.revision,
          updatedAt: nowIso,
        })
        .where(eq(proactiveEvents.id, event.id))
        .run()
      cancelledIds.push(event.id)
    }

    if (existingSameDedup && existingSameDedup.status === 'cancelled') {
      db.update(proactiveEvents)
        .set({
          eventKey: params.eventKey,
          sourceMessageId: incomingMsgId,
          sourceSentAt: incomingSentAt,
          sourceTimezone: incomingTz,
          source: params.nextEvent.source,
          category: params.nextEvent.category,
          priority: params.nextEvent.priority,
          mergeWindowKey: params.nextEvent.mergeWindowKey,
          tenseSwitchAt: params.nextEvent.tenseSwitchAt ?? null,
          allowModelSkip: params.nextEvent.allowModelSkip ? 1 : 0,
          title: params.nextEvent.title,
          changeSummary: params.nextEvent.changeSummary,
          payloadJson: stripCachedDraftFromPayload(params.nextEvent.payloadJson ?? '{}'),
          triggerAt: params.nextEvent.triggerAt,
          expiresAt: params.nextEvent.expiresAt,
          recurrence: params.nextEvent.recurrence ?? 'none',
          targetDate: params.nextEvent.targetDate ?? null,
          status: 'pending',
          retryCount: 0,
          nextRetryAt: null,
          nextCheckAt: params.nextEvent.nextCheckAt ?? params.nextEvent.triggerAt,
          mergedIntoId: null,
          groupId: null,
          deliveryId: null,
          fallbackChannel: null,
          decisionRevision: savedDecision.revision,
          updatedAt: nowIso,
        })
        .where(eq(proactiveEvents.id, existingSameDedup.id))
        .run()
      return {
        applied: true,
        cancelledIds,
        event: getProactiveEventById(db, existingSameDedup.id)!,
        inserted: false,
        updated: true,
      }
    }

    if (existingSameDedup && existingSameDedup.status === 'generating') {
      db.update(proactiveEvents)
        .set({
          sourceMessageId: incomingMsgId,
          sourceSentAt: incomingSentAt,
          sourceTimezone: incomingTz,
          title: params.nextEvent.title,
          changeSummary: params.nextEvent.changeSummary,
          payloadJson: stripCachedDraftFromPayload(params.nextEvent.payloadJson ?? '{}'),
          triggerAt: params.nextEvent.triggerAt,
          expiresAt: params.nextEvent.expiresAt,
          recurrence: params.nextEvent.recurrence ?? 'none',
          targetDate: params.nextEvent.targetDate ?? null,
          mergeWindowKey: params.nextEvent.mergeWindowKey,
          tenseSwitchAt: params.nextEvent.tenseSwitchAt ?? null,
          status: 'pending',
          nextCheckAt: params.nextEvent.nextCheckAt ?? params.nextEvent.triggerAt,
          groupId: null,
          deliveryId: null,
          fallbackChannel: null,
          decisionRevision: savedDecision.revision,
          updatedAt: nowIso,
        })
        .where(eq(proactiveEvents.id, existingSameDedup.id))
        .run()
      return {
        applied: true,
        cancelledIds,
        event: getProactiveEventById(db, existingSameDedup.id)!,
        inserted: false,
        updated: true,
      }
    }

    const upserted = upsertProactiveEvent(db, {
      ...params.nextEvent,
      eventKey: params.eventKey,
      sourceMessageId: incomingMsgId,
      sourceSentAt: incomingSentAt,
      sourceTimezone: incomingTz,
      payloadJson: stripCachedDraftFromPayload(params.nextEvent.payloadJson ?? '{}'),
      decisionRevision: savedDecision.revision,
      nowIso,
    })
    return {
      applied: true,
      cancelledIds,
      event: upserted.row,
      inserted: upserted.inserted,
      updated: upserted.updated,
    }
  })
}

export function cancelEventsByKey(
  db: AppDb,
  params: {
    eventKey: string
    sourceSessionId?: string | null
    sourceMessageId?: string | null
    sourceSentAt?: string | null
    sourceTimezone?: string | null
    reason?: string
    nowIso?: string
  }
): { cancelledCount: number; stale: boolean; reason?: DecisionRejectReason } {
  return runProactiveTransaction(db, () => {
    const existingEvents = listProactiveEventsByEventKey(db, params.eventKey)
    const decision = getProactiveDecision(db, params.eventKey)
    const order = evaluateDecisionOrder({
      decision,
      existingEvents,
      op: 'cancel',
      sourceMessageId: params.sourceMessageId ?? null,
      sourceSentAt: params.sourceSentAt ?? null,
      targetDate: null,
    })
    if (!order.allow) {
      return {
        cancelledCount: 0,
        stale: order.reason === 'stale' || order.reason === 'missing-timestamp',
        reason: order.reason,
      }
    }

    const nowIso = params.nowIso ?? new Date().toISOString()
    const savedDecision = saveProactiveDecision(db, {
      eventKey: params.eventKey,
      lastAction: 'cancel',
      targetDate: null,
      sourceSessionId: params.sourceSessionId ?? null,
      sourceMessageId: params.sourceMessageId ?? null,
      sourceSentAt: params.sourceSentAt ?? null,
      sourceTimezone: params.sourceTimezone ?? null,
      reason: params.reason ?? '用户取消提醒',
      nowIso,
    })

    const mutableRows = existingEvents.filter((event) => DECISION_MUTABLE_STATUSES.includes(event.status))
    for (const row of mutableRows) {
      db.update(proactiveEvents)
        .set({
          status: 'cancelled',
          ...(params.reason !== undefined ? { changeSummary: params.reason } : {}),
          payloadJson: stripCachedDraftFromPayload(row.payloadJson),
          groupId: null,
          deliveryId: null,
          fallbackChannel: null,
          decisionRevision: savedDecision.revision,
          updatedAt: nowIso,
        })
        .where(eq(proactiveEvents.id, row.id))
        .run()
    }

    return { cancelledCount: mutableRows.length, stale: false }
  })
}

export function listCalendarEventsByTargetDates(db: AppDb, targetDates: readonly string[]): ProactiveEventRow[] {
  if (targetDates.length === 0) return []
  return db
    .select()
    .from(proactiveEvents)
    .where(and(eq(proactiveEvents.source, 'calendar'), inArray(proactiveEvents.targetDate, [...targetDates])))
    .all()
    .map(toEventRow)
}

export function reactivateWithdrawnCalendarEvent(
  db: AppDb,
  id: string,
  input: UpsertProactiveEventInput
): ProactiveEventRow | undefined {
  const existing = getProactiveEventById(db, id)
  if (!existing || existing.source !== 'calendar' || existing.status !== 'cancelled') return undefined
  if (existing.changeSummary !== 'calendar_withdrawn') return undefined
  const nowIso = input.nowIso ?? new Date().toISOString()
  db.update(proactiveEvents)
    .set({
      priority: input.priority,
      mergeWindowKey: input.mergeWindowKey,
      tenseSwitchAt: input.tenseSwitchAt ?? null,
      allowModelSkip: input.allowModelSkip ? 1 : 0,
      title: input.title,
      changeSummary: input.changeSummary,
      payloadJson: stripCachedDraftFromPayload(input.payloadJson ?? '{}'),
      triggerAt: input.triggerAt,
      expiresAt: input.expiresAt,
      targetDate: input.targetDate ?? null,
      status: 'pending',
      retryCount: 0,
      nextRetryAt: null,
      nextCheckAt: input.nextCheckAt ?? input.triggerAt,
      mergedIntoId: null,
      groupId: null,
      deliveryId: null,
      fallbackChannel: null,
      updatedAt: nowIso,
    })
    .where(eq(proactiveEvents.id, id))
    .run()
  return getProactiveEventById(db, id)
}

export function recoverInterruptedProactiveState(
  db: AppDb,
  nowIso: string,
  hasPersistedDelivery?: (deliveryId: string, sessionId: string | null) => boolean
): { recoveredGenerating: number; markedUncertain: number; reconciledSent?: number } {
  const gen = db
    .update(proactiveEvents)
    .set({ status: 'pending', nextCheckAt: nowIso, updatedAt: nowIso })
    .where(eq(proactiveEvents.status, 'generating'))
    .run()

  const deliveringRows = listEventsByStatus(db, ['delivering'])
  let markedUncertain = 0
  let reconciledSent = 0
  const byDelivery = new Map<string, ProactiveEventRow[]>()
  for (const row of deliveringRows) {
    const key = row.deliveryId ?? `__none__:${row.id}`
    const bucket = byDelivery.get(key)
    if (bucket) bucket.push(row)
    else byDelivery.set(key, [row])
  }

  for (const [, rows] of byDelivery) {
    const deliveryId = rows[0]!.deliveryId
    const existingLedger = deliveryId ? getLedgerByDeliveryId(db, deliveryId) : undefined
    const persistedInHistory =
      deliveryId && hasPersistedDelivery ? hasPersistedDelivery(deliveryId, existingLedger?.sessionId ?? null) : false
    if (existingLedger?.action === 'sent' || persistedInHistory) {
      const sorted = [...rows].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1))
      const primary = sorted[0]!
      const siblings = sorted.slice(1)
      updateProactiveEvent(db, primary.id, {
        status: 'sent',
        nextRetryAt: null,
        payloadJson: stripCachedDraftFromPayload(primary.payloadJson),
        updatedAt: nowIso,
      })
      for (const s of siblings) {
        updateProactiveEvent(db, s.id, {
          status: 'merged',
          mergedIntoId: primary.id,
          nextRetryAt: null,
          payloadJson: stripCachedDraftFromPayload(s.payloadJson),
          updatedAt: nowIso,
        })
      }
      if (!existingLedger && deliveryId) {
        insertProactiveLedger(db, {
          eventId: primary.id,
          mergedEventIds: siblings.map((s) => s.id),
          action: 'sent',
          channel: 'desktop',
          targetChatId: 'desktop',
          messageText: null,
          deliveryId,
          historyStatus: 'written',
          reason: 'recovered-from-history',
          createdAt: nowIso,
        })
      }
      reconciledSent += rows.length
      continue
    }

    for (const row of rows) {
      updateProactiveEvent(db, row.id, {
        status: 'uncertain',
        nextRetryAt: null,
        payloadJson: stripCachedDraftFromPayload(row.payloadJson),
        updatedAt: nowIso,
      })
      markedUncertain += 1
    }
    if (!existingLedger) {
      const primary = rows[0]!
      insertProactiveLedger(db, {
        eventId: primary.id,
        mergedEventIds: rows.slice(1).map((r) => r.id),
        action: 'uncertain',
        channel: 'desktop',
        deliveryId,
        historyStatus: 'none',
        reason: 'interrupted-during-delivery',
        createdAt: nowIso,
      })
    }
  }

  return {
    recoveredGenerating: Number(gen.changes),
    markedUncertain,
    ...(reconciledSent > 0 ? { reconciledSent } : {}),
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
