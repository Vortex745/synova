// Pure domain types for proactive awareness and push. Zero Electron, DB, IM, or holiday imports.

export const PROACTIVE_MESSAGE_PROVIDER = 'synova-proactive' as const

export type ProactiveChannel = 'wechat' | 'qq' | 'desktop'

export type ProactiveEventStatus =
  | 'candidate'
  | 'pending'
  | 'generating'
  | 'retry_wait'
  | 'delivering'
  | 'sent'
  | 'merged'
  | 'skipped'
  | 'cancelled'
  | 'expired'
  | 'failed'
  | 'uncertain'

export const PROACTIVE_TERMINAL_STATUSES: ReadonlySet<ProactiveEventStatus> = new Set([
  'sent',
  'merged',
  'skipped',
  'cancelled',
  'expired',
  'failed',
  'uncertain',
])

export type ProactiveHistoryStatus = 'none' | 'pending' | 'written' | 'failed'

export type ProactiveLedgerAction = 'sent' | 'skipped' | 'failed' | 'uncertain'

export type ProactiveRecurrence = 'none' | 'yearly'

export type ProactiveDecisionAction = 'add' | 'update' | 'cancel'

export interface ProactiveDecisionRow {
  eventKey: string
  lastAction: ProactiveDecisionAction
  targetDate: string | null
  sourceSessionId: string | null
  sourceMessageId: string | null
  sourceSentAt: string | null
  sourceTimezone: string | null
  reason: string | null
  revision: number
  updatedAt: string
}

export interface ProactiveEventRow {
  id: string
  dedupKey: string
  eventKey: string
  sourceMessageId: string | null
  sourceSentAt: string | null
  sourceTimezone: string | null
  source: string
  category: string
  priority: number
  mergeWindowKey: string
  tenseSwitchAt: string | null
  allowModelSkip: boolean
  title: string
  changeSummary: string
  payloadJson: string
  triggerAt: string
  expiresAt: string
  recurrence: ProactiveRecurrence
  targetDate: string | null
  status: ProactiveEventStatus
  retryCount: number
  nextRetryAt: string | null
  nextCheckAt: string
  mergedIntoId: string | null
  groupId: string | null
  deliveryId: string | null
  fallbackChannel: ProactiveChannel | null
  decisionRevision: number | null
  createdAt: string
  updatedAt: string
}

export interface UpsertProactiveEventInput {
  id?: string
  dedupKey: string
  eventKey: string
  sourceMessageId?: string | null
  sourceSentAt?: string | null
  sourceTimezone?: string | null
  source: string
  category: string
  priority: number
  mergeWindowKey: string
  tenseSwitchAt?: string | null
  allowModelSkip?: boolean
  title: string
  changeSummary: string
  payloadJson?: string
  triggerAt: string
  expiresAt: string
  recurrence?: ProactiveRecurrence
  targetDate?: string | null
  status?: ProactiveEventStatus
  retryCount?: number
  nextRetryAt?: string | null
  nextCheckAt?: string
  mergedIntoId?: string | null
  groupId?: string | null
  deliveryId?: string | null
  fallbackChannel?: ProactiveChannel | null
  decisionRevision?: number | null
  nowIso?: string
}

export interface ProactiveEventPatch {
  status?: ProactiveEventStatus
  retryCount?: number
  nextRetryAt?: string | null
  nextCheckAt?: string
  mergedIntoId?: string | null
  groupId?: string | null
  deliveryId?: string | null
  fallbackChannel?: ProactiveChannel | null
  decisionRevision?: number | null
  tenseSwitchAt?: string | null
  allowModelSkip?: boolean
  title?: string
  changeSummary?: string
  payloadJson?: string
  triggerAt?: string
  expiresAt?: string
  targetDate?: string | null
  mergeWindowKey?: string
  priority?: number
  updatedAt?: string
}

export interface ProactiveLedgerRow {
  id: string
  eventId: string
  mergedEventIdsJson: string
  action: ProactiveLedgerAction
  channel: ProactiveChannel
  targetChatId: string | null
  sessionId: string | null
  messageText: string | null
  deliveryId: string | null
  historyStatus: ProactiveHistoryStatus
  reason: string | null
  createdAt: string
}

export interface InsertProactiveLedgerInput {
  id?: string
  eventId: string
  mergedEventIds?: string[]
  action: ProactiveLedgerAction
  channel: ProactiveChannel
  targetChatId?: string | null
  sessionId?: string | null
  messageText?: string | null
  deliveryId?: string | null
  historyStatus?: ProactiveHistoryStatus
  reason?: string | null
  createdAt?: string
}

export interface ProactiveCalendarCacheRow {
  year: number
  payloadJson: string
  sourceUrl: string
  fetchedAt: string
  expiresAt: string
}

export interface HolidayDayEntry {
  name: string
  date: string
  isOffDay: boolean
}

export interface HolidayCalendarData {
  year: number
  days: HolidayDayEntry[]
}

export interface ProactiveTarget {
  channel: ProactiveChannel
  chatId: string
  sessionId: string | null
  chatKind?: 'c2c' | 'group'
}

export interface SessionActivityState {
  exists: boolean
  busy: boolean
  paused: boolean
  hasActiveTasks: boolean
  lastEndedAtMs: number | null
}

export interface ConsolidatedUserRecord {
  sessionId: string
  messageId: string
  rawText: string
  text: string
  sentAt: string | null
  timezone: string | null
}

export interface EnvContextPayload {
  sentAt: string
  timezone: string
  holidaySummary?: string
}

export type ProactiveDeliveryResult =
  | {
      status: 'sent'
      deliveryId: string
      channel: ProactiveChannel
      targetChatId: string | null
      sessionId: string | null
    }
  | {
      status: 'failed'
      error: string
      channel: ProactiveChannel
      reason?: string
    }
  | {
      status: 'uncertain'
      deliveryId: string
      error: string
      channel: ProactiveChannel
      targetChatId: string | null
      sessionId: string | null
    }
