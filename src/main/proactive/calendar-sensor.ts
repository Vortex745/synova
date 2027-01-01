// Calendar sensor: zero Electron / IM imports.
// Single holiday source: NateScarlet/holiday-cn per-year JSON cached in SQLite for 24h.
// Never guesses statutory holidays or makeup workdays when holiday-cn is unavailable.

import { Solar } from 'lunar-typescript'
import type { AppDb } from '../db/client.ts'
import {
  getCalendarCache,
  getProactiveDecision,
  getProactiveEventByDedupKey,
  listCalendarEventsByTargetDates,
  reactivateWithdrawnCalendarEvent,
  runProactiveTransaction,
  stripCachedDraftFromPayload,
  updateProactiveEvent,
  upsertCalendarCache,
  upsertProactiveEvent,
} from './store.ts'
import type { HolidayCalendarData, HolidayDayEntry, ProactiveEventRow, UpsertProactiveEventInput } from './types.ts'

export const HOLIDAY_CN_SOURCE_URL = (year: number): string =>
  `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`

export const CALENDAR_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const SCAN_HORIZON_DAYS = 3
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

const MAJOR_SOLAR_TERMS: ReadonlySet<string> = new Set(['立春', '春分', '立夏', '夏至', '立秋', '秋分', '立冬', '冬至'])

const LUNAR_MAJOR_FESTIVALS: ReadonlyMap<string, { slug: string; name: string }> = new Map([
  ['1-1', { slug: 'spring-festival', name: '春节' }],
  ['5-5', { slug: 'dragon-boat', name: '端午节' }],
  ['8-15', { slug: 'mid-autumn', name: '中秋节' }],
])

const LUNAR_TRADITIONAL_FESTIVALS: ReadonlyMap<string, { slug: string; name: string }> = new Map([
  ['1-15', { slug: 'lantern-festival', name: '元宵节' }],
  ['2-2', { slug: 'dragon-head', name: '龙抬头' }],
  ['7-7', { slug: 'qixi', name: '七夕节' }],
  ['7-15', { slug: 'zhongyuan', name: '中元节' }],
  ['9-9', { slug: 'double-ninth', name: '重阳节' }],
  ['12-8', { slug: 'laba', name: '腊八节' }],
  ['12-23', { slug: 'xiaonian', name: '小年' }],
])

const SOLAR_FESTIVALS: ReadonlyMap<string, { slug: string; name: string }> = new Map([
  ['10-31', { slug: 'halloween', name: '万圣节' }],
  ['12-25', { slug: 'christmas', name: '圣诞节' }],
])

export interface LocalDateTimeParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
  dateStr: string
}

export interface HolidayBlock {
  name: string
  startDate: string
  endDate: string
  dates: string[]
}

