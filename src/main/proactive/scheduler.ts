// Single-timer proactive scheduler managing recovery, writebacks, calendar refresh, gating, draft persistence, and delivery.

import { createHash, randomUUID } from 'node:crypto'
import { errorMessageOf } from '../chat/pi-shared.ts'
import type { AppDb } from '../db/client.ts'
import { getDefaultTimeZone, getLocalDateTimeParts } from './calendar-sensor.ts'
import { sameProactiveTarget } from './delivery.ts'
import type { ProactiveGenerationInput, ProactiveGenerationOutput } from './generator.ts'
import {
  computeEventTense,
  computeRetryDecision,
  evaluateDeliveryGate,
  groupMergeableEvents,
  isRetryableGenerationError,
  MAX_GENERATION_ATTEMPTS,
  type MergeableEventGroup,
} from './policy.ts'
import {
  getEarliestWakeAt,
  getLastConversationAt,
  getProactiveEventsByIds,
  getSessionLastEndedAt,
  insertProactiveLedger,
  listActionableEvents,
  listEventsByStatus,
  listPendingHistoryWritebacks,
  listRecentSentSummaries,
  recoverInterruptedProactiveState,
  runProactiveTransaction,
  stripCachedDraftFromPayload,
  updateLedgerHistoryStatus,
  updateProactiveEvent,
} from './store.ts'
import type {
  ProactiveChannel,
  ProactiveDeliveryResult,
  ProactiveEventRow,
  ProactiveTarget,
  SessionActivityState,
} from './types.ts'

export const MAX_SCHEDULER_DELAY_MS = 60_000
const CALENDAR_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000
const RECENT_SENT_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000

interface CachedDraft {
  targetKey: string
  channel: ProactiveChannel
  chatId: string
  sessionId: string | null
  originTarget?: ProactiveTarget
  timeZone: string
  localDate: string
  maxChunkChars: number
  eventIds: string[]
  contentFingerprint: string
  tenses: Record<string, 'preview' | 'current'>
  draft: ProactiveGenerationOutput
}

export interface ProactiveSchedulerDeps {
  db: AppDb
  now?: () => number
  timeZone?: string
  isModelConfigured: () => boolean
  scanCalendar: (now: Date) => Promise<void>
  resolveTarget: () => ProactiveTarget
  isTargetAuthorized?: (target: ProactiveTarget) => boolean
  hasPersistedDelivery?: (deliveryId: string, sessionId: string | null) => boolean
  peekDesktopFallbackSessionId: () => string | null
  getSessionActivityState: (sessionId: string | null) => Omit<SessionActivityState, 'lastEndedAtMs'>
  getMaxChunkChars: (channel: ProactiveChannel) => number
  getMemorySnapshotText: () => string | undefined
  getRecentDialogue: (sessionId: string | null) => Array<{ role: 'user' | 'assistant'; text: string }>
  getResponsePreferences: () => string | undefined
  generate: (params: { input: ProactiveGenerationInput; signal: AbortSignal }) => Promise<ProactiveGenerationOutput>
  deliver: (params: {
    target: ProactiveTarget
    deliveryId: string
    eventId: string
    title: string
    text: string
    createdAt: string
  }) => Promise<ProactiveDeliveryResult>
  appendProactiveMessage: (params: {
    sessionId: string
    deliveryId: string
    eventId?: string
    text: string
    createdAt?: string
  }) => Promise<{ appended: boolean; reason?: 'paused' | 'busy' | 'duplicate' | 'missing' }>
  pushLiveProactiveMessage: (sessionId: string, deliveryId: string, text: string) => void
  rolloverYearly: (event: ProactiveEventRow, nowIso: string, timeZone?: string) => void
  createDeliveryId?: () => string
}

export interface ProactiveScheduler {
  start: () => void
  stop: () => void
  reschedule: () => void
  onSystemResume: () => void
  runTick: () => Promise<void>
}

function targetKey(target: ProactiveTarget): string {
  return `${target.channel}:${target.chatId}:${target.sessionId ?? ''}`
}

