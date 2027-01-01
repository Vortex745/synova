import assert from 'node:assert/strict'
import fc from 'fast-check'
import { describe, test } from 'vitest'
import {
  AUTOMATION_INTERVAL_MAX_MINUTES,
  AUTOMATION_INTERVAL_MIN_MINUTES,
  type AutomationSchedule,
} from '../../shared/protocol.ts'
import { computeNextRunAt, parseCronExpression, validateSchedule } from './schedule.ts'

function localMs(year: number, month1: number, day: number, hour: number, minute: number, second = 0): number {
  const date = new Date(0)
  date.setFullYear(year, month1 - 1, day)
  date.setHours(hour, minute, second, 0)
  return date.getTime()
}

function localParts(ms: number) {
  const d = new Date(ms)
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    weekday: d.getDay(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
  }
}

describe('parseCronExpression', () => {
  test('parses wildcards, steps, ranges, stepped ranges, lists, and day 7 as Sunday', () => {
    const parsed = parseCronExpression('*/15 9-17 1,15 1-12/3 1-5,7')
    assert.equal(parsed.ok, true)
    assert.equal(parsed.value.minutes[0], true)
    assert.equal(parsed.value.minutes[15], true)
    assert.equal(parsed.value.minutes[30], true)
    assert.equal(parsed.value.minutes[45], true)
    assert.equal(parsed.value.minutes[10], false)

    assert.equal(parsed.value.hours[9], true)
    assert.equal(parsed.value.hours[17], true)
    assert.equal(parsed.value.hours[8], false)
    assert.equal(parsed.value.hours[18], false)

    assert.equal(parsed.value.daysOfMonth[1], true)
    assert.equal(parsed.value.daysOfMonth[15], true)
    assert.equal(parsed.value.daysOfMonth[2], false)

    assert.equal(parsed.value.months[1], true)
    assert.equal(parsed.value.months[4], true)
    assert.equal(parsed.value.months[7], true)
    assert.equal(parsed.value.months[10], true)
    assert.equal(parsed.value.months[2], false)

    assert.equal(parsed.value.daysOfWeek[0], true)
    assert.equal(parsed.value.daysOfWeek[1], true)
    assert.equal(parsed.value.daysOfWeek[5], true)
    assert.equal(parsed.value.daysOfWeek[6], false)
    assert.equal(parsed.value.domWildcard, false)
    assert.equal(parsed.value.dowWildcard, false)
  })

  test('rejects invalid expressions', () => {
    const invalid = [
      '',
      '   ',
      '* * * *',
      '* * * * * *',
      '*/0 * * * *',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * 32 * *',
      '* * * 0 *',
      '* * * 13 *',
      '* * * * 8',
      '5-2 * * * *',
      '5/2 * * * *',
      '1,,2 * * * *',
      'MON * * * *',
      '0-59/abc * * * *',
      '1-2-3 * * * *',
    ]
    for (const expr of invalid) {
      const result = parseCronExpression(expr)
      assert.equal(result.ok, false, `expected "${expr}" to fail`)
    }
  })
})

describe('validateSchedule', () => {
  test('validates bounds for all schedule kinds', () => {
    assert.equal(validateSchedule({ kind: 'interval', everyMinutes: AUTOMATION_INTERVAL_MIN_MINUTES }).ok, true)
    assert.equal(validateSchedule({ kind: 'interval', everyMinutes: AUTOMATION_INTERVAL_MAX_MINUTES }).ok, true)
    assert.equal(validateSchedule({ kind: 'interval', everyMinutes: AUTOMATION_INTERVAL_MIN_MINUTES - 1 }).ok, false)
    assert.equal(validateSchedule({ kind: 'interval', everyMinutes: AUTOMATION_INTERVAL_MAX_MINUTES + 1 }).ok, false)
    assert.equal(validateSchedule({ kind: 'interval', everyMinutes: 5.5 }).ok, false)

    assert.equal(validateSchedule({ kind: 'daily', hour: 23, minute: 59 }).ok, true)
    assert.equal(validateSchedule({ kind: 'daily', hour: 24, minute: 0 }).ok, false)

    assert.equal(validateSchedule({ kind: 'weekly', weekdays: [0, 6], hour: 9, minute: 0 }).ok, true)
    assert.equal(validateSchedule({ kind: 'weekly', weekdays: [], hour: 9, minute: 0 }).ok, false)
    assert.equal(validateSchedule({ kind: 'weekly', weekdays: [7], hour: 9, minute: 0 }).ok, false)

    assert.equal(validateSchedule({ kind: 'monthly', dayOfMonth: 31, hour: 8, minute: 30 }).ok, true)
    assert.equal(validateSchedule({ kind: 'monthly', dayOfMonth: 0, hour: 8, minute: 30 }).ok, false)
    assert.equal(validateSchedule({ kind: 'monthly', dayOfMonth: 32, hour: 8, minute: 30 }).ok, false)

    assert.equal(validateSchedule({ kind: 'cron', expression: '0 9 * * 1-5' }).ok, true)
    assert.equal(validateSchedule({ kind: 'cron', expression: '*/0 * * * *' }).ok, false)
  })
})

