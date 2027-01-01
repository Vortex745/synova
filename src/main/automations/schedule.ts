import {
  AUTOMATION_INTERVAL_MAX_MINUTES,
  AUTOMATION_INTERVAL_MIN_MINUTES,
  type AutomationSchedule,
} from '../../shared/protocol.ts'

export interface ParsedCron {
  minutes: boolean[]
  hours: boolean[]
  daysOfMonth: boolean[]
  months: boolean[]
  daysOfWeek: boolean[]
  domWildcard: boolean
  dowWildcard: boolean
}

type CronFieldSpec = {
  label: string
  min: number
  max: number
  size: number
  map7To0?: boolean
}

const MINUTE_SPEC: CronFieldSpec = { label: 'minute', min: 0, max: 59, size: 60 }
const HOUR_SPEC: CronFieldSpec = { label: 'hour', min: 0, max: 23, size: 24 }
const DOM_SPEC: CronFieldSpec = { label: 'day-of-month', min: 1, max: 31, size: 32 }
const MONTH_SPEC: CronFieldSpec = { label: 'month', min: 1, max: 12, size: 13 }
const DOW_SPEC: CronFieldSpec = { label: 'day-of-week', min: 0, max: 7, size: 7, map7To0: true }

const DIGITS_RE = /^\d+$/
const CRON_MAX_SEARCH_YEARS = 28

function parseIntStrict(raw: string): number | null {
  if (!DIGITS_RE.test(raw)) return null
  const value = Number.parseInt(raw, 10)
  return Number.isSafeInteger(value) ? value : null
}

function parseCronField(
  rawField: string,
  spec: CronFieldSpec
): { ok: true; values: boolean[] } | { ok: false; error: string } {
  const values = Array.from({ length: spec.size }, () => false)
  const items = rawField.split(',')
  let matchedAny = false

  for (const item of items) {
    if (item.length === 0) {
      return { ok: false, error: `empty token in ${spec.label} field` }
    }
    const slashParts = item.split('/')
    if (slashParts.length > 2) {
      return { ok: false, error: `invalid step syntax "${item}" in ${spec.label} field` }
    }

    const base = slashParts[0]
    let step = 1
    if (slashParts.length === 2) {
      const parsedStep = parseIntStrict(slashParts[1])
      if (parsedStep === null || parsedStep <= 0) {
        return { ok: false, error: `invalid step "${slashParts[1]}" in ${spec.label} field` }
      }
      step = parsedStep
    }

    let start: number
    let end: number

    if (base === '*') {
      start = spec.min
      end = spec.max
    } else if (base.includes('-')) {
      const rangeParts = base.split('-')
      if (rangeParts.length !== 2) {
        return { ok: false, error: `invalid range "${base}" in ${spec.label} field` }
      }
      const parsedStart = parseIntStrict(rangeParts[0])
      const parsedEnd = parseIntStrict(rangeParts[1])
      if (parsedStart === null || parsedEnd === null) {
        return { ok: false, error: `invalid range "${base}" in ${spec.label} field` }
      }
      if (parsedStart < spec.min || parsedEnd > spec.max || parsedStart > parsedEnd) {
        return { ok: false, error: `range "${base}" out of bounds (${spec.min}-${spec.max}) in ${spec.label} field` }
      }
      start = parsedStart
      end = parsedEnd
    } else {
      if (slashParts.length === 2) {
        return { ok: false, error: `step requires "*" or range in ${spec.label} field` }
      }
      const parsedValue = parseIntStrict(base)
      if (parsedValue === null || parsedValue < spec.min || parsedValue > spec.max) {
        return { ok: false, error: `value "${base}" out of bounds (${spec.min}-${spec.max}) in ${spec.label} field` }
      }
      start = parsedValue
      end = parsedValue
    }

    for (let v = start; v <= end; v += step) {
      const normalized = spec.map7To0 && v === 7 ? 0 : v
      values[normalized] = true
      matchedAny = true
    }
  }

  if (!matchedAny) {
    return { ok: false, error: `no matching values in ${spec.label} field` }
  }
  return { ok: true, values }
}

