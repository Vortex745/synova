import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import {
  CALENDAR_CACHE_TTL_MS,
  HOLIDAY_CN_SOURCE_URL,
  buildCalendarEvents,
  describeDateHoliday,
  fetchHolidayYear,
  formatMergeWindowKey,
  localDateTimeToUtcIso,
  rolloverYearlyEvent,
  scanAndSyncCalendarEvents,
} from './calendar-sensor.ts'
import { ensureProactiveTables, getCalendarCache, getProactiveEventByDedupKey, upsertProactiveEvent } from './store.ts'
import type { HolidayCalendarData } from './types.ts'

const TZ = 'Asia/Shanghai'

function createTestDb(): AppDb {
  const db = createDb(new DatabaseSync(':memory:'))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureProactiveTables(db)
  return db
}

function mockFetchMap(payloads: Record<string, { ok?: boolean; status?: number; body?: unknown; throwErr?: Error }>): {
  fetchImpl: typeof fetch
  calls: string[]
} {
  const calls: string[] = []
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    const spec = payloads[url]
    if (!spec) return new Response('not found', { status: 404 })
    if (spec.throwErr) throw spec.throwErr
    if (spec.ok === false) return new Response('error', { status: spec.status ?? 500 })
    return new Response(JSON.stringify(spec.body), {
      status: spec.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetchImpl, calls }
}

describe('calendar-sensor', () => {
  test('caches holiday-cn per year for 24h, refreshes after expiry, and returns null without guessing on failure', async () => {
    const db = createTestDb()
    try {
      const url2027 = HOLIDAY_CN_SOURCE_URL(2027)
      const data2027: HolidayCalendarData = {
        year: 2027,
        days: [{ name: '元旦', date: '2027-01-01', isOffDay: true }],
      }
      const m1 = mockFetchMap({ [url2027]: { body: data2027 } })

      const t0 = new Date('2027-01-01T00:00:00.000Z')
      const first = await fetchHolidayYear({ db, year: 2027, now: t0, fetchImpl: m1.fetchImpl })
      assert.deepEqual(first, data2027)
      assert.equal(m1.calls.length, 1)

      // Within 24h: reuses SQLite cache without network call.
      const tWithin = new Date(t0.getTime() + CALENDAR_CACHE_TTL_MS - 1000)
      const second = await fetchHolidayYear({ db, year: 2027, now: tWithin, fetchImpl: m1.fetchImpl })
      assert.deepEqual(second, data2027)
      assert.equal(m1.calls.length, 1)

      // After 24h: refetches.
      const tExpired = new Date(t0.getTime() + CALENDAR_CACHE_TTL_MS + 1000)
      const third = await fetchHolidayYear({ db, year: 2027, now: tExpired, fetchImpl: m1.fetchImpl })
      assert.deepEqual(third, data2027)
      assert.equal(m1.calls.length, 2)
      assert.ok(getCalendarCache(db, 2027))

      // Invalid payload & network failure return null without caching bad data.
      const bad = mockFetchMap({
        [HOLIDAY_CN_SOURCE_URL(2028)]: {
          body: { year: 2028, days: [{ name: 'bad', date: '2028-02-30', isOffDay: true }] },
        },
        [HOLIDAY_CN_SOURCE_URL(2029)]: { throwErr: new Error('network down') },
      })
      assert.equal(await fetchHolidayYear({ db, year: 2028, now: t0, fetchImpl: bad.fetchImpl }), null)
      assert.equal(getCalendarCache(db, 2028), undefined)
      assert.equal(await fetchHolidayYear({ db, year: 2029, now: t0, fetchImpl: bad.fetchImpl }), null)
      assert.equal(getCalendarCache(db, 2029), undefined)
    } finally {
      db.$client.close()
    }
  })

  test('prefetches next year separately during Dec 25..Dec 31', async () => {
    const db = createTestDb()
    try {
      const m = mockFetchMap({
        [HOLIDAY_CN_SOURCE_URL(2026)]: {
          body: { year: 2026, days: [{ name: '元旦', date: '2026-01-01', isOffDay: true }] },
        },
        [HOLIDAY_CN_SOURCE_URL(2027)]: {
          body: { year: 2027, days: [{ name: '元旦', date: '2027-01-01', isOffDay: true }] },
        },
      })
      const result = await scanAndSyncCalendarEvents({
        db,
        now: new Date('2026-12-26T04:00:00.000Z'), // 2026-12-26 12:00 CST (horizon ends Dec 29, still 2026)
        timeZone: TZ,
        fetchImpl: m.fetchImpl,
      })
      assert.equal(result.prefetchedNextYear, true)
      assert.deepEqual(result.fetchedYears, [2026, 2027])
      assert.deepEqual(result.calendarYearsAvailable, [2026, 2027])
      assert.ok(getCalendarCache(db, 2027))
    } finally {
      db.$client.close()
    }
  })

  test('2027 Chuxi and Spring Festival coordinate to one event without double bombardment', () => {
    const calendars = new Map<number, HolidayCalendarData>([
      [
        2027,
        {
          year: 2027,
          days: [
            { name: '春节', date: '2027-02-05', isOffDay: true },
            { name: '春节', date: '2027-02-06', isOffDay: true },
            { name: '春节', date: '2027-02-07', isOffDay: true },
          ],
        },
      ],
    ])
    const events = buildCalendarEvents({
      now: new Date('2027-02-04T02:00:00.000Z'),
      timeZone: TZ,
      calendars,
    })
    const springEvents = events.filter(
      (e) =>
        e.category === 'chuxi' ||
        e.title.includes('春节') ||
        e.title.includes('除夕') ||
        e.eventKey.includes('spring-festival')
    )
    assert.equal(springEvents.length, 1)
    const chuxi = springEvents[0]!
    assert.equal(chuxi.eventKey, 'calendar:spring-festival:2027')
    assert.equal(chuxi.dedupKey, 'calendar:spring-festival:2027')
    assert.equal(chuxi.category, 'chuxi')
    assert.equal(chuxi.priority, 80)
    assert.equal(chuxi.triggerAt, localDateTimeToUtcIso('2027-02-05', 18, 0, TZ))
    assert.equal(chuxi.expiresAt, localDateTimeToUtcIso('2027-02-05', 22, 25, TZ))
    assert.equal(chuxi.tenseSwitchAt, localDateTimeToUtcIso('2027-02-05', 0, 0, TZ))
    assert.match(chuxi.changeSummary, /除夕/)
    assert.match(chuxi.changeSummary, /新春/)
    // Friday 2027-02-05 has statutory off-day: no regular weekend greeting.
    assert.equal(
      events.some((e) => e.category === 'weekend'),
      false
    )
  })

  test('Qingming has priority 80 and peaceful tone hint, deduplicated with statutory block', () => {
    const calendars = new Map<number, HolidayCalendarData>([
      [
        2027,
        {
          year: 2027,
          days: [
            { name: '清明节', date: '2027-04-03', isOffDay: true },
            { name: '清明节', date: '2027-04-04', isOffDay: true },
            { name: '清明节', date: '2027-04-05', isOffDay: true },
          ],
        },
      ],
    ])
    const events = buildCalendarEvents({
      now: new Date('2027-04-02T02:00:00.000Z'),
      timeZone: TZ,
      calendars,
    })
    const qingming = events.filter((e) => e.title.includes('清明'))
    assert.equal(qingming.length, 1)
    assert.equal(qingming[0]!.priority, 80)
    assert.equal(qingming[0]!.category, 'statutory-holiday')
    assert.equal(qingming[0]!.allowModelSkip, false)
    assert.equal(JSON.parse(qingming[0]!.payloadJson ?? '{}').toneHint, 'peaceful')
    assert.equal(qingming[0]!.triggerAt, localDateTimeToUtcIso('2027-04-04', 20, 0, TZ))
    assert.equal(qingming[0]!.expiresAt, localDateTimeToUtcIso('2027-04-05', 21, 0, TZ))
  })

  test('detects traditional lunar festivals explicitly including 小年 and 中元, plus Western solar festivals', () => {
    const empty = new Map<number, HolidayCalendarData>()
    const cases: Array<{ now: string; title: string; targetDate: string; category: string }> = [
      { now: '2027-01-29T02:00:00.000Z', title: '小年', targetDate: '2027-01-30', category: 'traditional-festival' },
      { now: '2026-08-26T02:00:00.000Z', title: '中元节', targetDate: '2026-08-27', category: 'traditional-festival' },
      { now: '2027-02-19T02:00:00.000Z', title: '元宵节', targetDate: '2027-02-20', category: 'traditional-festival' },
      { now: '2027-10-30T02:00:00.000Z', title: '万圣节', targetDate: '2027-10-31', category: 'solar-festival' },
      { now: '2027-12-24T02:00:00.000Z', title: '圣诞节', targetDate: '2027-12-25', category: 'solar-festival' },
    ]
    for (const c of cases) {
      const events = buildCalendarEvents({ now: new Date(c.now), timeZone: TZ, calendars: empty })
      const found = events.find((e) => e.title === c.title && e.targetDate === c.targetDate)
      assert.ok(found, `expected ${c.title} on ${c.targetDate}`)
      assert.equal(found.priority, 70)
      assert.equal(found.category, c.category)
      assert.equal(found.expiresAt, localDateTimeToUtcIso(c.targetDate, 21, 0, TZ))
    }
    assert.match(describeDateHoliday('2027-01-30') ?? '', /小年/)
    assert.match(describeDateHoliday('2026-08-27') ?? '', /中元节/)
  })

  test('solar terms mark major terms non-skippable and minor terms skippable', () => {
    const empty = new Map<number, HolidayCalendarData>()
    // 2027-01-05 is 小寒 (minor), 2027-02-04 is 立春 (major).
    const minorEvents = buildCalendarEvents({
      now: new Date('2027-01-04T02:00:00.000Z'),
      timeZone: TZ,
      calendars: empty,
    })
    const xiaohan = minorEvents.find((e) => e.title === '小寒')
    assert.ok(xiaohan)
    assert.equal(xiaohan.priority, 50)
    assert.equal(xiaohan.allowModelSkip, true)
    assert.equal(xiaohan.triggerAt, localDateTimeToUtcIso('2027-01-05', 9, 0, TZ))
    assert.equal(xiaohan.expiresAt, localDateTimeToUtcIso('2027-01-05', 18, 0, TZ))

    const majorEvents = buildCalendarEvents({
      now: new Date('2027-02-03T02:00:00.000Z'),
      timeZone: TZ,
      calendars: empty,
    })
    const lichun = majorEvents.find((e) => e.title === '立春')
    assert.ok(lichun)
    assert.equal(lichun.priority, 50)
    assert.equal(lichun.allowModelSkip, false)
  })

  test('makeup workday eve suppresses weekend greeting; regular weekend requires valid holiday-cn', () => {
    // 2027-01-08 is Friday, 2027-01-09 is Saturday.
    // Case 1: no holiday-cn => NO weekend greeting, NO makeup workday.
    const noCal = buildCalendarEvents({
      now: new Date('2027-01-08T02:00:00.000Z'),
      timeZone: TZ,
      calendars: new Map(),
    })
    assert.equal(
      noCal.some((e) => e.category === 'weekend'),
      false
    )
    assert.equal(
      noCal.some((e) => e.category === 'makeup-workday'),
      false
    )

    // Case 2: valid holiday-cn with normal Saturday => emits weekend greeting priority 60.
    const normalCal = new Map<number, HolidayCalendarData>([[2027, { year: 2027, days: [] }]])
    const normalEvents = buildCalendarEvents({
      now: new Date('2027-01-08T02:00:00.000Z'),
      timeZone: TZ,
      calendars: normalCal,
    })
    const weekend = normalEvents.find((e) => e.category === 'weekend')
    assert.ok(weekend)
    assert.equal(weekend.priority, 60)
    assert.equal(weekend.triggerAt, localDateTimeToUtcIso('2027-01-08', 18, 0, TZ))
    assert.equal(weekend.expiresAt, localDateTimeToUtcIso('2027-01-09', 12, 0, TZ))

    // Case 3: Saturday is a makeup workday => emits makeup-workday priority 65, suppresses weekend greeting.
    const makeupCal = new Map<number, HolidayCalendarData>([
      [2027, { year: 2027, days: [{ name: '元旦', date: '2027-01-09', isOffDay: false }] }],
    ])
    const makeupEvents = buildCalendarEvents({
      now: new Date('2027-01-08T02:00:00.000Z'),
      timeZone: TZ,
      calendars: makeupCal,
    })
    const makeup = makeupEvents.find((e) => e.category === 'makeup-workday')
    assert.ok(makeup)
    assert.equal(makeup.priority, 65)
    assert.equal(makeup.triggerAt, localDateTimeToUtcIso('2027-01-08', 18, 0, TZ))
    assert.equal(makeup.expiresAt, localDateTimeToUtcIso('2027-01-09', 10, 0, TZ))
    assert.equal(
      makeupEvents.some((e) => e.category === 'weekend'),
      false
    )
    assert.equal(formatMergeWindowKey(makeup.triggerAt, TZ), '2027-01-08T18:00')
    assert.equal(formatMergeWindowKey('2027-01-08T10:14:59.000Z', TZ), '2027-01-08T18:00')
    assert.equal(formatMergeWindowKey('2027-01-08T10:17:00.000Z', TZ), '2027-01-08T18:15')

    // Case 4: Saturday starts a statutory holiday => suppresses regular weekend greeting.
    const holidaySatCal = new Map<number, HolidayCalendarData>([
      [2027, { year: 2027, days: [{ name: '测试节', date: '2027-01-09', isOffDay: true }] }],
    ])
    const holidaySatEvents = buildCalendarEvents({
      now: new Date('2027-01-08T02:00:00.000Z'),
      timeZone: TZ,
      calendars: holidaySatCal,
    })
    assert.equal(
      holidaySatEvents.some((e) => e.category === 'weekend'),
      false
    )
    assert.equal(
      holidaySatEvents.some((e) => e.category === 'statutory-holiday' && e.title === '测试节'),
      true
    )
  })

  test('rolloverYearlyEvent advances yearly events and maps Feb 29 to Feb 28 in non-leap years', () => {
    const db = createTestDb()
    try {
      const leapEvent = upsertProactiveEvent(db, {
        dedupKey: 'bday:leap:2028-02-29',
        eventKey: 'bday:leap',
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2028-02-28T20:00',
        title: '闰日生日',
        changeSummary: '闰日生日提醒',
        triggerAt: localDateTimeToUtcIso('2028-02-28', 20, 0, TZ),
        expiresAt: localDateTimeToUtcIso('2028-02-29', 18, 0, TZ),
        recurrence: 'yearly',
        targetDate: '2028-02-29',
        sourceTimezone: TZ,
        status: 'sent',
        nowIso: '2028-02-29T12:00:00.000Z',
      }).row

      const next = rolloverYearlyEvent(db, leapEvent, '2028-02-29T12:00:00.000Z', TZ)
      assert.ok(next)
      assert.equal(next.inserted, true)
      assert.equal(next.row.targetDate, '2029-02-28')
      assert.equal(next.row.dedupKey, 'bday:leap:2029-02-28')
      assert.equal(next.row.status, 'pending')
      assert.ok(getProactiveEventByDedupKey(db, 'bday:leap:2029-02-28'))
    } finally {
      db.$client.close()
    }
  })
})
