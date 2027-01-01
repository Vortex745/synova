// Pure generic scheduling policy. Zero Electron, DB, IM, or domain-specific calendar imports.

import type { ProactiveEventRow, SessionActivityState } from './types.ts'

export const SESSION_IDLE_MS = 30 * 60 * 1000
export const CHANNEL_AVOIDANCE_MS = 60 * 60 * 1000
export const RECHECK_INTERVAL_MS = 15 * 60 * 1000
export const RETRY_INTERVAL_MS = 15 * 60 * 1000
export const MAX_GENERATION_ATTEMPTS = 3

const ACTIVE_START_MINUTES = 8 * 60 + 30
const ACTIVE_END_MINUTES = 22 * 60 + 30

export type DeliveryBlockReason =
  | 'expired'
  | 'quiet-hours'
  | 'session-paused'
  | 'session-busy'
  | 'session-idle'
  | 'channel-avoidance'

export type DeliveryGateResult = { allow: true } | { allow: false; reason: DeliveryBlockReason; nextCheckAt: string }

export interface MergeableEventGroup {
  mergeWindowKey: string
  primary: ProactiveEventRow
  siblings: ProactiveEventRow[]
  events: ProactiveEventRow[]
  allowModelSkip: boolean
  items: Array<{ event: ProactiveEventRow; tense: 'preview' | 'current' }>
}

export type RetryDecision =
  | { retry: true; nextRetryCount: number; nextCheckAt: string }
  | { retry: false; terminalStatus: 'failed' | 'expired' }

interface WallParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function getDefaultTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function getWallParts(ms: number, timeZone: string): WallParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(new Date(ms))
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((p) => p.type === type)?.value ?? '0'
    return Number.parseInt(raw, 10)
  }
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  }
}

function localWallToUtcIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): string {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0)
  const offsetAt = (ms: number): number => {
    const p = getWallParts(ms, timeZone)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms
  }
  const firstGuess = targetAsUtc - offsetAt(targetAsUtc)
  const refined = targetAsUtc - offsetAt(firstGuess)
  return new Date(refined).toISOString()
}

export function isWithinActiveHours(nowMs: number, timeZone?: string): { allowed: boolean; nextAllowedAt: string } {
  const tz = timeZone || getDefaultTimeZone()
  const p = getWallParts(nowMs, tz)
  const minuteOfDay = p.hour * 60 + p.minute
  if (minuteOfDay >= ACTIVE_START_MINUTES && minuteOfDay < ACTIVE_END_MINUTES) {
    return { allowed: true, nextAllowedAt: new Date(nowMs).toISOString() }
  }
  if (minuteOfDay < ACTIVE_START_MINUTES) {
    return {
      allowed: false,
      nextAllowedAt: localWallToUtcIso(p.year, p.month, p.day, 8, 30, tz),
    }
  }
  const nextDate = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
  return {
    allowed: false,
    nextAllowedAt: localWallToUtcIso(
      nextDate.getUTCFullYear(),
      nextDate.getUTCMonth() + 1,
      nextDate.getUTCDate(),
      8,
      30,
      tz
    ),
  }
}

export function evaluateDeliveryGate(params: {
  nowMs: number
  timeZone?: string
  expiresAt: string
  sessionState: SessionActivityState
  lastConversationAtMs: number | null
}): DeliveryGateResult {
  const { nowMs, timeZone, expiresAt, sessionState, lastConversationAtMs } = params
  const expiresMs = Date.parse(expiresAt)
  if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
    return { allow: false, reason: 'expired', nextCheckAt: new Date(nowMs).toISOString() }
  }

  const activeHours = isWithinActiveHours(nowMs, timeZone)
  if (!activeHours.allowed) {
    return { allow: false, reason: 'quiet-hours', nextCheckAt: activeHours.nextAllowedAt }
  }

  // Pause checkpoint strictly overrides idle timing.
  if (sessionState.paused) {
    return {
      allow: false,
      reason: 'session-paused',
      nextCheckAt: new Date(nowMs + RECHECK_INTERVAL_MS).toISOString(),
    }
  }

  if (sessionState.busy || sessionState.hasActiveTasks) {
    return {
      allow: false,
      reason: 'session-busy',
      nextCheckAt: new Date(nowMs + RECHECK_INTERVAL_MS).toISOString(),
    }
  }

  const sessionReadyAt =
    sessionState.lastEndedAtMs !== null && nowMs - sessionState.lastEndedAtMs < SESSION_IDLE_MS
      ? sessionState.lastEndedAtMs + SESSION_IDLE_MS
      : null
  const channelReadyAt =
    lastConversationAtMs !== null && nowMs - lastConversationAtMs < CHANNEL_AVOIDANCE_MS
      ? lastConversationAtMs + CHANNEL_AVOIDANCE_MS
      : null

  if (sessionReadyAt !== null || channelReadyAt !== null) {
    const readyAt = Math.max(sessionReadyAt ?? 0, channelReadyAt ?? 0)
    const reason: DeliveryBlockReason =
      sessionReadyAt !== null && (channelReadyAt === null || sessionReadyAt >= channelReadyAt)
        ? 'session-idle'
        : 'channel-avoidance'
    return {
      allow: false,
      reason,
      nextCheckAt: new Date(Math.min(readyAt, nowMs + RECHECK_INTERVAL_MS)).toISOString(),
    }
  }

  return { allow: true }
}