export function parseCronExpression(
  expression: string
): { ok: true; value: ParsedCron } | { ok: false; error: string } {
  const trimmed = expression.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: 'cron expression cannot be empty' }
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return { ok: false, error: `expected 5 cron fields, got ${fields.length}` }
  }

  const minutes = parseCronField(fields[0], MINUTE_SPEC)
  if (!minutes.ok) return minutes
  const hours = parseCronField(fields[1], HOUR_SPEC)
  if (!hours.ok) return hours
  const daysOfMonth = parseCronField(fields[2], DOM_SPEC)
  if (!daysOfMonth.ok) return daysOfMonth
  const months = parseCronField(fields[3], MONTH_SPEC)
  if (!months.ok) return months
  const daysOfWeek = parseCronField(fields[4], DOW_SPEC)
  if (!daysOfWeek.ok) return daysOfWeek

  return {
    ok: true,
    value: {
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      domWildcard: fields[2] === '*',
      dowWildcard: fields[4] === '*',
    },
  }
}

function isValidHour(hour: number): boolean {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
}

function isValidMinute(minute: number): boolean {
  return Number.isInteger(minute) && minute >= 0 && minute <= 59
}

export function validateSchedule(schedule: AutomationSchedule): { ok: true } | { ok: false; error: string } {
  switch (schedule.kind) {
    case 'interval':
      if (
        !Number.isInteger(schedule.everyMinutes) ||
        schedule.everyMinutes < AUTOMATION_INTERVAL_MIN_MINUTES ||
        schedule.everyMinutes > AUTOMATION_INTERVAL_MAX_MINUTES
      ) {
        return {
          ok: false,
          error: `interval must be an integer between ${AUTOMATION_INTERVAL_MIN_MINUTES} and ${AUTOMATION_INTERVAL_MAX_MINUTES} minutes`,
        }
      }
      return { ok: true }
    case 'daily':
      if (!isValidHour(schedule.hour) || !isValidMinute(schedule.minute)) {
        return { ok: false, error: 'daily schedule requires valid hour (0-23) and minute (0-59)' }
      }
      return { ok: true }
    case 'weekly':
      if (!Array.isArray(schedule.weekdays) || schedule.weekdays.length === 0) {
        return { ok: false, error: 'weekly schedule requires at least one weekday' }
      }
      if (!schedule.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
        return { ok: false, error: 'weekly weekdays must be integers between 0 and 6' }
      }
      if (!isValidHour(schedule.hour) || !isValidMinute(schedule.minute)) {
        return { ok: false, error: 'weekly schedule requires valid hour (0-23) and minute (0-59)' }
      }
      return { ok: true }
    case 'monthly':
      if (!Number.isInteger(schedule.dayOfMonth) || schedule.dayOfMonth < 1 || schedule.dayOfMonth > 31) {
        return { ok: false, error: 'monthly schedule requires dayOfMonth between 1 and 31' }
      }
      if (!isValidHour(schedule.hour) || !isValidMinute(schedule.minute)) {
        return { ok: false, error: 'monthly schedule requires valid hour (0-23) and minute (0-59)' }
      }
      return { ok: true }
    case 'cron': {
      const parsed = parseCronExpression(schedule.expression)
      return parsed.ok ? { ok: true } : parsed
    }
    default:
      return { ok: false, error: 'unsupported schedule kind' }
  }
}

function daysInMonth(year: number, monthIndex0: number): number {
  const probe = new Date(0)
  probe.setFullYear(year, monthIndex0 + 1, 0)
  probe.setHours(12, 0, 0, 0)
  return probe.getDate()
}

function makeLocalTimeMs(year: number, monthIndex0: number, day: number, hour: number, minute: number): number {
  const date = new Date(0)
  date.setFullYear(year, monthIndex0, day)
  date.setHours(hour, minute, 0, 0)
  return date.getTime()
}

function localWeekday(year: number, monthIndex0: number, day: number): number {
  // Query weekday at noon to avoid midnight DST transitions shifting the local date.
  const date = new Date(0)
  date.setFullYear(year, monthIndex0, day)
  date.setHours(12, 0, 0, 0)
  return date.getDay()
}

function findNextSetIndex(values: boolean[], start: number, max: number): number {
  for (let i = start; i <= max; i += 1) {
    if (values[i]) return i
  }
  return -1
}

function matchesCronDay(cron: ParsedCron, dayOfMonth: number, dayOfWeek: number): boolean {
  const domMatch = cron.daysOfMonth[dayOfMonth]
  const dowMatch = cron.daysOfWeek[dayOfWeek]
  if (!cron.domWildcard && !cron.dowWildcard) {
    return domMatch || dowMatch
  }
  if (!cron.domWildcard) return domMatch
  if (!cron.dowWildcard) return dowMatch
  return true
}