function comparePriorityOrder(a: ProactiveEventRow, b: ProactiveEventRow): number {
  if (b.priority !== a.priority) return b.priority - a.priority
  const ta = Date.parse(a.triggerAt)
  const tb = Date.parse(b.triggerAt)
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb
  if (a.triggerAt !== b.triggerAt) return a.triggerAt < b.triggerAt ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function parsePayloadObject(payloadJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function isValidTarget(raw: unknown): raw is ProactiveTarget {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const t = raw as Record<string, unknown>
  if (t.channel !== 'wechat' && t.channel !== 'qq' && t.channel !== 'desktop') return false
  if (typeof t.chatId !== 'string') return false
  if (t.sessionId !== null && typeof t.sessionId !== 'string') return false
  return true
}

function readCachedDraftFromRow(row: ProactiveEventRow): CachedDraft | null {
  const obj = parsePayloadObject(row.payloadJson)
  const raw = obj._cachedDraft
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  if (
    typeof entry.targetKey !== 'string' ||
    (entry.channel !== 'wechat' && entry.channel !== 'qq' && entry.channel !== 'desktop') ||
    typeof entry.chatId !== 'string' ||
    (entry.sessionId !== null && typeof entry.sessionId !== 'string') ||
    typeof entry.timeZone !== 'string' ||
    typeof entry.localDate !== 'string' ||
    typeof entry.maxChunkChars !== 'number' ||
    !Array.isArray(entry.eventIds) ||
    !entry.eventIds.every((id) => typeof id === 'string') ||
    typeof entry.contentFingerprint !== 'string' ||
    typeof entry.tenses !== 'object' ||
    entry.tenses === null ||
    Array.isArray(entry.tenses) ||
    typeof entry.draft !== 'object' ||
    entry.draft === null ||
    Array.isArray(entry.draft)
  ) {
    return null
  }
  const d = entry.draft as Record<string, unknown>
  let draft: ProactiveGenerationOutput | null = null
  if (d.action === 'skip' && typeof d.title === 'string' && typeof d.reason === 'string') {
    draft = { action: 'skip', title: d.title, reason: d.reason }
  } else if (
    d.action === 'send' &&
    typeof d.title === 'string' &&
    typeof d.message === 'string' &&
    d.message.trim().length > 0 &&
    typeof d.reason === 'string'
  ) {
    draft = { action: 'send', title: d.title, message: d.message, reason: d.reason }
  }
  if (!draft) return null
  const tenses: Record<string, 'preview' | 'current'> = {}
  for (const [k, v] of Object.entries(entry.tenses as Record<string, unknown>)) {
    if (v !== 'preview' && v !== 'current') return null
    tenses[k] = v
  }
  const originTarget =
    entry.originTarget !== undefined ? (isValidTarget(entry.originTarget) ? entry.originTarget : null) : undefined
  if (originTarget === null) return null
  return {
    targetKey: entry.targetKey,
    channel: entry.channel,
    chatId: entry.chatId,
    sessionId: entry.sessionId,
    ...(originTarget ? { originTarget } : {}),
    timeZone: entry.timeZone,
    localDate: entry.localDate,
    maxChunkChars: entry.maxChunkChars,
    eventIds: [...(entry.eventIds as string[])].sort(),
    contentFingerprint: entry.contentFingerprint,
    tenses,
    draft,
  }
}

function payloadWithDraft(payloadJson: string, cached: CachedDraft): string {
  const obj = parsePayloadObject(payloadJson)
  obj._cachedDraft = cached
  return JSON.stringify(obj)
}

function sameSortedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function computeContentFingerprint(
  rows: readonly ProactiveEventRow[],
  nowMs: number
): {
  eventIds: string[]
  tenses: Record<string, 'preview' | 'current'>
  contentFingerprint: string
} {
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const eventIds = sorted.map((r) => r.id)
  const tenses: Record<string, 'preview' | 'current'> = {}
  const canonical = sorted.map((r) => {
    const tense = computeEventTense(r, nowMs)
    tenses[r.id] = tense
    return {
      id: r.id,
      eventKey: r.eventKey,
      title: r.title,
      changeSummary: r.changeSummary,
      payload: stripCachedDraftFromPayload(r.payloadJson),
      targetDate: r.targetDate,
      allowModelSkip: r.allowModelSkip,
      tense,
      decisionRevision: r.decisionRevision,
    }
  })
  const contentFingerprint = createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
  return { eventIds, tenses, contentFingerprint }
}

function buildCachedDraft(params: {
  rows: readonly ProactiveEventRow[]
  target: ProactiveTarget
  originTarget?: ProactiveTarget
  timeZone: string
  nowMs: number
  maxChunkChars: number
  draft: ProactiveGenerationOutput
}): CachedDraft {
  const localDate = getLocalDateTimeParts(new Date(params.nowMs), params.timeZone).dateStr
  const fp = computeContentFingerprint(params.rows, params.nowMs)
  return {
    targetKey: targetKey(params.target),
    channel: params.target.channel,
    chatId: params.target.chatId,
    sessionId: params.target.sessionId,
    ...(params.originTarget ? { originTarget: params.originTarget } : {}),
    timeZone: params.timeZone,
    localDate,
    maxChunkChars: params.maxChunkChars,
    eventIds: fp.eventIds,
    contentFingerprint: fp.contentFingerprint,
    tenses: fp.tenses,
    draft: params.draft,
  }
}

export function createProactiveScheduler(deps: ProactiveSchedulerDeps): ProactiveScheduler {
  const now = deps.now ?? Date.now
  const createDeliveryId = deps.createDeliveryId ?? randomUUID

  let started = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let activeAbort: AbortController | null = null
  let activeTickPromise: Promise<void> | null = null
  let tickQueued = false
  let lastCalendarScanMs: number | null = null
  let lastCalendarDateStr: string | null = null

  function getTimeZone(): string {
    return deps.timeZone ?? getDefaultTimeZone()
  }

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function scheduleNext(): void {
    clearTimer()
    if (!started || stopped) return
    const currentMs = now()
    let delayMs = MAX_SCHEDULER_DELAY_MS
    if (deps.isModelConfigured()) {
      const earliestIso = getEarliestWakeAt(deps.db)
      if (earliestIso) {
        const wakeMs = Date.parse(earliestIso)
        if (Number.isFinite(wakeMs)) {
          delayMs = Math.max(1000, Math.min(MAX_SCHEDULER_DELAY_MS, wakeMs - currentMs))
        }
      }
    }
    if (listPendingHistoryWritebacks(deps.db).length > 0) {
      delayMs = Math.min(delayMs, 5000)
    }
    timer = setTimeout(() => {
      timer = null
      void runTick()
    }, delayMs)
    timer.unref?.()
  }

  function buildSessionState(sessionId: string | null): SessionActivityState {
    if (!sessionId) {
      return { exists: false, busy: false, paused: false, hasActiveTasks: false, lastEndedAtMs: null }
    }
    const base = deps.getSessionActivityState(sessionId)
    return {
      ...base,
      lastEndedAtMs: getSessionLastEndedAt(deps.db, sessionId),
    }
  }

  function readDraftFromRows(rows: readonly ProactiveEventRow[]): CachedDraft | null {
    for (const row of rows) {
      const cached = readCachedDraftFromRow(row)
      if (cached) return cached
    }
    return null
  }

  function saveDraftOnRows(rows: readonly ProactiveEventRow[], cached: CachedDraft, nowIso: string): void {
    const primary = rows[0]
    if (!primary) return
    for (const row of rows) {
      const nextPayload =
        row.id === primary.id ? payloadWithDraft(row.payloadJson, cached) : stripCachedDraftFromPayload(row.payloadJson)
      updateProactiveEvent(deps.db, row.id, {
        payloadJson: nextPayload,
        updatedAt: nowIso,
      })
    }
  }

  function isDraftValidForRows(
    cached: CachedDraft,
    rows: readonly ProactiveEventRow[],
    target: ProactiveTarget,
    timeZone: string,
    nowMs: number,
    maxChunkChars: number
  ): boolean {
    if (cached.targetKey !== targetKey(target)) return false
    if (cached.timeZone !== timeZone) return false
    if (cached.maxChunkChars !== maxChunkChars) return false
    if (cached.originTarget && deps.isTargetAuthorized && !deps.isTargetAuthorized(cached.originTarget)) {
      return false
    }
    const currentFp = computeContentFingerprint(rows, nowMs)
    if (!sameSortedIds(cached.eventIds, currentFp.eventIds)) return false
    if (cached.contentFingerprint !== currentFp.contentFingerprint) return false
    for (const id of currentFp.eventIds) {
      if (cached.tenses[id] !== currentFp.tenses[id]) return false
    }
    if (rows.some((r) => r.targetDate !== null)) {
      const currentLocalDate = getLocalDateTimeParts(new Date(nowMs), timeZone).dateStr
      if (cached.localDate !== currentLocalDate) return false
    }
    return true
  }

  function resolveEffectiveTarget(rows: readonly ProactiveEventRow[]): {
    target: ProactiveTarget
    isFallbackDesktop: boolean
  } {
    if (rows.some((r) => r.fallbackChannel === 'desktop')) {
      return {
        target: { channel: 'desktop', chatId: 'desktop', sessionId: deps.peekDesktopFallbackSessionId() },
        isFallbackDesktop: true,
      }
    }
    return { target: deps.resolveTarget(), isFallbackDesktop: false }
  }

  async function flushPendingWritebacks(): Promise<void> {
    const pending = listPendingHistoryWritebacks(deps.db)
    for (const row of pending) {
      if (stopped) return
      try {
        if (!row.sessionId || !row.deliveryId || !row.messageText) {
          updateLedgerHistoryStatus(deps.db, row.id, 'failed')
          continue
        }
        const res = await deps.appendProactiveMessage({
          sessionId: row.sessionId,
          deliveryId: row.deliveryId,
          eventId: row.eventId,
          text: row.messageText,
          createdAt: row.createdAt,
        })
        if (res.appended || res.reason === 'duplicate') {
          updateLedgerHistoryStatus(deps.db, row.id, 'written', row.sessionId)
          if (res.appended) {
            deps.pushLiveProactiveMessage(row.sessionId, row.deliveryId, row.messageText)
          }
        } else if (res.reason === 'missing') {
          updateLedgerHistoryStatus(deps.db, row.id, 'failed', row.sessionId)
        }
      } catch {
        // Keep history_status='pending' for retry on next tick; never flip sent ledger or block later rows.
      }
    }
  }

  async function scanCalendarIfNeeded(currentMs: number): Promise<void> {
    const tz = getTimeZone()
    const dateStr = getLocalDateTimeParts(new Date(currentMs), tz).dateStr
    const needsScan =
      lastCalendarScanMs === null ||
      lastCalendarDateStr !== dateStr ||
      currentMs - lastCalendarScanMs >= CALENDAR_REFRESH_INTERVAL_MS
    if (!needsScan) return
    lastCalendarScanMs = currentMs
    lastCalendarDateStr = dateStr
    try {
      await deps.scanCalendar(new Date(currentMs))
    } catch {
      // Calendar sync failures must never block pending event delivery.
    }
  }

  function expireEvent(event: ProactiveEventRow, nowIso: string): void {
    updateProactiveEvent(deps.db, event.id, {
      status: 'expired',
      nextRetryAt: null,
      deliveryId: null,
      payloadJson: stripCachedDraftFromPayload(event.payloadJson),
      updatedAt: nowIso,
    })
    if (event.recurrence === 'yearly') {
      deps.rolloverYearly(event, nowIso, deps.timeZone)
    }
  }

  function expireOverdueEvents(currentMs: number): void {
    const nowIso = new Date(currentMs).toISOString()
    const active = listEventsByStatus(deps.db, ['pending', 'retry_wait'])
    for (const event of active) {
      const expiresMs = Date.parse(event.expiresAt)
      if (Number.isFinite(expiresMs) && expiresMs <= currentMs) {
        expireEvent(event, nowIso)
      }
    }
  }

  function filterAndExpireRows(
    ids: readonly string[],
    allowedStatuses: ReadonlySet<ProactiveEventRow['status']>,
    nowMs: number,
    nowIso: string,
    expectedRevisions?: ReadonlyMap<string, number | null>
  ): ProactiveEventRow[] {
    const fresh = getProactiveEventsByIds(deps.db, ids)
    const surviving: ProactiveEventRow[] = []
    for (const row of fresh) {
      if (!allowedStatuses.has(row.status)) continue
      if (
        expectedRevisions &&
        expectedRevisions.has(row.id) &&
        row.decisionRevision !== expectedRevisions.get(row.id)
      ) {
        continue
      }
      const expiresMs = Date.parse(row.expiresAt)
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
        expireEvent(row, nowIso)
        continue
      }
      surviving.push(row)
    }
    return surviving.sort(comparePriorityOrder)
  }

  function deferRows(rows: readonly ProactiveEventRow[], nextCheckAt: string, nowIso: string): void {
    for (const row of rows) {
      updateProactiveEvent(deps.db, row.id, {
        status: row.status === 'retry_wait' ? 'retry_wait' : 'pending',
        deliveryId: null,
        nextCheckAt,
        updatedAt: nowIso,
      })
    }
  }

  function failRows(params: {
    rows: readonly ProactiveEventRow[]
    target: ProactiveTarget
    reason: string
    deliveryId?: string | null
    messageText?: string | null
    retryCount?: number
    nowIso: string
  }): void {
    const { rows, target, reason, nowIso } = params
    if (rows.length === 0) return
    const sorted = [...rows].sort(comparePriorityOrder)
    const primary = sorted[0]!
    const siblings = sorted.slice(1)
    runProactiveTransaction(deps.db, () => {
      for (const row of sorted) {
        updateProactiveEvent(deps.db, row.id, {
          status: 'failed',
          ...(params.retryCount !== undefined ? { retryCount: params.retryCount } : {}),
          nextRetryAt: null,
          deliveryId: params.deliveryId ?? row.deliveryId ?? null,
          payloadJson: stripCachedDraftFromPayload(row.payloadJson),
          updatedAt: nowIso,
        })
      }
      insertProactiveLedger(deps.db, {
        eventId: primary.id,
        mergedEventIds: siblings.map((s) => s.id),
        action: 'failed',
        channel: target.channel,
        targetChatId: target.chatId,
        sessionId: target.sessionId,
        messageText: params.messageText ?? null,
        deliveryId: params.deliveryId ?? null,
        historyStatus: 'none',
        reason,
        createdAt: nowIso,
      })
      for (const row of sorted) {
        if (row.recurrence === 'yearly') {
          deps.rolloverYearly(row, nowIso, deps.timeZone)
        }
      }
    })
  }

  function finalizeSent(params: {
    rows: readonly ProactiveEventRow[]
    result: Extract<ProactiveDeliveryResult, { status: 'sent' }>
    draft: Extract<ProactiveGenerationOutput, { action: 'send' }>
    nowIso: string
  }): Promise<void> {
    const sorted = [...params.rows].sort(comparePriorityOrder)
    const primary = sorted[0]!
    const siblings = sorted.slice(1)
    const { result, draft, nowIso } = params
    const imSent = result.channel !== 'desktop'

    const ledgerRow = runProactiveTransaction(deps.db, () => {
      updateProactiveEvent(deps.db, primary.id, {
        status: 'sent',
        nextRetryAt: null,
        deliveryId: result.deliveryId,
        payloadJson: stripCachedDraftFromPayload(primary.payloadJson),
        updatedAt: nowIso,
      })
      for (const sibling of siblings) {
        updateProactiveEvent(deps.db, sibling.id, {
          status: 'merged',
          mergedIntoId: primary.id,
          nextRetryAt: null,
          deliveryId: result.deliveryId,
          payloadJson: stripCachedDraftFromPayload(sibling.payloadJson),
          updatedAt: nowIso,
        })
      }
      const inserted = insertProactiveLedger(deps.db, {
        eventId: primary.id,
        mergedEventIds: siblings.map((s) => s.id),
        action: 'sent',
        channel: result.channel,
        targetChatId: result.targetChatId,
        sessionId: result.sessionId,
        messageText: draft.message,
        deliveryId: result.deliveryId,
        historyStatus: imSent ? 'pending' : 'written',
        reason: draft.reason,
        createdAt: nowIso,
      })
      for (const row of sorted) {
        if (row.recurrence === 'yearly') {
          deps.rolloverYearly(row, nowIso, deps.timeZone)
        }
      }
      return inserted
    })

    if (imSent && result.sessionId) {
      return Promise.resolve()
        .then(() =>
          deps.appendProactiveMessage({
            sessionId: result.sessionId!,
            deliveryId: result.deliveryId,
            eventId: primary.id,
            text: draft.message,
            createdAt: nowIso,
          })
        )
        .then((res) => {
          if (res.appended || res.reason === 'duplicate') {
            updateLedgerHistoryStatus(deps.db, ledgerRow.id, 'written', result.sessionId)
            if (res.appended) {
              deps.pushLiveProactiveMessage(result.sessionId!, result.deliveryId, draft.message)
            }
          }
        })
        .catch(() => {
          // Leave history_status='pending' for retry on next tick; never resend IM.
        })
    }
    return Promise.resolve()
  }

  function finalizeUncertain(params: {
    rows: readonly ProactiveEventRow[]
    result: Extract<ProactiveDeliveryResult, { status: 'uncertain' }>
    draft: Extract<ProactiveGenerationOutput, { action: 'send' }>
    nowIso: string
  }): void {
    const sorted = [...params.rows].sort(comparePriorityOrder)
    const primary = sorted[0]!
    const siblings = sorted.slice(1)
    runProactiveTransaction(deps.db, () => {
      for (const row of sorted) {
        updateProactiveEvent(deps.db, row.id, {
          status: 'uncertain',
          nextRetryAt: null,
          deliveryId: params.result.deliveryId,
          payloadJson: stripCachedDraftFromPayload(row.payloadJson),
          updatedAt: params.nowIso,
        })
      }
      insertProactiveLedger(deps.db, {
        eventId: primary.id,
        mergedEventIds: siblings.map((s) => s.id),
        action: 'uncertain',
        channel: params.result.channel,
        targetChatId: params.result.targetChatId,
        sessionId: params.result.sessionId,
        messageText: params.draft.message,
        deliveryId: params.result.deliveryId,
        historyStatus: 'none',
        reason: params.result.error,
        createdAt: params.nowIso,
      })
    })
  }

  async function processGroup(group: MergeableEventGroup, signal: AbortSignal): Promise<void> {
    const tz = getTimeZone()
    const initialNowMs = now()
    const initialNowIso = new Date(initialNowMs).toISOString()
    const activeStatuses = new Set<ProactiveEventRow['status']>(['pending', 'retry_wait'])
    const surviving = filterAndExpireRows(
      group.events.map((e) => e.id),
      activeStatuses,
      initialNowMs,
      initialNowIso
    )
    if (surviving.length === 0) return

    const { target: initialTarget, isFallbackDesktop } = resolveEffectiveTarget(surviving)
    const initialGate = evaluateDeliveryGate({
      nowMs: initialNowMs,
      timeZone: tz,
      expiresAt: new Date(initialNowMs + 86_400_000).toISOString(),
      sessionState: buildSessionState(initialTarget.sessionId),
      lastConversationAtMs: getLastConversationAt(deps.db, initialTarget.channel),
    })

    if (!initialGate.allow) {
      deferRows(surviving, initialGate.nextCheckAt, initialNowIso)
      return
    }

    const initialMaxChars = deps.getMaxChunkChars(initialTarget.channel)
    const cached = readDraftFromRows(surviving)
    let draft: ProactiveGenerationOutput
    let draftMeta: CachedDraft | null = null
    let usedFreshGeneration = false
    let expectedRevisions = new Map<string, number | null>(surviving.map((r) => [r.id, r.decisionRevision]))
    let draftRowIds = surviving.map((r) => r.id)
    let attemptsUsed = Math.max(...surviving.map((r) => r.retryCount))

    if (cached && isDraftValidForRows(cached, surviving, initialTarget, tz, initialNowMs, initialMaxChars)) {
      draft = cached.draft
      draftMeta = cached
    } else {
      usedFreshGeneration = true
      const claimResult = runProactiveTransaction(deps.db, () => {
        const freshRows = filterAndExpireRows(
          surviving.map((r) => r.id),
          activeStatuses,
          initialNowMs,
          initialNowIso
        )
        if (freshRows.length === 0) return { kind: 'empty' as const }
        const nextAttempt = Math.max(...freshRows.map((r) => r.retryCount)) + 1
        if (nextAttempt > MAX_GENERATION_ATTEMPTS) {
          return { kind: 'exhausted' as const, rows: freshRows, attempt: nextAttempt - 1 }
        }
        const groupId = freshRows.find((r) => r.groupId)?.groupId ?? randomUUID()
        for (const row of freshRows) {
          updateProactiveEvent(deps.db, row.id, {
            status: 'generating',
            groupId,
            retryCount: nextAttempt,
            nextRetryAt: null,
            deliveryId: null,
            payloadJson: stripCachedDraftFromPayload(row.payloadJson),
            updatedAt: initialNowIso,
          })
        }
        return { kind: 'claimed' as const, rows: freshRows, attempt: nextAttempt }
      })

      if (claimResult.kind === 'empty') return
      if (claimResult.kind === 'exhausted') {
        failRows({
          rows: claimResult.rows,
          target: initialTarget,
          reason: 'max-generation-attempts-exceeded',
          retryCount: claimResult.attempt,
          nowIso: initialNowIso,
        })
        return
      }

      const claimedRows = claimResult.rows
      attemptsUsed = claimResult.attempt
      draftRowIds = claimedRows.map((r) => r.id)
      expectedRevisions = new Map(claimedRows.map((r) => [r.id, r.decisionRevision]))

      const genFp = computeContentFingerprint(claimedRows, initialNowMs)
      const sinceIso = new Date(initialNowMs - RECENT_SENT_LOOKBACK_MS).toISOString()
      const recentSentSummaries = listRecentSentSummaries(deps.db, sinceIso, 10)
        .map((r) => (r.messageText ?? '').trim().slice(0, 120))
        .filter(Boolean)

      const genInput: ProactiveGenerationInput = {
        items: claimedRows.map((event) => ({
          title: event.title,
          changeSummary: event.changeSummary,
          tense: genFp.tenses[event.id]!,
          allowModelSkip: event.allowModelSkip,
          payloadJson: stripCachedDraftFromPayload(event.payloadJson),
        })),
        allowModelSkip: claimedRows.every((r) => r.allowModelSkip),
        memorySnapshotText: deps.getMemorySnapshotText(),
        recentDialogue: deps.getRecentDialogue(initialTarget.sessionId),
        responsePreferences: deps.getResponsePreferences(),
        recentSentSummaries,
        maxChunkChars: initialMaxChars,
        nowIso: initialNowIso,
        timeZone: tz,
      }

      try {
        draft = await deps.generate({ input: genInput, signal })
      } catch (err) {
        const failNowMs = now()
        const failNowIso = new Date(failNowMs).toISOString()
        const genStatuses = new Set<ProactiveEventRow['status']>(['generating'])
        const stillGenerating = filterAndExpireRows(draftRowIds, genStatuses, failNowMs, failNowIso, expectedRevisions)
        if (stillGenerating.length === 0) return

        if (signal.aborted || stopped) {
          for (const row of stillGenerating) {
            updateProactiveEvent(deps.db, row.id, {
              status: 'pending',
              nextCheckAt: failNowIso,
              updatedAt: failNowIso,
            })
          }
          return
        }

        if (isRetryableGenerationError(err)) {
          const retryRows: Array<{ row: ProactiveEventRow; nextCheckAt: string }> = []
          const exhaustedRows: ProactiveEventRow[] = []
          runProactiveTransaction(deps.db, () => {
            for (const row of stillGenerating) {
              const decision = computeRetryDecision({
                retryCount: attemptsUsed - 1,
                nowMs: failNowMs,
                expiresAt: row.expiresAt,
              })
              if (decision.retry) {
                retryRows.push({ row, nextCheckAt: decision.nextCheckAt })
              } else if (decision.terminalStatus === 'expired') {
                expireEvent(row, failNowIso)
              } else {
                exhaustedRows.push(row)
              }
            }
            for (const entry of retryRows) {
              updateProactiveEvent(deps.db, entry.row.id, {
                status: 'retry_wait',
                retryCount: attemptsUsed,
                nextRetryAt: entry.nextCheckAt,
                nextCheckAt: entry.nextCheckAt,
                updatedAt: failNowIso,
              })
            }
          })
          if (exhaustedRows.length > 0) {
            failRows({
              rows: exhaustedRows,
              target: initialTarget,
              reason: errorMessageOf(err),
              retryCount: attemptsUsed,
              nowIso: failNowIso,
            })
          }
          return
        }

        failRows({
          rows: stillGenerating,
          target: initialTarget,
          reason: errorMessageOf(err),
          retryCount: attemptsUsed,
          nowIso: failNowIso,
        })
        return
      }

      draftMeta = buildCachedDraft({
        rows: claimedRows,
        target: initialTarget,
        timeZone: tz,
        nowMs: initialNowMs,
        maxChunkChars: initialMaxChars,
        draft,
      })
    }

    const expectedStatuses = new Set<ProactiveEventRow['status']>(
      usedFreshGeneration ? ['generating'] : ['pending', 'retry_wait']
    )

    if (signal.aborted || stopped) {
      if (usedFreshGeneration) {
        const revertNowMs = now()
        const revertIso = new Date(revertNowMs).toISOString()
        const stillGenerating = filterAndExpireRows(
          draftRowIds,
          expectedStatuses,
          revertNowMs,
          revertIso,
          expectedRevisions
        )
        for (const row of stillGenerating) {
          updateProactiveEvent(deps.db, row.id, {
            status: 'pending',
            nextCheckAt: revertIso,
            updatedAt: revertIso,
          })
        }
      }
      return
    }

    // Recheck DB truth, expiry, coverage, tense, and target authorization before acting on the draft.
    const recheckNowMs = now()
    const recheckNowIso = new Date(recheckNowMs).toISOString()
    const remaining = filterAndExpireRows(draftRowIds, expectedStatuses, recheckNowMs, recheckNowIso, expectedRevisions)
    if (remaining.length === 0) return

    const recheckedResolved = resolveEffectiveTarget(remaining)
    const recheckedTarget = recheckedResolved.target
    const recheckedMaxChars = deps.getMaxChunkChars(recheckedTarget.channel)
    const targetChanged =
      !isFallbackDesktop && !recheckedResolved.isFallbackDesktop && !sameProactiveTarget(initialTarget, recheckedTarget)
    const draftStillValid =
      draftMeta !== null &&
      !targetChanged &&
      isDraftValidForRows(draftMeta, remaining, recheckedTarget, tz, recheckNowMs, recheckedMaxChars)

    if (!draftStillValid) {
      runProactiveTransaction(deps.db, () => {
        for (const row of remaining) {
          updateProactiveEvent(deps.db, row.id, {
            status: 'pending',
            nextCheckAt: recheckNowIso,
            deliveryId: null,
            payloadJson: stripCachedDraftFromPayload(row.payloadJson),
            updatedAt: recheckNowIso,
          })
        }
      })
      return
    }

    if (draft.action === 'skip') {
      if (!remaining.every((r) => r.allowModelSkip)) {
        failRows({
          rows: remaining,
          target: recheckedTarget,
          reason: 'model-skip-disallowed',
          nowIso: recheckNowIso,
        })
        return
      }
      const sorted = [...remaining].sort(comparePriorityOrder)
      const primary = sorted[0]!
      const siblings = sorted.slice(1)
      runProactiveTransaction(deps.db, () => {
        for (const row of sorted) {
          updateProactiveEvent(deps.db, row.id, {
            status: 'skipped',
            nextRetryAt: null,
            deliveryId: null,
            payloadJson: stripCachedDraftFromPayload(row.payloadJson),
            updatedAt: recheckNowIso,
          })
        }
        insertProactiveLedger(deps.db, {
          eventId: primary.id,
          mergedEventIds: siblings.map((s) => s.id),
          action: 'skipped',
          channel: recheckedTarget.channel,
          targetChatId: recheckedTarget.chatId,
          sessionId: recheckedTarget.sessionId,
          reason: draft.reason,
          historyStatus: 'none',
          createdAt: recheckNowIso,
        })
      })
      return
    }

    const recheckGate = evaluateDeliveryGate({
      nowMs: recheckNowMs,
      timeZone: tz,
      expiresAt: new Date(recheckNowMs + 86_400_000).toISOString(),
      sessionState: buildSessionState(recheckedTarget.sessionId),
      lastConversationAtMs: getLastConversationAt(deps.db, recheckedTarget.channel),
    })

    if (!recheckGate.allow) {
      runProactiveTransaction(deps.db, () => {
        for (const row of remaining) {
          updateProactiveEvent(deps.db, row.id, {
            status: 'pending',
            nextCheckAt: recheckGate.nextCheckAt,
            deliveryId: null,
            updatedAt: recheckNowIso,
          })
        }
        saveDraftOnRows(remaining, draftMeta!, recheckNowIso)
      })
      return
    }

    // Atomically lock every member of the group in delivering state with one shared deliveryId.
    const deliveryId = createDeliveryId()
    const lockedRows = runProactiveTransaction(deps.db, () => {
      const checkRows = filterAndExpireRows(
        remaining.map((r) => r.id),
        expectedStatuses,
        now(),
        recheckNowIso,
        expectedRevisions
      )
      if (checkRows.length === 0) return null
      if (!sameSortedIds(checkRows.map((r) => r.id).sort(), remaining.map((r) => r.id).sort())) {
        for (const row of checkRows) {
          updateProactiveEvent(deps.db, row.id, {
            status: 'pending',
            nextCheckAt: recheckNowIso,
            deliveryId: null,
            payloadJson: stripCachedDraftFromPayload(row.payloadJson),
            updatedAt: recheckNowIso,
          })
        }
        return null
      }
      for (const row of checkRows) {
        updateProactiveEvent(deps.db, row.id, {
          status: 'delivering',
          deliveryId,
          payloadJson: stripCachedDraftFromPayload(row.payloadJson),
          updatedAt: recheckNowIso,
        })
      }
      return checkRows
    })
    if (!lockedRows) return

    const primary = lockedRows[0]!
    let finalResult: ProactiveDeliveryResult
    try {
      finalResult = await deps.deliver({
        target: recheckedTarget,
        deliveryId,
        eventId: primary.id,
        title: draft.title,
        text: draft.message,
        createdAt: recheckNowIso,
      })
    } catch (err) {
      finalResult = {
        status: 'uncertain',
        deliveryId,
        error: errorMessageOf(err),
        channel: recheckedTarget.channel,
        targetChatId: recheckedTarget.chatId,
        sessionId: recheckedTarget.sessionId,
      }
    }

    // Explicit IM refusal persists desktop fallback target so subsequent waits never re-generate or re-hit IM.
    if (finalResult.status === 'failed' && recheckedTarget.channel !== 'desktop') {
      const fallbackNowMs = now()
      const fallbackNowIso = new Date(fallbackNowMs).toISOString()
      const fallbackSurviving = filterAndExpireRows(
        lockedRows.map((r) => r.id),
        new Set<ProactiveEventRow['status']>(['delivering']),
        fallbackNowMs,
        fallbackNowIso,
        expectedRevisions
      )
      if (fallbackSurviving.length === 0) return

      const desktopTarget: ProactiveTarget = {
        channel: 'desktop',
        chatId: 'desktop',
        sessionId: deps.peekDesktopFallbackSessionId(),
      }
      const desktopMaxChars = deps.getMaxChunkChars('desktop')
      const desktopGate = evaluateDeliveryGate({
        nowMs: fallbackNowMs,
        timeZone: tz,
        expiresAt: new Date(fallbackNowMs + 86_400_000).toISOString(),
        sessionState: buildSessionState(desktopTarget.sessionId),
        lastConversationAtMs: getLastConversationAt(deps.db, 'desktop'),
      })
      const canReuseForDesktop =
        fallbackSurviving.length === lockedRows.length && draft.message.length <= desktopMaxChars

      if (!desktopGate.allow) {
        runProactiveTransaction(deps.db, () => {
          for (const row of fallbackSurviving) {
            updateProactiveEvent(deps.db, row.id, {
              status: 'pending',
              fallbackChannel: 'desktop',
              deliveryId: null,
              nextCheckAt: desktopGate.nextCheckAt,
              payloadJson: stripCachedDraftFromPayload(row.payloadJson),
              updatedAt: fallbackNowIso,
            })
          }
          if (canReuseForDesktop) {
            saveDraftOnRows(
              fallbackSurviving,
              buildCachedDraft({
                rows: fallbackSurviving,
                target: desktopTarget,
                originTarget: recheckedTarget,
                timeZone: tz,
                nowMs: fallbackNowMs,
                maxChunkChars: desktopMaxChars,
                draft,
              }),
              fallbackNowIso
            )
          }
        })
        return
      }

      if (!canReuseForDesktop) {
        runProactiveTransaction(deps.db, () => {
          for (const row of fallbackSurviving) {
            updateProactiveEvent(deps.db, row.id, {
              status: 'pending',
              fallbackChannel: 'desktop',
              deliveryId: null,
              nextCheckAt: fallbackNowIso,
              payloadJson: stripCachedDraftFromPayload(row.payloadJson),
              updatedAt: fallbackNowIso,
            })
          }
        })
        return
      }

      for (const row of fallbackSurviving) {
        updateProactiveEvent(deps.db, row.id, { fallbackChannel: 'desktop', updatedAt: fallbackNowIso })
      }
      try {
        finalResult = await deps.deliver({
          target: desktopTarget,
          deliveryId,
          eventId: fallbackSurviving[0]!.id,
          title: draft.title,
          text: draft.message,
          createdAt: fallbackNowIso,
        })
      } catch (err) {
        finalResult = {
          status: 'uncertain',
          deliveryId,
          error: errorMessageOf(err),
          channel: 'desktop',
          targetChatId: 'desktop',
          sessionId: desktopTarget.sessionId,
        }
      }
    }

    const doneIso = new Date(now()).toISOString()
    if (finalResult.status === 'sent') {
      await finalizeSent({ rows: lockedRows, result: finalResult, draft, nowIso: doneIso })
      return
    }

    if (finalResult.status === 'uncertain') {
      finalizeUncertain({ rows: lockedRows, result: finalResult, draft, nowIso: doneIso })
      return
    }

    failRows({
      rows: lockedRows,
      target: recheckedTarget,
      reason: finalResult.error,
      deliveryId,
      messageText: draft.message,
      nowIso: doneIso,
    })
  }

  async function executeSingleTick(): Promise<void> {
    if (stopped) return
    const controller = new AbortController()
    activeAbort = controller
    try {
      await flushPendingWritebacks()
      if (stopped || !deps.isModelConfigured()) return

      const currentMs = now()
      await scanCalendarIfNeeded(currentMs)
      if (stopped) return

      const evalMs = now()
      expireOverdueEvents(evalMs)
      const actionable = listActionableEvents(deps.db, new Date(evalMs).toISOString())
      const groups = groupMergeableEvents(actionable, evalMs)
      for (const group of groups) {
        if (stopped || controller.signal.aborted) break
        await processGroup(group, controller.signal)
      }
    } finally {
      if (activeAbort === controller) activeAbort = null
      scheduleNext()
    }
  }

  function runTick(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (activeTickPromise) {
      tickQueued = true
      return activeTickPromise
    }
    const loop = (async () => {
      do {
        tickQueued = false
        await executeSingleTick()
      } while (tickQueued && !stopped)
    })()
    activeTickPromise = loop
    return loop.finally(() => {
      if (activeTickPromise === loop) activeTickPromise = null
    })
  }

  return {
    start() {
      if (started) return
      started = true
      stopped = false
      recoverInterruptedProactiveState(deps.db, new Date(now()).toISOString(), deps.hasPersistedDelivery)
      void runTick()
    },
    stop() {
      stopped = true
      started = false
      clearTimer()
      activeAbort?.abort()
      activeAbort = null
    },
    reschedule() {
      if (!started || stopped) return
      scheduleNext()
    },
    onSystemResume() {
      if (!started || stopped) return
      void runTick()
    },
    runTick,
  }
}