describe('computeNextRunAt', () => {
  test('interval advances strictly by everyMinutes * 60_000', () => {
    const base = localMs(2026, 6, 15, 10, 12, 34)
    assert.equal(computeNextRunAt({ kind: 'interval', everyMinutes: 15 }, base), base + 15 * 60_000)
    assert.equal(computeNextRunAt({ kind: 'interval', everyMinutes: 4 }, base), null)
    assert.equal(computeNextRunAt({ kind: 'interval', everyMinutes: 15 }, Number.NaN), null)
  })

  test('daily picks same day if ahead, next day if equal or passed', () => {
    const before = localMs(2026, 6, 15, 8, 59, 59)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'daily', hour: 9, minute: 0 }, before)!), {
      year: 2026,
      month: 6,
      day: 15,
      weekday: 1,
      hour: 9,
      minute: 0,
      second: 0,
    })

    const exact = localMs(2026, 6, 15, 9, 0, 0)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'daily', hour: 9, minute: 0 }, exact)!), {
      year: 2026,
      month: 6,
      day: 16,
      weekday: 2,
      hour: 9,
      minute: 0,
      second: 0,
    })
  })

  test('weekly picks earliest matching weekday strictly after base', () => {
    // 2026-06-15 is Monday (1)
    const afterMondayRun = localMs(2026, 6, 15, 9, 0, 0)
    assert.deepEqual(
      localParts(computeNextRunAt({ kind: 'weekly', weekdays: [1, 3, 5], hour: 9, minute: 0 }, afterMondayRun)!),
      { year: 2026, month: 6, day: 17, weekday: 3, hour: 9, minute: 0, second: 0 }
    )

    const saturday = localMs(2026, 6, 20, 12, 0, 0)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'weekly', weekdays: [0], hour: 10, minute: 30 }, saturday)!), {
      year: 2026,
      month: 6,
      day: 21,
      weekday: 0,
      hour: 10,
      minute: 30,
      second: 0,
    })
  })

  test('monthly clamps day 31 to Feb 28 (common year), Feb 29 (leap year), and Apr 30', () => {
    const beforeLeapFeb = localMs(2024, 2, 1, 0, 0)
    assert.deepEqual(
      localParts(computeNextRunAt({ kind: 'monthly', dayOfMonth: 31, hour: 9, minute: 0 }, beforeLeapFeb)!),
      { year: 2024, month: 2, day: 29, weekday: 4, hour: 9, minute: 0, second: 0 }
    )

    const beforeCommonFeb = localMs(2025, 2, 1, 0, 0)
    assert.deepEqual(
      localParts(computeNextRunAt({ kind: 'monthly', dayOfMonth: 31, hour: 9, minute: 0 }, beforeCommonFeb)!),
      { year: 2025, month: 2, day: 28, weekday: 5, hour: 9, minute: 0, second: 0 }
    )

    const beforeApr = localMs(2026, 4, 15, 0, 0)
    assert.deepEqual(
      localParts(computeNextRunAt({ kind: 'monthly', dayOfMonth: 31, hour: 18, minute: 15 }, beforeApr)!),
      { year: 2026, month: 4, day: 30, weekday: 4, hour: 18, minute: 15, second: 0 }
    )
  })

  test('cron handles steps, year rollover, day 7 Sunday, and dom/dow OR semantics', () => {
    const quarterBase = localMs(2026, 6, 15, 10, 14, 59)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'cron', expression: '*/15 * * * *' }, quarterBase)!), {
      year: 2026,
      month: 6,
      day: 15,
      weekday: 1,
      hour: 10,
      minute: 15,
      second: 0,
    })

    // Year rollover
    const newYearsEve = localMs(2026, 12, 31, 23, 59, 0)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'cron', expression: '0 0 1 1 *' }, newYearsEve)!), {
      year: 2027,
      month: 1,
      day: 1,
      weekday: 5,
      hour: 0,
      minute: 0,
      second: 0,
    })

    // Day 7 maps to Sunday (2026-06-21 is Sunday)
    const friday = localMs(2026, 6, 19, 12, 0, 0)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'cron', expression: '30 8 * * 7' }, friday)!), {
      year: 2026,
      month: 6,
      day: 21,
      weekday: 0,
      hour: 8,
      minute: 30,
      second: 0,
    })

    // Both dom and dow restricted -> match if EITHER matches
    // 2026-06-15 is Monday (dow=1, dom=15). Next day matching dom=20 OR dow=3 (Wed) is Wed 2026-06-17.
    const mondayAfter = localMs(2026, 6, 15, 10, 0, 0)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'cron', expression: '0 9 20 * 3' }, mondayAfter)!), {
      year: 2026,
      month: 6,
      day: 17,
      weekday: 3,
      hour: 9,
      minute: 0,
      second: 0,
    })

    // Next day matching dom=18 OR dow=5 (Fri 19) is dom=18 (Thu).
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'cron', expression: '0 9 18 * 5' }, mondayAfter)!), {
      year: 2026,
      month: 6,
      day: 18,
      weekday: 4,
      hour: 9,
      minute: 0,
      second: 0,
    })

    // Leap year search (2025 -> 2028) completes quickly and hits Feb 29 2028
    const from2025 = localMs(2025, 3, 1, 0, 0, 0)
    assert.deepEqual(localParts(computeNextRunAt({ kind: 'cron', expression: '0 12 29 2 *' }, from2025)!), {
      year: 2028,
      month: 2,
      day: 29,
      weekday: 2,
      hour: 12,
      minute: 0,
      second: 0,
    })

    // Unreachable date returns null without looping forever
    assert.equal(computeNextRunAt({ kind: 'cron', expression: '0 0 31 2 *' }, from2025), null)
  })

  test('property: computeNextRunAt returns strictly greater timestamp for all valid schedules', () => {
    const baseMsArb = fc.integer({ min: localMs(2020, 1, 1, 0, 0), max: localMs(2035, 12, 31, 23, 59) })
    const hourArb = fc.integer({ min: 0, max: 23 })
    const minuteArb = fc.integer({ min: 0, max: 59 })
    const intervalArb = fc.record({
      kind: fc.constant('interval' as const),
      everyMinutes: fc.integer({ min: AUTOMATION_INTERVAL_MIN_MINUTES, max: AUTOMATION_INTERVAL_MAX_MINUTES }),
    })
    const dailyArb = fc.record({
      kind: fc.constant('daily' as const),
      hour: hourArb,
      minute: minuteArb,
    })
    const weeklyArb = fc.record({
      kind: fc.constant('weekly' as const),
      weekdays: fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 7 }),
      hour: hourArb,
      minute: minuteArb,
    })
    const monthlyArb = fc.record({
      kind: fc.constant('monthly' as const),
      dayOfMonth: fc.integer({ min: 1, max: 31 }),
      hour: hourArb,
      minute: minuteArb,
    })
    const cronArb = fc
      .tuple(minuteArb, hourArb, fc.integer({ min: 1, max: 28 }), fc.integer({ min: 1, max: 12 }))
      .map(([min, hr, dom, mon]): AutomationSchedule => ({
        kind: 'cron',
        expression: `${min} ${hr} ${dom} ${mon} *`,
      }))
    const scheduleArb: fc.Arbitrary<AutomationSchedule> = fc.oneof(
      intervalArb,
      dailyArb,
      weeklyArb,
      monthlyArb,
      cronArb
    )

    fc.assert(
      fc.property(scheduleArb, baseMsArb, (schedule, afterMs) => {
        const next = computeNextRunAt(schedule, afterMs)
        assert.notEqual(next, null)
        assert.ok(next! > afterMs, `expected ${next} > ${afterMs} for ${JSON.stringify(schedule)}`)
      }),
      { numRuns: 300 }
    )
  })
})
