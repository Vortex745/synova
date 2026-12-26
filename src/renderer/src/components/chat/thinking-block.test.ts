import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { formatThinkingSummary } from './thinking-block.tsx'

describe('formatThinkingSummary', () => {
  test('falls back to 已完成思考 when duration is missing, invalid, or under 1 second', () => {
    assert.equal(formatThinkingSummary(undefined), '已完成思考')
    assert.equal(formatThinkingSummary(-100), '已完成思考')
    assert.equal(formatThinkingSummary(Number.NaN), '已完成思考')
    assert.equal(formatThinkingSummary(0), '已完成思考')
    assert.equal(formatThinkingSummary(499), '已完成思考')
  })

  test('formats seconds and minutes with non-breaking spacing pairs', () => {
    assert.match(formatThinkingSummary(500), /^已思考\s+1\s+秒$/)
    assert.match(formatThinkingSummary(3400), /^已思考\s+3\s+秒$/)
    assert.match(formatThinkingSummary(59_400), /^已思考\s+59\s+秒$/)
    assert.match(formatThinkingSummary(60_000), /^已思考\s+1\s+分$/)
    assert.match(formatThinkingSummary(65_000), /^已思考\s+1\s+分\s+5\s+秒$/)
  })
})
