// Dream personal-date extractor: zero Electron / IM imports.
// Filters noise before calling the LLM, binds relative dates strictly to source_sent_at/source_timezone,
// and guards reschedules/cancellations against stale re-reads via store helpers.

import { errorMessageOf } from '../chat/pi-shared.ts'
import type { AppDb } from '../db/client.ts'
import type { MemoryChatClient } from '../memory/consolidator.ts'
import {
  addDaysToDateStr,
  formatMergeWindowKey,
  getDefaultTimeZone,
  localDateTimeToUtcIso,
  nextYearlyTargetDate,
  parseDateStr,
} from './calendar-sensor.ts'
import {
  cancelEventsByKey,
  listEventsByStatus,
  rescheduleEventByKey,
  runProactiveTransaction,
  updateProactiveEvent,
  upsertProactiveEvent,
} from './store.ts'
import type { ConsolidatedUserRecord, ProactiveEventRow, ProactiveRecurrence } from './types.ts'

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g
const INLINE_CODE_SPAN_RE = /`[^`\n]*`/g
const STACK_TRACE_LINE_RE = /^\s*at\s+(?:async\s+)?(?:\S+.*\(|\S+:\d+)/
const LOG_LINE_RE =
  /^\s*(?:\[?\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[^\s\]]*\]?\s+)?(?:\[?(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE)\]?[:\s])/i
const EXAMPLE_LINE_RE = /(?:测试示例|示例[:：]|例如[:：]|\bmock\b|\bfixture\b|console\.log\s*\()/i

const PERSONAL_DATE_CUE_RE =
  /(?:今天|明天|后天|大后天|下周|下个月|月底|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{1,2}-\d{1,2}|生日|周年|纪念日|面试|体检|答辩|考试|婚礼|约饭|聚餐|出差|航班|火车|改期|推迟|延后|提前|改到|取消|不去|算了|每年)/
const EXPLICIT_DATE_RE = /(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}[日号])/

const DREAM_EXTRACTOR_SYSTEM_PROMPT = `你是个人重要日期与日程变更提取器。根据一条用户原话及其真实发送时间，提取需要主动提醒的个人事件动作。

严格规则：
1. 仅输出合法 JSON，格式为：
   {"actions":[{"op":"add"|"update"|"cancel","eventKey":"stable-slug","title":"标题","summary":"简短说明","targetDate":"YYYY-MM-DD"|null,"recurrence":"none"|"yearly","reason":"原因"}]}
   无有效动作时输出 {"actions":[]}。