export function getDefaultTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function parseDateStr(dateStr: string): { year: number; month: number; day: number } | null {
  const match = DATE_RE.exec(dateStr)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
    return null
  }
  return { year, month, day }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatDateStr(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`
}

export function addDaysToDateStr(dateStr: string, deltaDays: number): string {
  const parsed = parseDateStr(dateStr)
  if (!parsed) throw new Error(`Invalid date string: ${dateStr}`)
  const dt = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + deltaDays))
  return formatDateStr(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
}

export function getWeekdayLabel(weekday: number): string {
  return WEEKDAY_LABELS[weekday] ?? ''
}

export function getLocalDateTimeParts(date: Date, timeZone: string): LocalDateTimeParts {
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
  const parts = formatter.formatToParts(date)
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((p) => p.type === type)?.value ?? '0'
    return Number.parseInt(raw, 10)
  }
  const year = read('year')
  const month = read('month')
  const day = read('day')
  const hour = read('hour')
  const minute = read('minute')
  const second = read('second')
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    dateStr: formatDateStr(year, month, day),
  }
}

export function localDateTimeToUtcIso(
  dateStr: string,
  hour: number,
  minute: number,
  timeZone: string,
  second = 0
): string {
  const parsed = parseDateStr(dateStr)
  if (!parsed) throw new Error(`Invalid date string: ${dateStr}`)
  const targetAsUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day, hour, minute, second)
  const offsetAt = (ms: number): number => {
    const p = getLocalDateTimeParts(new Date(ms), timeZone)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms
  }
  const firstGuess = targetAsUtc - offsetAt(targetAsUtc)
  const refined = targetAsUtc - offsetAt(firstGuess)
  return new Date(refined).toISOString()
}

export function formatLocalIsoWithOffset(date: Date, timeZone: string): string {
  const p = getLocalDateTimeParts(date, timeZone)
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  const offsetMinutes = Math.round((wallAsUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000)
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  const offH = pad2(Math.floor(abs / 60))
  const offM = pad2(abs % 60)
  return `${p.dateStr}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${offH}:${offM}`
}

export function formatMergeWindowKey(triggerAtIso: string, timeZone = getDefaultTimeZone()): string {
  const ms = Date.parse(triggerAtIso)
  const date = Number.isFinite(ms) ? new Date(ms) : new Date()
  const p = getLocalDateTimeParts(date, timeZone)
  const bucketMinute = Math.floor(p.minute / 15) * 15
  return `${p.dateStr}T${pad2(p.hour)}:${pad2(bucketMinute)}`
}

export function nextYearlyTargetDate(targetDate: string, afterYear?: number): string {
  const parsed = parseDateStr(targetDate)
  if (!parsed) throw new Error(`Invalid target date: ${targetDate}`)
  const nextYear = afterYear !== undefined ? afterYear + 1 : parsed.year + 1
  const nextDay = parsed.month === 2 && parsed.day === 29 && !isLeapYear(nextYear) ? 28 : parsed.day
  return formatDateStr(nextYear, parsed.month, nextDay)
}

export function parseHolidayCalendarData(raw: unknown, expectedYear: number): HolidayCalendarData | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as { year?: unknown; days?: unknown }
  if (typeof record.year !== 'number' || !Number.isInteger(record.year) || record.year !== expectedYear) {
    return null
  }
  if (!Array.isArray(record.days)) return null
  const days: HolidayDayEntry[] = []
  for (const item of record.days) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
    const day = item as { name?: unknown; date?: unknown; isOffDay?: unknown }
    if (typeof day.name !== 'string' || day.name.trim().length === 0) return null
    if (typeof day.date !== 'string' || !parseDateStr(day.date)) return null
    if (typeof day.isOffDay !== 'boolean') return null
    days.push({ name: day.name.trim(), date: day.date, isOffDay: day.isOffDay })
  }
  return { year: record.year, days }
}

function getSolarInfo(dateStr: string): {
  solar: Solar
  lunarMonth: number
  lunarDay: number
  jieQi: string
  isChuxi: boolean
  springYear: number | null
} | null {
  const parsed = parseDateStr(dateStr)
  if (!parsed) return null
  const solar = Solar.fromYmd(parsed.year, parsed.month, parsed.day)
  const lunar = solar.getLunar()
  const nextSolar = solar.next(1)
  const nextLunar = nextSolar.getLunar()
  const isChuxi = nextLunar.getMonth() === 1 && nextLunar.getDay() === 1
  return {
    solar,
    lunarMonth: lunar.getMonth(),
    lunarDay: lunar.getDay(),
    jieQi: lunar.getJieQi(),
    isChuxi,
    springYear: isChuxi ? nextSolar.getYear() : null,
  }
}

function indexCalendarDays(calendars: ReadonlyMap<number, HolidayCalendarData>): Map<string, HolidayDayEntry> {
  const map = new Map<string, HolidayDayEntry>()
  for (const cal of calendars.values()) {
    for (const day of cal.days) {
      map.set(day.date, day)
    }
  }
  return map
}

function buildHolidayBlocks(calendars: ReadonlyMap<number, HolidayCalendarData>): HolidayBlock[] {
  const offDays = Array.from(indexCalendarDays(calendars).values())
    .filter((day) => day.isOffDay)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const blocks: HolidayBlock[] = []
  for (const day of offDays) {
    const prev = blocks.at(-1)
    if (prev && prev.name === day.name && addDaysToDateStr(prev.endDate, 1) === day.date) {
      prev.endDate = day.date
      prev.dates.push(day.date)
      continue
    }
    blocks.push({ name: day.name, startDate: day.date, endDate: day.date, dates: [day.date] })
  }
  return blocks
}

function isDateCoveredByLunarMajorOrQingming(dateStr: string): boolean {
  const info = getSolarInfo(dateStr)
  if (!info) return false
  if (info.isChuxi) return true
  if (info.jieQi === '清明') return true
  if (info.lunarMonth > 0 && LUNAR_MAJOR_FESTIVALS.has(`${info.lunarMonth}-${info.lunarDay}`)) return true
  return false
}

export function describeDateHoliday(
  dateStr: string,
  calendars?: ReadonlyMap<number, HolidayCalendarData>
): string | undefined {
  const parsed = parseDateStr(dateStr)
  if (!parsed) return undefined
  const labels: string[] = []
  const pushUnique = (label: string): void => {
    if (label && !labels.includes(label)) labels.push(label)
  }

  const calEntry = calendars?.get(parsed.year)?.days.find((d) => d.date === dateStr)
  if (calEntry) {
    pushUnique(calEntry.isOffDay ? `${calEntry.name}（休）` : `调休补班（${calEntry.name}）`)
  }

  const info = getSolarInfo(dateStr)
  if (info) {
    if (info.isChuxi) pushUnique('除夕')
    if (info.lunarMonth > 0) {
      const mdKey = `${info.lunarMonth}-${info.lunarDay}`
      const major = LUNAR_MAJOR_FESTIVALS.get(mdKey)
      if (major) pushUnique(major.name)
      const traditional = LUNAR_TRADITIONAL_FESTIVALS.get(mdKey)
      if (traditional) pushUnique(traditional.name)
    }
    const solarFest = SOLAR_FESTIVALS.get(`${pad2(parsed.month)}-${pad2(parsed.day)}`)
    if (solarFest) pushUnique(solarFest.name)
    if (info.jieQi) pushUnique(info.jieQi)
  }

  return labels.length > 0 ? labels.join('、') : undefined
}

export function buildCalendarEvents(params: {
  now: Date
  timeZone?: string
  calendars: ReadonlyMap<number, HolidayCalendarData>
}): UpsertProactiveEventInput[] {
  const timeZone = params.timeZone ?? getDefaultTimeZone()
  const nowIso = params.now.toISOString()
  const todayStr = getLocalDateTimeParts(params.now, timeZone).dateStr
  const scannedDates = Array.from({ length: SCAN_HORIZON_DAYS + 1 }, (_, i) => addDaysToDateStr(todayStr, i))
  const dayMap = indexCalendarDays(params.calendars)
  const holidayBlocks = buildHolidayBlocks(params.calendars)
  const blockByDate = new Map<string, HolidayBlock>()
  for (const block of holidayBlocks) {
    for (const d of block.dates) blockByDate.set(d, block)
  }

  const events: UpsertProactiveEventInput[] = []
  const emittedStatutoryStarts = new Set<string>()
  const chuxiSpringYears = new Set<number>()
  const makeupWorkdayDates = new Set<string>()

  // Pass 1: detect Chuxi in scan window so separate Spring Festival eve events are suppressed.
  for (const dateStr of scannedDates) {
    const info = getSolarInfo(dateStr)
    if (info?.isChuxi && info.springYear !== null) {
      chuxiSpringYears.add(info.springYear)
    }
    const parsed = parseDateStr(dateStr)!
    if (params.calendars.has(parsed.year)) {
      const entry = dayMap.get(dateStr)
      if (entry && !entry.isOffDay) makeupWorkdayDates.add(dateStr)
    }
  }

  for (const dateStr of scannedDates) {
    const parsed = parseDateStr(dateStr)!
    const info = getSolarInfo(dateStr)
    const prevDate = addDaysToDateStr(dateStr, -1)
    const nextDate = addDaysToDateStr(dateStr, 1)

    // Statutory holidays from valid holiday-cn (block start date).
    const block = blockByDate.get(dateStr)
    if (block) {
      const blockKey = `${block.name}:${block.startDate}`
      const coveredByLunarOrQingming = block.dates.some((d) => isDateCoveredByLunarMajorOrQingming(d))
      if (!emittedStatutoryStarts.has(blockKey) && !coveredByLunarOrQingming) {
        emittedStatutoryStarts.add(blockKey)
        const triggerAt = localDateTimeToUtcIso(addDaysToDateStr(block.startDate, -1), 20, 0, timeZone)
        const expiresAt = localDateTimeToUtcIso(block.startDate, 21, 0, timeZone)
        const tenseSwitchAt = localDateTimeToUtcIso(block.startDate, 0, 0, timeZone)
        const isQingming = block.name.includes('清明')
        events.push({
          dedupKey: `calendar:statutory:${block.name}:${block.startDate}`,
          eventKey: `calendar:statutory:${block.name}:${block.startDate}`,
          source: 'calendar',
          category: 'statutory-holiday',
          priority: 80,
          mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
          tenseSwitchAt,
          allowModelSkip: false,
          title: block.name,
          changeSummary: isQingming
            ? `法定节假日「${block.name}」（${block.startDate}），语气保持平和庄重`
            : `法定节假日「${block.name}」（${block.startDate} 起，共 ${block.dates.length} 天）`,
          payloadJson: JSON.stringify({
            holidayName: block.name,
            startDate: block.startDate,
            endDate: block.endDate,
            ...(isQingming ? { toneHint: 'peaceful' } : {}),
          }),
          triggerAt,
          expiresAt,
          recurrence: 'none',
          targetDate: block.startDate,
          status: 'pending',
          nowIso,
        })
      }
    }

    if (info) {
      // Chuxi shares eventKey/dedupKey with Spring Festival to avoid double evening bombardment.
      if (info.isChuxi && info.springYear !== null) {
        const springYear = info.springYear
        const triggerAt = localDateTimeToUtcIso(dateStr, 18, 0, timeZone)
        const expiresAt = localDateTimeToUtcIso(dateStr, 22, 25, timeZone)
        const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
        events.push({
          dedupKey: `calendar:spring-festival:${springYear}`,
          eventKey: `calendar:spring-festival:${springYear}`,
          source: 'calendar',
          category: 'chuxi',
          priority: 80,
          mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
          tenseSwitchAt,
          allowModelSkip: false,
          title: '除夕与新春',
          changeSummary: `除夕守岁与即将到来的新春（${nextDate} 春节）`,
          payloadJson: JSON.stringify({ holidayName: '除夕', springFestivalDate: nextDate }),
          triggerAt,
          expiresAt,
          recurrence: 'none',
          targetDate: dateStr,
          status: 'pending',
          nowIso,
        })
      }

      if (info.lunarMonth > 0) {
        const mdKey = `${info.lunarMonth}-${info.lunarDay}`
        const major = LUNAR_MAJOR_FESTIVALS.get(mdKey)
        if (major) {
          const suppressedByChuxi = major.slug === 'spring-festival' && chuxiSpringYears.has(parsed.year)
          if (!suppressedByChuxi) {
            const triggerAt = localDateTimeToUtcIso(prevDate, 20, 0, timeZone)
            const expiresAt = localDateTimeToUtcIso(dateStr, 21, 0, timeZone)
            const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
            events.push({
              dedupKey: `calendar:${major.slug}:${parsed.year}`,
              eventKey: `calendar:${major.slug}:${parsed.year}`,
              source: 'calendar',
              category: 'traditional-festival',
              priority: 80,
              mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
              tenseSwitchAt,
              allowModelSkip: false,
              title: major.name,
              changeSummary: `传统重大节日「${major.name}」（${dateStr}）`,
              payloadJson: JSON.stringify({ holidayName: major.name }),
              triggerAt,
              expiresAt,
              recurrence: 'none',
              targetDate: dateStr,
              status: 'pending',
              nowIso,
            })
          }
        }

        const traditional = LUNAR_TRADITIONAL_FESTIVALS.get(mdKey)
        if (traditional) {
          const triggerAt = localDateTimeToUtcIso(prevDate, 20, 0, timeZone)
          const expiresAt = localDateTimeToUtcIso(dateStr, 21, 0, timeZone)
          const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
          events.push({
            dedupKey: `calendar:${traditional.slug}:${parsed.year}`,
            eventKey: `calendar:${traditional.slug}:${parsed.year}`,
            source: 'calendar',
            category: 'traditional-festival',
            priority: 70,
            mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
            tenseSwitchAt,
            allowModelSkip: false,
            title: traditional.name,
            changeSummary: `传统节日「${traditional.name}」（${dateStr}）`,
            payloadJson: JSON.stringify({ holidayName: traditional.name }),
            triggerAt,
            expiresAt,
            recurrence: 'none',
            targetDate: dateStr,
            status: 'pending',
            nowIso,
          })
        }
      }

      if (info.jieQi === '清明') {
        const triggerAt = localDateTimeToUtcIso(prevDate, 20, 0, timeZone)
        const expiresAt = localDateTimeToUtcIso(dateStr, 21, 0, timeZone)
        const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
        events.push({
          dedupKey: `calendar:qingming:${parsed.year}`,
          eventKey: `calendar:qingming:${parsed.year}`,
          source: 'calendar',
          category: 'statutory-holiday',
          priority: 80,
          mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
          tenseSwitchAt,
          allowModelSkip: false,
          title: '清明',
          changeSummary: `清明节气（${dateStr}），语气保持平和庄重`,
          payloadJson: JSON.stringify({ holidayName: '清明', toneHint: 'peaceful' }),
          triggerAt,
          expiresAt,
          recurrence: 'none',
          targetDate: dateStr,
          status: 'pending',
          nowIso,
        })
      } else if (info.jieQi) {
        const isMajor = MAJOR_SOLAR_TERMS.has(info.jieQi)
        const triggerAt = localDateTimeToUtcIso(dateStr, 9, 0, timeZone)
        const expiresAt = localDateTimeToUtcIso(dateStr, 18, 0, timeZone)
        const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
        events.push({
          dedupKey: `calendar:solar-term:${info.jieQi}:${parsed.year}`,
          eventKey: `calendar:solar-term:${info.jieQi}:${parsed.year}`,
          source: 'calendar',
          category: 'solar-term',
          priority: 50,
          mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
          tenseSwitchAt,
          allowModelSkip: !isMajor,
          title: info.jieQi,
          changeSummary: `二十四节气「${info.jieQi}」（${dateStr}）`,
          payloadJson: JSON.stringify({ solarTerm: info.jieQi, major: isMajor }),
          triggerAt,
          expiresAt,
          recurrence: 'none',
          targetDate: dateStr,
          status: 'pending',
          nowIso,
        })
      }
    }

    // Western solar festivals.
    const solarFest = SOLAR_FESTIVALS.get(`${pad2(parsed.month)}-${pad2(parsed.day)}`)
    if (solarFest) {
      const triggerAt = localDateTimeToUtcIso(prevDate, 20, 0, timeZone)
      const expiresAt = localDateTimeToUtcIso(dateStr, 21, 0, timeZone)
      const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
      events.push({
        dedupKey: `calendar:${solarFest.slug}:${parsed.year}`,
        eventKey: `calendar:${solarFest.slug}:${parsed.year}`,
        source: 'calendar',
        category: 'solar-festival',
        priority: 70,
        mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
        tenseSwitchAt,
        allowModelSkip: false,
        title: solarFest.name,
        changeSummary: `节日「${solarFest.name}」（${dateStr}）`,
        payloadJson: JSON.stringify({ holidayName: solarFest.name }),
        triggerAt,
        expiresAt,
        recurrence: 'none',
        targetDate: dateStr,
        status: 'pending',
        nowIso,
      })
    }

    // Makeup workday eve: strictly requires valid holiday-cn for this year.
    if (params.calendars.has(parsed.year)) {
      const calEntry = dayMap.get(dateStr)
      if (calEntry && !calEntry.isOffDay) {
        const triggerAt = localDateTimeToUtcIso(prevDate, 18, 0, timeZone)
        const expiresAt = localDateTimeToUtcIso(dateStr, 10, 0, timeZone)
        const tenseSwitchAt = localDateTimeToUtcIso(dateStr, 0, 0, timeZone)
        events.push({
          dedupKey: `calendar:makeup-workday:${dateStr}`,
          eventKey: `calendar:makeup-workday:${dateStr}`,
          source: 'calendar',
          category: 'makeup-workday',
          priority: 65,
          mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
          tenseSwitchAt,
          allowModelSkip: false,
          title: `调休补班（${calEntry.name}）`,
          changeSummary: `明天（${dateStr}）因「${calEntry.name}」调休补班`,
          payloadJson: JSON.stringify({ holidayName: calEntry.name, makeupDate: dateStr }),
          triggerAt,
          expiresAt,
          recurrence: 'none',
          targetDate: dateStr,
          status: 'pending',
          nowIso,
        })
      }
    }

    // Regular weekend greeting: strictly requires valid holiday-cn for both Friday and Saturday.
    const nextParsed = parseDateStr(nextDate)!
    const weekday = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay()
    if (weekday === 5 && params.calendars.has(parsed.year) && params.calendars.has(nextParsed.year)) {
      const fridayEntry = dayMap.get(dateStr)
      const saturdayEntry = dayMap.get(nextDate)
      const fridayIsOffDay = fridayEntry?.isOffDay === true
      const saturdayIsHolidayOrMakeup = saturdayEntry !== undefined
      if (!fridayIsOffDay && !saturdayIsHolidayOrMakeup && !makeupWorkdayDates.has(nextDate)) {
        const triggerAt = localDateTimeToUtcIso(dateStr, 18, 0, timeZone)
        const expiresAt = localDateTimeToUtcIso(nextDate, 12, 0, timeZone)
        const tenseSwitchAt = localDateTimeToUtcIso(nextDate, 0, 0, timeZone)
        events.push({
          dedupKey: `calendar:weekend:${dateStr}`,
          eventKey: `calendar:weekend:${dateStr}`,
          source: 'calendar',
          category: 'weekend',
          priority: 60,
          mergeWindowKey: formatMergeWindowKey(triggerAt, timeZone),
          tenseSwitchAt,
          allowModelSkip: false,
          title: '周末快乐',
          changeSummary: `常规周末慰问（${dateStr} 周五傍晚）`,
          payloadJson: JSON.stringify({ fridayDate: dateStr }),
          triggerAt,
          expiresAt,
          recurrence: 'none',
          targetDate: dateStr,
          status: 'pending',
          nowIso,
        })
      }
    }
  }

  return events
}

export async function fetchHolidayYear(params: {
  db: AppDb
  year: number
  now?: Date
  fetchImpl?: typeof fetch
}): Promise<HolidayCalendarData | null> {
  const now = params.now ?? new Date()
  const cached = getCalendarCache(params.db, params.year)
  if (cached && Date.parse(cached.expiresAt) > now.getTime()) {
    try {
      const parsed = parseHolidayCalendarData(JSON.parse(cached.payloadJson), params.year)
      if (parsed) return parsed
    } catch {
      // Corrupt cache entry falls through to refetch.
    }
  }

  const url = HOLIDAY_CN_SOURCE_URL(params.year)
  const fetchFn = params.fetchImpl ?? globalThis.fetch
  let response: Response
  try {
    response = await fetchFn(url)
  } catch {
    return null
  }
  if (!response.ok) return null

  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    return null
  }
  const validated = parseHolidayCalendarData(raw, params.year)
  if (!validated) return null

  const fetchedAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + CALENDAR_CACHE_TTL_MS).toISOString()
  upsertCalendarCache(params.db, {
    year: params.year,
    payloadJson: JSON.stringify(validated),
    sourceUrl: url,
    fetchedAt,
    expiresAt,
  })
  return validated
}

export async function scanAndSyncCalendarEvents(params: {
  db: AppDb
  now?: Date
  timeZone?: string
  fetchImpl?: typeof fetch
}): Promise<{
  upsertedCount: number
  insertedCount: number
  fetchedYears: number[]
  prefetchedNextYear: boolean
  calendarYearsAvailable: number[]
}> {
  const now = params.now ?? new Date()
  const timeZone = params.timeZone ?? getDefaultTimeZone()
  const todayParts = getLocalDateTimeParts(now, timeZone)
  const yearSet = new Set<number>()
  for (let i = 0; i <= SCAN_HORIZON_DAYS; i++) {
    const dateStr = addDaysToDateStr(todayParts.dateStr, i)
    yearSet.add(parseDateStr(dateStr)!.year)
  }

  const calendars = new Map<number, HolidayCalendarData>()
  const fetchedYears: number[] = []
  for (const year of [...yearSet].sort((a, b) => a - b)) {
    const data = await fetchHolidayYear({ db: params.db, year, now, fetchImpl: params.fetchImpl })
    fetchedYears.push(year)
    if (data) calendars.set(year, data)
  }

  const inYearEndPrefetchWindow = todayParts.month === 12 && todayParts.day >= 25
  const nextYear = todayParts.year + 1
  if (inYearEndPrefetchWindow && !yearSet.has(nextYear)) {
    const nextData = await fetchHolidayYear({ db: params.db, year: nextYear, now, fetchImpl: params.fetchImpl })
    fetchedYears.push(nextYear)
    if (nextData) calendars.set(nextYear, nextData)
  }
  const prefetchedNextYear = inYearEndPrefetchWindow && calendars.has(nextYear)

  const scannedDates = Array.from({ length: SCAN_HORIZON_DAYS + 1 }, (_, i) => addDaysToDateStr(todayParts.dateStr, i))
  const events = buildCalendarEvents({ now, timeZone, calendars })
  const desiredDedupKeys = new Set(events.map((ev) => ev.dedupKey))
  const nowIso = now.toISOString()

  let upsertedCount = 0
  let insertedCount = 0
  runProactiveTransaction(params.db, () => {
    for (const ev of events) {
      const existing = getProactiveEventByDedupKey(params.db, ev.dedupKey)
      if (
        existing &&
        existing.source === 'calendar' &&
        existing.status === 'cancelled' &&
        existing.changeSummary === 'calendar_withdrawn'
      ) {
        if (reactivateWithdrawnCalendarEvent(params.db, existing.id, ev)) {
          upsertedCount += 1
        }
        continue
      }
      const nextEv =
        existing &&
        (existing.title !== ev.title ||
          existing.changeSummary !== ev.changeSummary ||
          existing.triggerAt !== ev.triggerAt ||
          existing.expiresAt !== ev.expiresAt ||
          stripCachedDraftFromPayload(existing.payloadJson) !== (ev.payloadJson ?? '{}'))
          ? { ...ev, payloadJson: ev.payloadJson ?? '{}' }
          : ev
      const result = upsertProactiveEvent(params.db, nextEv)
      if (result.inserted) {
        insertedCount += 1
        upsertedCount += 1
      } else if (result.updated) {
        upsertedCount += 1
      }
    }

    const existingCalendarRows = listCalendarEventsByTargetDates(params.db, scannedDates)
    for (const row of existingCalendarRows) {
      if (desiredDedupKeys.has(row.dedupKey)) continue
      if (
        row.status !== 'candidate' &&
        row.status !== 'pending' &&
        row.status !== 'retry_wait' &&
        row.status !== 'generating'
      ) {
        continue
      }
      if (!row.targetDate) continue
      const parsed = parseDateStr(row.targetDate)
      if (!parsed) continue
      const isHolidayDependent =
        row.category === 'makeup-workday' ||
        row.category === 'weekend' ||
        (row.category === 'statutory-holiday' && row.dedupKey.startsWith('calendar:statutory:'))
      if (!isHolidayDependent) continue
      const nextDayYear = parseDateStr(addDaysToDateStr(row.targetDate, 1))!.year
      const hasValidatedData =
        row.category === 'weekend'
          ? calendars.has(parsed.year) && calendars.has(nextDayYear)
          : calendars.has(parsed.year)
      if (!hasValidatedData) continue
      updateProactiveEvent(params.db, row.id, {
        status: 'cancelled',
        changeSummary: 'calendar_withdrawn',
        payloadJson: stripCachedDraftFromPayload(row.payloadJson),
        groupId: null,
        deliveryId: null,
        fallbackChannel: null,
        updatedAt: nowIso,
      })
    }
  })

  return {
    upsertedCount,
    insertedCount,
    fetchedYears,
    prefetchedNextYear,
    calendarYearsAvailable: [...calendars.keys()].sort((a, b) => a - b),
  }
}

export function rolloverYearlyEvent(
  db: AppDb,
  event: ProactiveEventRow,
  nowIso: string,
  timeZone?: string
): { row: ProactiveEventRow; inserted: boolean; updated: boolean } | null {
  if (event.recurrence !== 'yearly' || !event.targetDate) return null
  if (!parseDateStr(event.targetDate)) return null
  const decision = getProactiveDecision(db, event.eventKey)
  if (decision) {
    if (decision.lastAction === 'cancel') return null
    if (event.decisionRevision !== null && decision.revision > event.decisionRevision) return null
  }
  const tz = event.sourceTimezone || timeZone || getDefaultTimeZone()
  let payload: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(event.payloadJson)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      payload = { ...(parsed as Record<string, unknown>) }
    }
  } catch {
    payload = {}
  }
  delete payload._cachedDraft
  const originalMonthDay =
    typeof payload.originalMonthDay === 'string' && /^\d{2}-\d{2}$/.test(payload.originalMonthDay)
      ? payload.originalMonthDay
      : event.targetDate.slice(5)
  payload.originalMonthDay = originalMonthDay

  const baseYear = parseDateStr(event.targetDate)!.year
  const nowMs = Date.parse(nowIso)
  const suffix = `:${event.targetDate}`
  const dedupBase = event.dedupKey.endsWith(suffix) ? event.dedupKey.slice(0, -suffix.length) : event.eventKey

  let nextYear = baseYear + 1
  let nextDate = ''
  let triggerAt = ''
  let expiresAt = ''
  let tenseSwitchAt = ''
  while (true) {
    const seedDate = `${String(nextYear - 1).padStart(4, '0')}-${originalMonthDay}`
    const parsedSeed = parseDateStr(seedDate) ?? {
      year: nextYear - 1,
      month: Number(originalMonthDay.slice(0, 2)),
      day: Number(originalMonthDay.slice(3, 5)),
    }
    const day = parsedSeed.month === 2 && parsedSeed.day === 29 && !isLeapYear(nextYear) ? 28 : parsedSeed.day
    nextDate = formatDateStr(nextYear, parsedSeed.month, day)
    triggerAt = localDateTimeToUtcIso(addDaysToDateStr(nextDate, -1), 20, 0, tz)
    expiresAt = localDateTimeToUtcIso(nextDate, 18, 0, tz)
    tenseSwitchAt = localDateTimeToUtcIso(nextDate, 0, 0, tz)
    if (!Number.isFinite(nowMs) || Date.parse(expiresAt) > nowMs) break
    nextYear += 1
  }

  payload.targetDate = nextDate
  return upsertProactiveEvent(db, {
    dedupKey: `${dedupBase}:${nextDate}`,
    eventKey: event.eventKey,
    sourceMessageId: event.sourceMessageId,
    sourceSentAt: event.sourceSentAt,
    sourceTimezone: tz,
    source: event.source,
    category: event.category,
    priority: event.priority,
    mergeWindowKey: formatMergeWindowKey(triggerAt, tz),
    tenseSwitchAt,
    allowModelSkip: event.allowModelSkip,
    title: event.title,
    changeSummary: event.changeSummary,
    payloadJson: JSON.stringify(payload),
    triggerAt,
    expiresAt,
    recurrence: 'yearly',
    targetDate: nextDate,
    status: 'pending',
    groupId: null,
    deliveryId: null,
    fallbackChannel: null,
    decisionRevision: event.decisionRevision,
    nowIso,
  })
}