export function computeEventTense(
  event: Pick<ProactiveEventRow, 'tenseSwitchAt'>,
  nowMs: number
): 'preview' | 'current' {
  if (!event.tenseSwitchAt) return 'current'
  const switchMs = Date.parse(event.tenseSwitchAt)
  if (!Number.isFinite(switchMs)) return 'current'
  return nowMs < switchMs ? 'preview' : 'current'
}

function comparePriorityOrder(a: ProactiveEventRow, b: ProactiveEventRow): number {
  if (b.priority !== a.priority) return b.priority - a.priority
  const ta = Date.parse(a.triggerAt)
  const tb = Date.parse(b.triggerAt)
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb
  if (a.triggerAt !== b.triggerAt) return a.triggerAt < b.triggerAt ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function groupMergeableEvents(events: readonly ProactiveEventRow[], nowMs: number): MergeableEventGroup[] {
  const byBucket = new Map<string, ProactiveEventRow[]>()
  for (const event of events) {
    if (event.status !== 'pending' && event.status !== 'retry_wait') continue
    const triggerMs = Date.parse(event.triggerAt)
    const expiresMs = Date.parse(event.expiresAt)
    if (Number.isFinite(triggerMs) && triggerMs > nowMs) continue
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) continue
    // Frozen groups keep fixed membership; new arrivals never fold into an already-started group.
    const bucketKey = event.groupId ? `group:${event.groupId}` : `window:${event.mergeWindowKey}`
    const bucket = byBucket.get(bucketKey)
    if (bucket) bucket.push(event)
    else byBucket.set(bucketKey, [event])
  }

  const groups: MergeableEventGroup[] = []
  for (const [, bucket] of byBucket) {
    const sorted = [...bucket].sort(comparePriorityOrder)
    const primary = sorted[0]!
    const siblings = sorted.slice(1)
    groups.push({
      mergeWindowKey: primary.mergeWindowKey,
      primary,
      siblings,
      events: sorted,
      allowModelSkip: sorted.every((event) => event.allowModelSkip === true),
      items: sorted.map((event) => ({ event, tense: computeEventTense(event, nowMs) })),
    })
  }

  groups.sort((a, b) => comparePriorityOrder(a.primary, b.primary))
  return groups
}

export function computeRetryDecision(params: { retryCount: number; nowMs: number; expiresAt: string }): RetryDecision {
  const nextAttemptCount = params.retryCount + 1
  if (nextAttemptCount >= MAX_GENERATION_ATTEMPTS) {
    return { retry: false, terminalStatus: 'failed' }
  }
  const expiresMs = Date.parse(params.expiresAt)
  if (Number.isFinite(expiresMs) && params.nowMs + RETRY_INTERVAL_MS >= expiresMs) {
    return { retry: false, terminalStatus: 'expired' }
  }
  return {
    retry: true,
    nextRetryCount: nextAttemptCount,
    nextCheckAt: new Date(params.nowMs + RETRY_INTERVAL_MS).toISOString(),
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])
const HTTP_STATUS_RE = /\b(?:SiliconFlow|HTTP)\s+(\d{3})\b/i
const RETRYABLE_NET_RE =
  /(?:timeout|timed out|econnreset|etimedout|econnrefused|eai_again|enotfound|socket hang up|fetch failed|network)/i
const NON_RETRYABLE_CONFIG_RE = /(?:api\s*key|unauthorized|forbidden|not configured|invalid config|model not found)/i

export function isRetryableGenerationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as {
    retryable?: unknown
    status?: unknown
    httpStatus?: unknown
    statusCode?: unknown
    name?: unknown
    message?: unknown
    code?: unknown
  }
  if (record.retryable === false) return false
  if (record.retryable === true) return true
  if (record.name === 'AbortError') return false

  const numericStatus =
    typeof record.status === 'number'
      ? record.status
      : typeof record.httpStatus === 'number'
        ? record.httpStatus
        : typeof record.statusCode === 'number'
          ? record.statusCode
          : undefined
  if (numericStatus !== undefined) {
    return RETRYABLE_HTTP_STATUSES.has(numericStatus)
  }

  const message = typeof record.message === 'string' ? record.message : ''
  const code = typeof record.code === 'string' ? record.code : ''
  const statusMatch = HTTP_STATUS_RE.exec(message)
  if (statusMatch) {
    const status = Number.parseInt(statusMatch[1]!, 10)
    return RETRYABLE_HTTP_STATUSES.has(status)
  }

  if (NON_RETRYABLE_CONFIG_RE.test(message)) return false
  if (RETRYABLE_NET_RE.test(message) || RETRYABLE_NET_RE.test(code)) return true
  return false
}