2. 默认使用公历（Gregorian）。区分 source_sent_at（用户说话时间）、target_date（事件发生日）、trigger_at（提醒时间）、completed_at（完成时间）。
3. 相对日期（今天/明天/后天/下周/下个月/月底等）必须严格按 <source_sent_at> 与 <source_timezone> 解析，禁止使用当前系统时间。
4. 若 <source_sent_at> 为空且文本仅含相对日期（无法唯一确定公历日期），跳过该动作（不要猜测日期）。
5. 改期（update）或无日期取消（cancel）时，优先复用 <existing_events> 中对应的稳定 eventKey。cancel 可省略 targetDate 或填 null。
6. 忽略假设、示例、测试文本、代码/日志引用以及助手发言；只提取用户本人的真实个人日期或明确变更。
7. 禁止输出解释文字、Markdown 围栏或多余字段。`

export interface DreamAction {
  op: 'add' | 'update' | 'cancel'
  eventKey: string
  title: string
  summary: string
  targetDate: string | null
  recurrence: ProactiveRecurrence
  reason: string
}

export interface ProcessDreamSummary {
  processed: number
  added: number
  updated: number
  cancelled: number
  skipped: number
  failed: number
  llmCalls: number
}

export interface IngestDreamResult extends ProcessDreamSummary {
  insertedCandidates: number
  error?: string
}

export function stripNonDialogueNoise(text: string): string {
  const withoutCode = text.replace(FENCED_CODE_BLOCK_RE, ' ').replace(INLINE_CODE_SPAN_RE, ' ')
  return withoutCode
    .split(/\r?\n/)
    .filter((line) => !STACK_TRACE_LINE_RE.test(line) && !LOG_LINE_RE.test(line) && !EXAMPLE_LINE_RE.test(line))
    .join('\n')
    .trim()
}

export function matchesPersonalDateCandidate(text: string): boolean {
  const cleaned = stripNonDialogueNoise(text)
  if (!cleaned) return false
  return PERSONAL_DATE_CUE_RE.test(cleaned)
}

export function persistDreamCandidates(
  db: AppDb,
  records: readonly ConsolidatedUserRecord[],
  nowIso: string
): { insertedCount: number; matchedCount: number } {
  let insertedCount = 0
  let matchedCount = 0
  for (const record of records) {
    if (!record.text.trim() || !matchesPersonalDateCandidate(record.text)) continue
    matchedCount += 1
    const dedupKey = `dream-candidate:${record.messageId}`
    const result = upsertProactiveEvent(db, {
      dedupKey,
      eventKey: dedupKey,
      sourceMessageId: record.messageId,
      sourceSentAt: record.sentAt,
      sourceTimezone: record.timezone,
      source: 'dream',
      category: 'personal-date-candidate',
      priority: 0,
      mergeWindowKey: 'candidate',
      allowModelSkip: true,
      title: record.text.trim().slice(0, 60),
      changeSummary: '待提取个人日期候选',
      payloadJson: JSON.stringify(record),
      triggerAt: nowIso,
      expiresAt: nowIso,
      recurrence: 'none',
      targetDate: null,
      status: 'candidate',
      nowIso,
    })
    if (result.inserted) insertedCount += 1
  }
  return { insertedCount, matchedCount }
}

function parseCandidateRecord(row: ProactiveEventRow): ConsolidatedUserRecord | null {
  try {
    const parsed: unknown = JSON.parse(row.payloadJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const rec = parsed as Partial<ConsolidatedUserRecord>
    if (typeof rec.messageId !== 'string' || !rec.messageId.trim()) return null
    if (typeof rec.text !== 'string') return null
    return {
      sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
      messageId: rec.messageId,
      rawText: typeof rec.rawText === 'string' ? rec.rawText : rec.text,
      text: rec.text,
      sentAt: typeof rec.sentAt === 'string' && rec.sentAt.trim() ? rec.sentAt.trim() : null,
      timezone: typeof rec.timezone === 'string' && rec.timezone.trim() ? rec.timezone.trim() : null,
    }
  } catch {
    return null
  }
}

function parseDreamResponse(raw: string): DreamAction[] | null {
  let cleaned = raw.trim()
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned)
  if (fenceMatch) cleaned = fenceMatch[1].trim()

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const rawActions = (parsed as { actions?: unknown }).actions
  if (!Array.isArray(rawActions)) return null

  const actions: DreamAction[] = []
  for (const item of rawActions) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
    const a = item as Record<string, unknown>
    if (a.op !== 'add' && a.op !== 'update' && a.op !== 'cancel') return null
    if (typeof a.eventKey !== 'string' || !a.eventKey.trim()) return null
    const eventKey = a.eventKey.trim()
    const title = typeof a.title === 'string' ? a.title.trim() : ''
    const summary = typeof a.summary === 'string' ? a.summary.trim() : ''
    const reason = typeof a.reason === 'string' ? a.reason.trim() : ''
    const recurrence: ProactiveRecurrence =
      a.recurrence === undefined || a.recurrence === 'none'
        ? 'none'
        : a.recurrence === 'yearly'
          ? 'yearly'
          : (() => {
              throw new Error('invalid recurrence')
            })()
    let targetDate: string | null = null
    if (a.targetDate !== undefined && a.targetDate !== null) {
      if (typeof a.targetDate !== 'string' || !parseDateStr(a.targetDate.trim())) return null
      targetDate = a.targetDate.trim()
    }
    if (a.op !== 'cancel' && (!title || !targetDate)) return null
    actions.push({ op: a.op, eventKey, title, summary, targetDate, recurrence, reason })
  }
  return actions
}

function safeParseDreamResponse(raw: string): DreamAction[] | null {
  try {
    return parseDreamResponse(raw)
  } catch {
    return null
  }
}

function compareCandidates(a: ProactiveEventRow, b: ProactiveEventRow): number {
  const ta = a.sourceSentAt ? Date.parse(a.sourceSentAt) : Number.POSITIVE_INFINITY
  const tb = b.sourceSentAt ? Date.parse(b.sourceSentAt) : Number.POSITIVE_INFINITY
  if (ta !== tb) return ta - tb
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function buildDreamPrompt(
  record: ConsolidatedUserRecord,
  cleanedText: string,
  existingPersonalEvents: readonly ProactiveEventRow[],
  fallbackTimeZone: string
): Array<{ role: 'system' | 'user'; content: string }> {
  const existing = existingPersonalEvents.map((e) => ({
    eventKey: e.eventKey,
    title: e.title,
    targetDate: e.targetDate,
    recurrence: e.recurrence,
  }))
  const userContent = [
    `<source_sent_at>${record.sentAt ?? ''}</source_sent_at>`,
    `<source_timezone>${record.timezone ?? fallbackTimeZone}</source_timezone>`,
    `<existing_events>${JSON.stringify(existing)}</existing_events>`,
    `<user_message>\n${cleanedText}\n</user_message>`,
  ].join('\n')
  return [
    { role: 'system', content: DREAM_EXTRACTOR_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ]
}

function resolveScheduleTimes(
  targetDate: string,
  recurrence: ProactiveRecurrence,
  timeZone: string,
  nowMs: number
): { targetDate: string; triggerAt: string; expiresAt: string; tenseSwitchAt: string } | null {
  let candidateDate = targetDate
  while (true) {
    const triggerAt = localDateTimeToUtcIso(addDaysToDateStr(candidateDate, -1), 20, 0, timeZone)
    const expiresAt = localDateTimeToUtcIso(candidateDate, 18, 0, timeZone)
    const tenseSwitchAt = localDateTimeToUtcIso(candidateDate, 0, 0, timeZone)
    if (Date.parse(expiresAt) > nowMs) {
      return { targetDate: candidateDate, triggerAt, expiresAt, tenseSwitchAt }
    }
    if (recurrence !== 'yearly') return null
    candidateDate = nextYearlyTargetDate(candidateDate)
  }
}

export async function processDreamCandidates(params: {
  db: AppDb
  client: MemoryChatClient
  model: string
  now?: Date
  defaultTimeZone?: string
  signal?: AbortSignal
}): Promise<ProcessDreamSummary> {
  const now = params.now ?? new Date()
  const nowIso = now.toISOString()
  const nowMs = now.getTime()
  const defaultTimeZone = params.defaultTimeZone ?? getDefaultTimeZone()

  const candidates = listEventsByStatus(params.db, ['candidate'])
    .filter((row) => row.source === 'dream')
    .sort(compareCandidates)

  const summary: ProcessDreamSummary = {
    processed: 0,
    added: 0,
    updated: 0,
    cancelled: 0,
    skipped: 0,
    failed: 0,
    llmCalls: 0,
  }
  if (candidates.length === 0) return summary

  for (const candidate of candidates) {
    if (params.signal?.aborted) break
    const record = parseCandidateRecord(candidate)
    if (!record) {
      updateProactiveEvent(params.db, candidate.id, {
        status: 'skipped',
        changeSummary: 'invalid_payload',
        updatedAt: nowIso,
      })
      summary.processed += 1
      summary.skipped += 1
      continue
    }

    const cleanedText = stripNonDialogueNoise(record.text)
    if (!cleanedText || !matchesPersonalDateCandidate(record.text)) {
      updateProactiveEvent(params.db, candidate.id, {
        status: 'skipped',
        changeSummary: 'noise_filtered',
        updatedAt: nowIso,
      })
      summary.processed += 1
      summary.skipped += 1
      continue
    }

    const existingPersonal = listEventsByStatus(params.db, [
      'pending',
      'retry_wait',
      'generating',
      'delivering',
    ]).filter((e) => e.source === 'dream' && e.category === 'personal-date')

    let rawReply: string
    try {
      summary.llmCalls += 1
      rawReply = await params.client.chatComplete({
        model: params.model,
        messages: buildDreamPrompt(record, cleanedText, existingPersonal, defaultTimeZone),
        temperature: 0,
        ...(params.signal ? { signal: params.signal } : {}),
      })
    } catch {
      summary.failed += 1
      continue
    }

    const actions = safeParseDreamResponse(rawReply)
    if (!actions) {
      summary.failed += 1
      continue
    }

    const tz = record.timezone ?? defaultTimeZone
    const hasTrustedSentAt = record.sentAt !== null && Number.isFinite(Date.parse(record.sentAt))
    const normalizedSentAt = hasTrustedSentAt ? record.sentAt : null

    const counts = runProactiveTransaction(params.db, () => {
      let localAdded = 0
      let localUpdated = 0
      let localCancelled = 0
      let localSkipped = 0

      for (const action of actions) {
        if (action.op === 'cancel') {
          const res = cancelEventsByKey(params.db, {
            eventKey: action.eventKey,
            sourceSessionId: record.sessionId || null,
            sourceMessageId: record.messageId,
            sourceSentAt: normalizedSentAt,
            sourceTimezone: record.timezone,
            reason: action.reason || action.summary || '用户取消提醒',
            nowIso,
          })
          if (!res.stale && !res.reason && res.cancelledCount > 0) {
            localCancelled += res.cancelledCount
          } else {
            localSkipped += 1
          }
          continue
        }

        if (!action.targetDate) {
          localSkipped += 1
          continue
        }
        if (!hasTrustedSentAt && !EXPLICIT_DATE_RE.test(cleanedText)) {
          localSkipped += 1
          continue
        }

        const schedule = resolveScheduleTimes(action.targetDate, action.recurrence, tz, nowMs)
        if (!schedule) {
          localSkipped += 1
          continue
        }

        const dedupKey = `personal:${action.eventKey}:${schedule.targetDate}`
        const res = rescheduleEventByKey(params.db, {
          eventKey: action.eventKey,
          op: action.op,
          sourceSessionId: record.sessionId || null,
          sourceMessageId: record.messageId,
          sourceSentAt: normalizedSentAt,
          sourceTimezone: tz,
          reason: action.reason || action.summary || action.title,
          nextEvent: {
            dedupKey,
            eventKey: action.eventKey,
            sourceMessageId: record.messageId,
            sourceSentAt: normalizedSentAt,
            sourceTimezone: tz,
            source: 'dream',
            category: 'personal-date',
            priority: 100,
            mergeWindowKey: formatMergeWindowKey(schedule.triggerAt, tz),
            tenseSwitchAt: schedule.tenseSwitchAt,
            allowModelSkip: false,
            title: action.title,
            changeSummary: action.summary || action.reason || action.title,
            payloadJson: JSON.stringify({
              eventKey: action.eventKey,
              title: action.title,
              targetDate: schedule.targetDate,
              originalMonthDay: action.targetDate.slice(5),
              recurrence: action.recurrence,
              reason: action.reason || null,
            }),
            triggerAt: schedule.triggerAt,
            expiresAt: schedule.expiresAt,
            recurrence: action.recurrence,
            targetDate: schedule.targetDate,
            status: 'pending',
            nowIso,
          },
        })

        if (!res.applied) {
          localSkipped += 1
        } else if (action.op === 'add' && res.cancelledIds.length === 0 && res.inserted) {
          localAdded += 1
        } else if (res.cancelledIds.length > 0 || res.updated || action.op === 'update') {
          localUpdated += 1
        } else {
          localSkipped += 1
        }
      }

      updateProactiveEvent(params.db, candidate.id, {
        status: 'skipped',
        changeSummary: `processed: add=${localAdded}, update=${localUpdated}, cancel=${localCancelled}, skip=${localSkipped}`,
        updatedAt: nowIso,
      })
      return { localAdded, localUpdated, localCancelled, localSkipped }
    })

    summary.processed += 1
    summary.added += counts.localAdded
    summary.updated += counts.localUpdated
    summary.cancelled += counts.localCancelled
    summary.skipped += counts.localSkipped
  }

  return summary
}

export async function ingestDreamTranscript(params: {
  db: AppDb
  records: readonly ConsolidatedUserRecord[]
  client: MemoryChatClient
  model: string
  now?: Date
  defaultTimeZone?: string
  signal?: AbortSignal
}): Promise<IngestDreamResult> {
  const now = params.now ?? new Date()
  const { insertedCount } = persistDreamCandidates(params.db, params.records, now.toISOString())
  try {
    const processed = await processDreamCandidates({
      db: params.db,
      client: params.client,
      model: params.model,
      now,
      ...(params.defaultTimeZone ? { defaultTimeZone: params.defaultTimeZone } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    })
    return { insertedCandidates: insertedCount, ...processed }
  } catch (err) {
    return {
      insertedCandidates: insertedCount,
      processed: 0,
      added: 0,
      updated: 0,
      cancelled: 0,
      skipped: 0,
      failed: 0,
      llmCalls: 0,
      error: errorMessageOf(err),
    }
  }
}
