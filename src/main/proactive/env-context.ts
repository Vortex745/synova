// User message environment context builder: zero Electron, IM, or DB imports.

import { formatEnvContextBlock, isInternalUserMessage } from '../chat/pi-shared.ts'
import {
  describeDateHoliday,
  formatLocalIsoWithOffset,
  getDefaultTimeZone,
  getLocalDateTimeParts,
  getWeekdayLabel,
} from './calendar-sensor.ts'
import type { EnvContextPayload, HolidayCalendarData } from './types.ts'

export interface EnvContextOptions {
  now?: Date
  timeZone?: string
  calendars?: ReadonlyMap<number, HolidayCalendarData>
}

const LEADING_META_BLOCK_RES: ReadonlyArray<{ prefix: string; regex: RegExp; isEnv: boolean }> = [
  {
    prefix: '<env_context ',
    isEnv: true,
    regex:
      /^<env_context sent_at="[^"\r\n]*" timezone="[^"\r\n]*">\r?\n[\s\S]*?\r?\n<\/env_context>(?:\r?\n\r?\n|\r?\n|$)/,
  },
  {
    prefix: '<skill name="',
    isEnv: false,
    regex: /^<skill name="[^"\r\n]+" location="[^"\r\n]+">\r?\n[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n|\r?\n|$)/,
  },
  {
    prefix: '<attached_pdf ',
    isEnv: false,
    regex:
      /^<attached_pdf doc_id="[^"\r\n]+" file_name="[^"\r\n]+" page_count="\d+"(?: status="(?:ok|needs-review|unverified)")?>\r?\n[\s\S]*?\r?\n<\/attached_pdf>(?:\r?\n\r?\n|\r?\n|$)/,
  },
  {
    prefix: '<attached_file ',
    isEnv: false,
    regex:
      /^<attached_file file_name="[^"\r\n]+" byte_size="\d+" line_count="\d+">\r?\n[\s\S]*?\r?\n<\/attached_file>(?:\r?\n\r?\n|\r?\n|$)/,
  },
]

export function buildEnvContextPayload(options: EnvContextOptions = {}): EnvContextPayload {
  const now = options.now ?? new Date()
  const timezone = options.timeZone ?? getDefaultTimeZone()
  const parts = getLocalDateTimeParts(now, timezone)
  const weekday = getWeekdayLabel(parts.weekday)
  const holidayLabel = describeDateHoliday(parts.dateStr, options.calendars)
  const holidaySummary = holidayLabel ? `${parts.dateStr} ${weekday}（${holidayLabel}）` : `${parts.dateStr} ${weekday}`
  return {
    sentAt: formatLocalIsoWithOffset(now, timezone),
    timezone,
    holidaySummary,
  }
}

export function wrapUserMessageWithEnvContext(text: string, options: EnvContextOptions = {}): string {
  if (!text.trim() || isInternalUserMessage(text)) return text
  return formatEnvContextBlock(buildEnvContextPayload(options), text)
}

export function replaceEnvContextBlock(rawText: string, options: EnvContextOptions = {}): string {
  if (!rawText.trim() || isInternalUserMessage(rawText)) return rawText
  const keptBlocks: string[] = []
  let current = rawText
  while (true) {
    const matchedDef = LEADING_META_BLOCK_RES.find((def) => current.startsWith(def.prefix))
    if (!matchedDef) break
    const match = matchedDef.regex.exec(current)
    if (!match) break
    if (!matchedDef.isEnv) {
      keptBlocks.push(match[0].trimEnd())
    }
    current = current.slice(match[0].length)
  }
  const restParts = [...keptBlocks]
  if (current.length > 0) restParts.push(current)
  const rest = restParts.join('\n\n')
  return formatEnvContextBlock(buildEnvContextPayload(options), rest)
}