function computeNextCronRun(cron: ParsedCron, afterMs: number): number | null {
  const startMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000
  const start = new Date(startMs)
  if (Number.isNaN(start.getTime())) return null

  const maxYear = start.getFullYear() + CRON_MAX_SEARCH_YEARS
  let year = start.getFullYear()
  let month = start.getMonth() + 1
  let day = start.getDate()
  let hour = start.getHours()
  let minute = start.getMinutes()

  while (year <= maxYear) {
    if (!cron.months[month]) {
      const nextMonth = findNextSetIndex(cron.months, month + 1, 12)
      if (nextMonth !== -1) {
        month = nextMonth
      } else {
        year += 1
        month = findNextSetIndex(cron.months, 1, 12)
      }
      day = 1
      hour = 0
      minute = 0
      continue
    }

    const maxDay = daysInMonth(year, month - 1)
    if (day > maxDay) {
      month += 1
      if (month > 12) {
        year += 1
        month = 1
      }
      day = 1
      hour = 0
      minute = 0
      continue
    }

    if (!matchesCronDay(cron, day, localWeekday(year, month - 1, day))) {
      day += 1
      hour = 0
      minute = 0
      continue
    }

    if (!cron.hours[hour]) {
      const nextHour = findNextSetIndex(cron.hours, hour + 1, 23)
      if (nextHour !== -1) {
        hour = nextHour
      } else {
        day += 1
        hour = 0
      }
      minute = 0
      continue
    }

    if (!cron.minutes[minute]) {
      const nextMinute = findNextSetIndex(cron.minutes, minute + 1, 59)
      if (nextMinute !== -1) {
        minute = nextMinute
      } else {
        hour += 1
        minute = 0
        if (hour > 23) {
          day += 1
          hour = 0
        }
      }
      continue
    }

    const candidate = makeLocalTimeMs(year, month - 1, day, hour, minute)
    if (Number.isFinite(candidate) && candidate > afterMs) {
      return candidate
    }

    // DST fall-back can map a repeated wall-clock minute to an instant <= afterMs; step forward strictly.
    minute += 1
    if (minute > 59) {
      minute = 0
      hour += 1
      if (hour > 23) {
        hour = 0
        day += 1
      }
    }
  }

  return null
}

export function computeNextRunAt(schedule: AutomationSchedule, afterMs: number = Date.now()): number | null {
  if (!Number.isFinite(afterMs)) return null
  if (!validateSchedule(schedule).ok) return null

  switch (schedule.kind) {
    case 'interval': {
      const next = afterMs + schedule.everyMinutes * 60_000
      return Number.isFinite(next) && next > afterMs ? next : null
    }
    case 'daily': {
      const base = new Date(afterMs)
      if (Number.isNaN(base.getTime())) return null
      const year = base.getFullYear()
      const month = base.getMonth()
      const day = base.getDate()
      for (let offset = 0; offset <= 7; offset += 1) {
        const candidate = makeLocalTimeMs(year, month, day + offset, schedule.hour, schedule.minute)
        if (Number.isFinite(candidate) && candidate > afterMs) return candidate
      }
      return null
    }
    case 'weekly': {
      const base = new Date(afterMs)
      if (Number.isNaN(base.getTime())) return null
      const weekdays = new Set(schedule.weekdays)
      const year = base.getFullYear()
      const month = base.getMonth()
      const day = base.getDate()
      for (let offset = 0; offset <= 14; offset += 1) {
        const probe = new Date(0)
        probe.setFullYear(year, month, day + offset)
        probe.setHours(schedule.hour, schedule.minute, 0, 0)
        const candidate = probe.getTime()
        if (Number.isFinite(candidate) && candidate > afterMs && weekdays.has(probe.getDay())) {
          return candidate
        }
      }
      return null
    }
    case 'monthly': {
      const base = new Date(afterMs)
      if (Number.isNaN(base.getTime())) return null
      const baseYear = base.getFullYear()
      const baseMonth = base.getMonth()
      for (let offset = 0; offset <= 24; offset += 1) {
        const totalMonth = baseMonth + offset
        const year = baseYear + Math.floor(totalMonth / 12)
        const month = totalMonth % 12
        const day = Math.min(schedule.dayOfMonth, daysInMonth(year, month))
        const candidate = makeLocalTimeMs(year, month, day, schedule.hour, schedule.minute)
        if (Number.isFinite(candidate) && candidate > afterMs) return candidate
      }
      return null
    }
    case 'cron': {
      const parsed = parseCronExpression(schedule.expression)
      return parsed.ok ? computeNextCronRun(parsed.value, afterMs) : null
    }
    default:
      return null
  }
}
