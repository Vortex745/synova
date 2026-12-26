import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { array, assert as fcAssert, integer, property, stringMatching } from 'fast-check'
import { afterAll, describe, it } from 'vitest'
import {
  MANUAL_COMPRESS_PREFIX,
  TASK_EVENT_ENVELOPE_MARKER,
  TASK_REPORT_PREFIX,
  USER_ENVELOPE_MARKER,
} from '../chat/pi-shared.ts'
import { searchTranscripts } from './transcript-search.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'transcript-search-test-'))
  dirs.push(dir)
  return dir
}

function line(
  role: 'user' | 'assistant' | 'toolResult',
  content: unknown,
  timestamp = '2026-12-01T10:00:00.000Z'
): string {
  return `${JSON.stringify({ type: 'message', timestamp, message: { role, content } })}\n`
}

describe('searchTranscripts', () => {
  it('空查询或缺失目录返回空数组', () => {
    const dir = newAgentDir()
    assert.deepEqual(searchTranscripts(dir, '   '), [])
    assert.deepEqual(searchTranscripts(join(dir, 'missing'), '关键词'), [])
  })

  it('多词查询优先返回全部命中消息，不足 limit 时按命中词数降序补部分命中', () => {
    const dir = newAgentDir()
    const older = join(dir, '2026-11-01T00-00-00Z_old.jsonl')
    const newer = join(dir, '2026-12-10T00-00-00Z_new.jsonl')
    writeFileSync(
      older,
      line('user', '我们决定用 sqlite 存储配置') + line('assistant', '确认采用 sqlite wal 模式并记录'),
      'utf8'
    )
    writeFileSync(newer, line('user', '今天讨论 sqlite 索引优化') + line('user', '另外一个不相关的消息'), 'utf8')
    utimesSync(older, new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:00:00Z'))
    utimesSync(newer, new Date('2026-12-10T00:00:00Z'), new Date('2026-12-10T00:00:00Z'))

    const hits = searchTranscripts(dir, 'sqlite wal', 5)
    assert.equal(hits.length, 3)
    assert.equal(hits[0].date, '2026-11-01')
    assert.equal(hits[0].role, 'assistant')
    assert.ok(hits[0].excerpt.includes('wal'))
    assert.equal(hits[1].date, '2026-12-10')
    assert.equal(hits[2].date, '2026-11-01')
  })

  it('跳过内部前缀与坏 JSON 行，拆壳合并信封中的用户原话，摘录不超过 300 字符', () => {
    const dir = newAgentDir()
    const longMsg = `${'前缀'.repeat(120)}目标令牌ALPHA${'后缀'.repeat(120)}`
    const envelope = [
      TASK_EVENT_ENVELOPE_MARKER,
      `${TASK_REPORT_PREFIX} 隐藏报告 目标令牌ALPHA`,
      USER_ENVELOPE_MARKER,
      `信封用户 ${longMsg}`,
    ].join('\n')
    writeFileSync(
      join(dir, '2026-12-20T01-00-00Z_s1.jsonl'),
      '{broken json line\n' +
        line('user', `${MANUAL_COMPRESS_PREFIX}\n目标令牌ALPHA`) +
        line('user', `${TASK_REPORT_PREFIX} 目标令牌ALPHA`) +
        line('toolResult', '目标令牌ALPHA') +
        line('user', envelope),
      'utf8'
    )
    const hits = searchTranscripts(dir, '目标令牌alpha', 10)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].role, 'user')
    assert.ok(hits[0].excerpt.includes('目标令牌ALPHA'))
    assert.ok(!hits[0].excerpt.includes('隐藏报告'))
    assert.ok(hits[0].excerpt.length <= 300)
  })

  it('limit 钳制在 1..20，且按 mtime 降序扫描百级文件保持高效', () => {
    const dir = newAgentDir()
    for (let i = 0; i < 100; i++) {
      writeFileSync(
        join(dir, `2026-12-01T00-00-00Z_s${String(i).padStart(3, '0')}.jsonl`),
        line('user', i >= 75 ? `命中标记 ${i}` : `无关噪声 ${i}`),
        'utf8'
      )
    }
    const start = performance.now()
    const hits = searchTranscripts(dir, '命中标记', 99)
    const elapsedMs = performance.now() - start
    assert.equal(hits.length, 20)
    assert.equal(searchTranscripts(dir, '命中标记', 0).length, 1)
    assert.ok(elapsedMs < 500, `expected fast pre-filtered scan, took ${elapsedMs.toFixed(1)}ms`)
  })

  it('支持中文连续无空格短语检索与 memory/*.md 专题命中', () => {
    const dir = newAgentDir()
    writeFileSync(
      join(dir, '2026-12-24T00-00-00Z_zh.jsonl'),
      line('assistant', '今天用反证法完整推导了证明根号2是无理数的步骤'),
      'utf8'
    )
    const topicsDir = join(dir, 'memory')
    mkdirSync(topicsDir, { recursive: true })
    writeFileSync(join(topicsDir, 'release-rules.md'), '# 发布规范\n每次发版前必须完成灰度回归验证', 'utf8')

    const zhHits = searchTranscripts(dir, '根号2无理数证明', 5)
    assert.equal(zhHits.length, 1)
    assert.equal(zhHits[0].role, 'assistant')
    assert.ok(zhHits[0].excerpt.includes('证明根号2是无理数'))

    const topicHits = searchTranscripts(dir, '灰度回归验证', 5)
    assert.equal(topicHits.length, 1)
    assert.equal(topicHits[0].role, 'topic')
    assert.equal(topicHits[0].source, 'release-rules.md')
    assert.ok(topicHits[0].excerpt.includes('灰度回归验证'))
  })

  it('属性测试：返回值总数不超钳制上限且摘录长度始终 <= 300', () => {
    fcAssert(
      property(
        array(stringMatching(/^[a-z]{3,8}$/), { minLength: 1, maxLength: 6 }),
        integer({ min: -5, max: 30 }),
        (words, rawLimit) => {
          const dir = newAgentDir()
          writeFileSync(
            join(dir, '2026-12-24T00-00-00Z_p.jsonl'),
            words.map((w, i) => line(i % 2 === 0 ? 'user' : 'assistant', `${w} ${'x'.repeat(200)}`)).join(''),
            'utf8'
          )
          const hits = searchTranscripts(dir, words.join(' '), rawLimit)
          const maxExpected = Math.max(1, Math.min(20, rawLimit))
          assert.ok(hits.length <= maxExpected)
          for (const hit of hits) {
            assert.ok(hit.excerpt.length <= 300)
          }
        }
      ),
      { numRuns: 20 }
    )
  })
})
