// Single-timer proactive scheduler managing recovery, writebacks, calendar refresh, gating, draft caching, and delivery.

import { randomUUID } from 'node:crypto'
import { errorMessageOf } from '../chat/pi-shared.ts'
import type { AppDb } from '../db/client.ts'
import { getDefaultTimeZone, getLocalDateTimeParts } from './calendar-sensor.ts'
import {
  computeRetryDecision,
  evaluateDeliveryGate,
  groupMergeableEvents,
  isRetryableGenerationError,
  type MergeableEventGroup,
} from './policy.ts'
import type { ProactiveGenerationInput, ProactiveGenerationOutput } from './generator.ts'
import { sameProactiveTarget } from './delivery.ts'
import {
  getEarliestWakeAt,
  getLastConversationAt,
  getSessionLastEndedAt,
  insertProactiveLedger,
  listActionableEvents,
  listEventsByStatus,
  listPendingHistoryWritebacks,
  listRecentSentSummaries,
  recoverInterruptedProactiveState,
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
  draft: ProactiveGenerationOutput
}

export interface ProactiveSchedulerDeps {
  db: AppDb
  now?: () => number
  timeZone?: string
  isModelConfigured: () => boolean
  scanCalendar: (now: Date) => Promise<void>
  resolveTarget: () => ProactiveTarget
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

function readCachedDraftFromRow(row: ProactiveEventRow): CachedDraft | null {
  const obj = parsePayloadObject(row.payloadJson)
  const raw = obj._cachedDraft
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const entry = raw as { targetKey?: unknown; draft?: unknown }
  if (typeof entry.targetKey !== 'string') return null
  if (typeof entry.draft !== 'object' || entry.draft === null || Array.isArray(entry.draft)) return null
  const d = entry.draft as Record<string, unknown>
  if (d.action === 'skip' && typeof d.title === 'string' && typeof d.reason === 'string') {
    return { targetKey: entry.targetKey, draft: { action: 'skip', title: d.title, reason: d.reason } }
  }
  if (
    d.action === 'send' &&
    typeof d.title === 'string' &&
    typeof d.message === 'string' &&
    d.message.trim().length > 0 &&
    typeof d.reason === 'string'
  ) {
    return {
      targetKey: entry.targetKey,
      draft: { action: 'send', title: d.title, message: d.message, reason: d.reason },
    }
  }
  return null
}

function payloadWithDraft(payloadJson: string, cached: CachedDraft): string {
  const obj = parsePayloadObject(payloadJson)
  obj._cachedDraft = cached
  return JSON.stringify(obj)
}

function payloadWithoutDraft(payloadJson: string): string {
  const obj = parsePayloadObject(payloadJson)
  if (!('_cachedDraft' in obj)) return payloadJson
  delete obj._cachedDraft
  return JSON.stringify(obj)
}

function stripDraftForPrompt(payloadJson: string): string {
  return payloadWithoutDraft(payloadJson)
}

export function createProactiveScheduler(deps: ProactiveSchedulerDeps): ProactiveScheduler {
  const now = deps.now ?? Date.now
  const createDeliveryId = deps.createDeliveryId ?? randomUUID
  const draftCache = new Map<string, CachedDraft>()

  let started = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let activeAbort: AbortController | null = null
  let activeTickPromise: Promise<void> | null = null
  let tickQueued = false
  let lastCalendarScanMs: number | null = null
  let lastCalendarDateStr: string | null = null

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
    const earliestIso = getEarliestWakeAt(deps.db)
    if (earliestIso) {
      const wakeMs = Date.parse(earliestIso)
      if (Number.isFinite(wakeMs)) {
        delayMs = Math.max(1000, Math.min(MAX_SCHEDULER_DELAY_MS, wakeMs - currentMs))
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

  function readDraft(primary: ProactiveEventRow): CachedDraft | null {
    const inMemory = draftCache.get(primary.id)
    if (inMemory) return inMemory
    const fromDb = readCachedDraftFromRow(primary)
    if (fromDb) draftCache.set(primary.id, fromDb)
    return fromDb
  }

  function saveDraft(primary: ProactiveEventRow, cached: CachedDraft): void {
    draftCache.set(primary.id, cached)
    updateProactiveEvent(deps.db, primary.id, {
      payloadJson: payloadWithDraft(primary.payloadJson, cached),
      updatedAt: new Date(now()).toISOString(),
    })
  }

  function clearDraft(primary: ProactiveEventRow): string {
    draftCache.delete(primary.id)
    return payloadWithoutDraft(primary.payloadJson)
  }

  async function flushPendingWritebacks(): Promise<void> {
    const pending = listPendingHistoryWritebacks(deps.db)
    for (const row of pending) {
      if (stopped) return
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
    }
  }

  async function scanCalendarIfNeeded(currentMs: number): Promise<void> {
    const tz = deps.timeZone ?? getDefaultTimeZone()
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
    const cleanedPayload = clearDraft(event)
    updateProactiveEvent(deps.db, event.id, {
      status: 'expired',
      nextRetryAt: null,
      payloadJson: cleanedPayload,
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

  function deferGroup(group: MergeableEventGroup, nextCheckAt: string, nowIso: string): void {
    for (const event of group.events) {
      updateProactiveEvent(deps.db, event.id, {
        status: event.status === 'retry_wait' ? 'retry_wait' : 'pending',
        nextCheckAt,
        updatedAt: nowIso,
      })
    }
  }

  function finalizeSent(params: {
    group: MergeableEventGroup
    result: Extract<ProactiveDeliveryResult, { status: 'sent' }>
    draft: Extract<ProactiveGenerationOutput, { action: 'send' }>
    nowIso: string
  }): Promise<void> {
    const { group, result, draft, nowIso } = params
    const primary = group.primary
    const cleanedPayload = clearDraft(primary)
    updateProactiveEvent(deps.db, primary.id, {
      status: 'sent',
      nextRetryAt: null,
      payloadJson: cleanedPayload,
      updatedAt: nowIso,
    })
    const siblingIds = group.siblings.map((s) => s.id)
    for (const sibling of group.siblings) {
      updateProactiveEvent(deps.db, sibling.id, {
        status: 'merged',
        mergedIntoId: primary.id,
        nextRetryAt: null,
        payloadJson: clearDraft(sibling),
        updatedAt: nowIso,
      })
    }

    const imSent = result.channel !== 'desktop'
    const ledgerRow = insertProactiveLedger(deps.db, {
      eventId: primary.id,
      mergedEventIds: siblingIds,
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

    for (const event of group.events) {
      if (event.recurrence === 'yearly') {
        deps.rolloverYearly(event, nowIso, deps.timeZone)
      }
    }

    if (imSent && result.sessionId) {
      return deps
        .appendProactiveMessage({
          sessionId: result.sessionId,
          deliveryId: result.deliveryId,
          eventId: primary.id,
          text: draft.message,
          createdAt: nowIso,
        })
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

  async function processGroup(group: MergeableEventGroup, signal: AbortSignal): Promise<void> {
    const primary = group.primary
    const initialNowMs = now()
    const initialNowIso = new Date(initialNowMs).toISOString()
    const initialTarget = deps.resolveTarget()

    const initialGate = evaluateDeliveryGate({
      nowMs: initialNowMs,
      timeZone: deps.timeZone,
      expiresAt: primary.expiresAt,
      sessionState: buildSessionState(initialTarget.sessionId),
      lastConversationAtMs: getLastConversationAt(deps.db, initialTarget.channel),
    })

    if (!initialGate.allow) {
      if (initialGate.reason === 'expired') {
        for (const event of group.events) expireEvent(event, initialNowIso)
      } else {
        deferGroup(group, initialGate.nextCheckAt, initialNowIso)
      }
      return
    }

    const initialKey = targetKey(initialTarget)
    const cached = readDraft(primary)
    let draft: ProactiveGenerationOutput

    if (cached && cached.targetKey === initialKey) {
      draft = cached.draft
    } else {
      const basePayload = cached ? clearDraft(primary) : primary.payloadJson
      updateProactiveEvent(deps.db, primary.id, {
        status: 'generating',
        payloadJson: basePayload,
        updatedAt: initialNowIso,
      })

      const sinceIso = new Date(initialNowMs - RECENT_SENT_LOOKBACK_MS).toISOString()
      const recentSentSummaries = listRecentSentSummaries(deps.db, sinceIso, 10)
        .map((r) => (r.messageText ?? '').trim().slice(0, 120))
        .filter(Boolean)

      const genInput: ProactiveGenerationInput = {
        items: group.items.map(({ event, tense }) => ({
          title: event.title,
          changeSummary: event.changeSummary,
          tense,
          allowModelSkip: event.allowModelSkip,
          payloadJson: stripDraftForPrompt(event.payloadJson),
        })),
        allowModelSkip: group.allowModelSkip,
        memorySnapshotText: deps.getMemorySnapshotText(),
        recentDialogue: deps.getRecentDialogue(initialTarget.sessionId),
        responsePreferences: deps.getResponsePreferences(),
        recentSentSummaries,
        maxChunkChars: deps.getMaxChunkChars(initialTarget.channel),
        nowIso: initialNowIso,
        timeZone: deps.timeZone ?? getDefaultTimeZone(),
      }

      try {
        draft = await deps.generate({ input: genInput, signal })
      } catch (err) {
        const failNowMs = now()
        const failNowIso = new Date(failNowMs).toISOString()
        if (signal.aborted || stopped) {
          updateProactiveEvent(deps.db, primary.id, {
            status: 'pending',
            nextCheckAt: failNowIso,
            updatedAt: failNowIso,
          })
          return
        }
        if (isRetryableGenerationError(err)) {
          const decision = computeRetryDecision({
            retryCount: primary.retryCount,
            nowMs: failNowMs,
            expiresAt: primary.expiresAt,
          })
          if (decision.retry) {
            updateProactiveEvent(deps.db, primary.id, {
              status: 'retry_wait',
              retryCount: decision.nextRetryCount,
              nextRetryAt: decision.nextCheckAt,
              nextCheckAt: decision.nextCheckAt,
              updatedAt: failNowIso,
            })
            return
          }
          if (decision.terminalStatus === 'expired') {
            for (const event of group.events) expireEvent(event, failNowIso)
            return
          }
          updateProactiveEvent(deps.db, primary.id, {
            status: 'failed',
            retryCount: primary.retryCount + 1,
            nextRetryAt: null,
            updatedAt: failNowIso,
          })
          insertProactiveLedger(deps.db, {
            eventId: primary.id,
            mergedEventIds: group.siblings.map((s) => s.id),
            action: 'failed',
            channel: initialTarget.channel,
            targetChatId: initialTarget.chatId,
            sessionId: initialTarget.sessionId,
            reason: errorMessageOf(err),
            historyStatus: 'none',
            createdAt: failNowIso,
          })
          return
        }

        updateProactiveEvent(deps.db, primary.id, {
          status: 'failed',
          nextRetryAt: null,
          updatedAt: failNowIso,
        })
        insertProactiveLedger(deps.db, {
          eventId: primary.id,
          mergedEventIds: group.siblings.map((s) => s.id),
          action: 'failed',
          channel: initialTarget.channel,
          targetChatId: initialTarget.chatId,
          sessionId: initialTarget.sessionId,
          reason: errorMessageOf(err),
          historyStatus: 'none',
          createdAt: failNowIso,
        })
        return
      }
    }

    if (signal.aborted || stopped) {
      const revertIso = new Date(now()).toISOString()
      updateProactiveEvent(deps.db, primary.id, {
        status: 'pending',
        nextCheckAt: revertIso,
        updatedAt: revertIso,
      })
      return
    }

    if (draft.action === 'skip') {
      const skipNowIso = new Date(now()).toISOString()
      if (!group.allowModelSkip) {
        updateProactiveEvent(deps.db, primary.id, {
          status: 'failed',
          nextRetryAt: null,
          payloadJson: clearDraft(primary),
          updatedAt: skipNowIso,
        })
        return
      }
      for (const event of group.events) {
        updateProactiveEvent(deps.db, event.id, {
          status: 'skipped',
          nextRetryAt: null,
          payloadJson: clearDraft(event),
          updatedAt: skipNowIso,
        })
      }
      insertProactiveLedger(deps.db, {
        eventId: primary.id,
        mergedEventIds: group.siblings.map((s) => s.id),
        action: 'skipped',
        channel: initialTarget.channel,
        targetChatId: initialTarget.chatId,
        sessionId: initialTarget.sessionId,
        reason: draft.reason,
        historyStatus: 'none',
        createdAt: skipNowIso,
      })
      return
    }

    // Recheck target authorization and delivery gate right before sending.
    const recheckNowMs = now()
    const recheckNowIso = new Date(recheckNowMs).toISOString()
    const recheckedTarget = deps.resolveTarget()
    if (!sameProactiveTarget(initialTarget, recheckedTarget)) {
      updateProactiveEvent(deps.db, primary.id, {
        status: 'pending',
        nextCheckAt: recheckNowIso,
        payloadJson: clearDraft(primary),
        updatedAt: recheckNowIso,
      })
      return
    }

    const recheckGate = evaluateDeliveryGate({
      nowMs: recheckNowMs,
      timeZone: deps.timeZone,
      expiresAt: primary.expiresAt,
      sessionState: buildSessionState(recheckedTarget.sessionId),
      lastConversationAtMs: getLastConversationAt(deps.db, recheckedTarget.channel),
    })

    if (!recheckGate.allow) {
      if (recheckGate.reason === 'expired') {
        for (const event of group.events) expireEvent(event, recheckNowIso)
      } else {
        saveDraft(primary, { targetKey: targetKey(recheckedTarget), draft })
        updateProactiveEvent(deps.db, primary.id, {
          status: 'pending',
          nextCheckAt: recheckGate.nextCheckAt,
          updatedAt: recheckNowIso,
        })
        for (const sibling of group.siblings) {
          updateProactiveEvent(deps.db, sibling.id, {
            nextCheckAt: recheckGate.nextCheckAt,
            updatedAt: recheckNowIso,
          })
        }
      }
      return
    }

    const deliveryId = createDeliveryId()
    updateProactiveEvent(deps.db, primary.id, {
      status: 'delivering',
      payloadJson: clearDraft(primary),
      updatedAt: recheckNowIso,
    })

    let finalResult = await deps.deliver({
      target: recheckedTarget,
      deliveryId,
      eventId: primary.id,
      title: draft.title,
      text: draft.message,
      createdAt: recheckNowIso,
    })

    // Explicit IM failure falls back to desktop reusing the exact same text (zero extra LLM calls).
    if (finalResult.status === 'failed' && recheckedTarget.channel !== 'desktop') {
      const fallbackNowMs = now()
      const fallbackNowIso = new Date(fallbackNowMs).toISOString()
      const desktopTarget: ProactiveTarget = {
        channel: 'desktop',
        chatId: 'desktop',
        sessionId: deps.peekDesktopFallbackSessionId(),
      }
      const desktopGate = evaluateDeliveryGate({
        nowMs: fallbackNowMs,
        timeZone: deps.timeZone,
        expiresAt: primary.expiresAt,
        sessionState: buildSessionState(desktopTarget.sessionId),
        lastConversationAtMs: getLastConversationAt(deps.db, 'desktop'),
      })
      if (!desktopGate.allow) {
        if (desktopGate.reason === 'expired') {
          for (const event of group.events) expireEvent(event, fallbackNowIso)
        } else {
          saveDraft(primary, { targetKey: targetKey(desktopTarget), draft })
          updateProactiveEvent(deps.db, primary.id, {
            status: 'pending',
            nextCheckAt: desktopGate.nextCheckAt,
            updatedAt: fallbackNowIso,
          })
          for (const sibling of group.siblings) {
            updateProactiveEvent(deps.db, sibling.id, {
              nextCheckAt: desktopGate.nextCheckAt,
              updatedAt: fallbackNowIso,
            })
          }
        }
        return
      }
      finalResult = await deps.deliver({
        target: desktopTarget,
        deliveryId,
        eventId: primary.id,
        title: draft.title,
        text: draft.message,
        createdAt: fallbackNowIso,
      })
    }

    const doneIso = new Date(now()).toISOString()
    if (finalResult.status === 'sent') {
      await finalizeSent({ group, result: finalResult, draft, nowIso: doneIso })
      return
    }

    if (finalResult.status === 'uncertain') {
      for (const event of group.events) {
        updateProactiveEvent(deps.db, event.id, {
          status: 'uncertain',
          nextRetryAt: null,
          payloadJson: clearDraft(event),
          updatedAt: doneIso,
        })
      }
      insertProactiveLedger(deps.db, {
        eventId: primary.id,
        mergedEventIds: group.siblings.map((s) => s.id),
        action: 'uncertain',
        channel: finalResult.channel,
        targetChatId: finalResult.targetChatId,
        sessionId: finalResult.sessionId,
        messageText: draft.message,
        deliveryId: finalResult.deliveryId,
        historyStatus: 'none',
        reason: finalResult.error,
        createdAt: doneIso,
      })
      return
    }

    updateProactiveEvent(deps.db, primary.id, {
      status: 'failed',
      nextRetryAt: null,
      payloadJson: clearDraft(primary),
      updatedAt: doneIso,
    })
    insertProactiveLedger(deps.db, {
      eventId: primary.id,
      mergedEventIds: group.siblings.map((s) => s.id),
      action: 'failed',
      channel: finalResult.channel,
      targetChatId: recheckedTarget.chatId,
      sessionId: recheckedTarget.sessionId,
      messageText: draft.message,
      deliveryId,
      historyStatus: 'none',
      reason: finalResult.error,
      createdAt: doneIso,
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
      recoverInterruptedProactiveState(deps.db, new Date(now()).toISOString())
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
