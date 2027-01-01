import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, test } from 'vitest'
import {
  extractUserMetaBlocks,
  formatAttachmentBlocks,
  formatTextFileBlocks,
  PROACTIVE_MESSAGE_PROVIDER,
  PROACTIVE_SIGNAL_PREFIX,
  TASK_REPORT_PREFIX,
} from '../chat/pi-shared.ts'
import { createRouter } from '../chat/router.ts'
import { buildEnvContextPayload, replaceEnvContextBlock, wrapUserMessageWithEnvContext } from './env-context.ts'
import type { HolidayCalendarData } from './types.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('env-context', () => {
  test('wraps real user messages with local timestamp and holiday/makeup summary, leaves internal messages untouched', () => {
    const calendars = new Map<number, HolidayCalendarData>([
      [
        2027,
        {
          year: 2027,
          days: [
            { name: '元旦', date: '2027-01-01', isOffDay: true },
            { name: '元旦', date: '2027-01-09', isOffDay: false },
          ],
        },
      ],
    ])

    const holidayPayload = buildEnvContextPayload({
      now: new Date('2027-01-01T12:05:00.000Z'),
      timeZone: 'Asia/Shanghai',
      calendars,
    })
    assert.equal(holidayPayload.sentAt, '2027-01-01T20:05:00+08:00')
    assert.equal(holidayPayload.timezone, 'Asia/Shanghai')
    assert.match(holidayPayload.holidaySummary ?? '', /2027-01-01/)
    assert.match(holidayPayload.holidaySummary ?? '', /周五/)
    assert.match(holidayPayload.holidaySummary ?? '', /元旦（休）/)

    const makeupPayload = buildEnvContextPayload({
      now: new Date('2027-01-09T01:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
      calendars,
    })
    assert.match(makeupPayload.holidaySummary ?? '', /调休补班/)

    const wrapped = wrapUserMessageWithEnvContext('今天安排如何？', {
      now: new Date('2027-01-01T12:05:00.000Z'),
      timeZone: 'Asia/Shanghai',
      calendars,
    })
    const meta = extractUserMetaBlocks(wrapped)
    assert.equal(meta.text, '今天安排如何？')
    assert.equal(meta.envContext?.sentAt, '2027-01-01T20:05:00+08:00')
    assert.equal(meta.envContext?.timezone, 'Asia/Shanghai')

    // Internal and empty strings stay untouched.
    assert.equal(wrapUserMessageWithEnvContext('   '), '   ')
    const taskMsg = `${TASK_REPORT_PREFIX} ok`
    assert.equal(wrapUserMessageWithEnvContext(taskMsg), taskMsg)
    const signalMsg = `${PROACTIVE_SIGNAL_PREFIX} check`
    assert.equal(wrapUserMessageWithEnvContext(signalMsg), signalMsg)
  })

  test('replaceEnvContextBlock refreshes timestamp while preserving skill, pdf, and text-file blocks', () => {
    const oldWrapped = wrapUserMessageWithEnvContext('帮我分析附件', {
      now: new Date('2027-01-01T01:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
    })
    const mixed = [
      '<skill name="alpha" location="C:\\skills\\alpha\\SKILL.md">\nskill body\n</skill>',
      oldWrapped,
    ].join('\n\n')
    const withPdf = formatAttachmentBlocks(
      [{ docId: 'doc-1', fileName: 'report.pdf', pageCount: 3, status: 'ok' }],
      mixed
    )
    const withFile = formatTextFileBlocks(
      [{ id: 'f-1', fileName: 'notes.txt', byteSize: 12, lineCount: 1, content: '<env_context>literal</env_context>' }],
      withPdf
    )

    const refreshed = replaceEnvContextBlock(withFile, {
      now: new Date('2027-01-02T03:04:05.000Z'),
      timeZone: 'Asia/Shanghai',
    })
    const meta = extractUserMetaBlocks(refreshed)
    assert.equal(meta.envContext?.sentAt, '2027-01-02T11:04:05+08:00')
    assert.deepEqual(meta.skills, ['alpha'])
    assert.equal(meta.attachments.length, 1)
    assert.equal(meta.attachments[0]!.docId, 'doc-1')
    assert.equal(meta.textFiles.length, 1)
    assert.equal(meta.textFiles[0]!.content, '<env_context>literal</env_context>')
    assert.equal(meta.text, '帮我分析附件')
  })

  test('router appendProactiveMessage appends independent assistant entry and regenerate calls refreshEnvContext', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-proactive-'))
    dirs.push(dir)
    const chunks: Array<{ messageId: string; delta: string; done: boolean }> = []
    let refreshCount = 0
    const router = await createRouter({
      mode: 'fake',
      cwd: dir,
      agentDir: dir,
      onChunk: (ev) => chunks.push(ev),
      onNotice: () => {},
      refreshEnvContext: (raw) => {
        refreshCount += 1
        return replaceEnvContextBlock(raw, {
          now: new Date('2027-01-02T12:00:00.000Z'),
          timeZone: 'Asia/Shanghai',
        })
      },
    })
    try {
      const m1 = await router.send(
        wrapUserMessageWithEnvContext('第一问', {
          now: new Date('2027-01-01T12:00:00.000Z'),
          timeZone: 'Asia/Shanghai',
        })
      )
      while (!chunks.some((c) => c.messageId === m1 && c.done)) {
        await new Promise((r) => setTimeout(r, 5))
      }

      const appended = router.appendProactiveMessage({
        deliveryId: 'dlv-1',
        eventId: 'ev-1',
        text: '明天是元旦，注意休息。',
        createdAt: '2027-01-01T13:00:00.000Z',
      })
      assert.deepEqual(appended, { appended: true })

      const dup = router.appendProactiveMessage({
        deliveryId: 'dlv-1',
        text: '重复投递',
      })
      assert.deepEqual(dup, { appended: false, reason: 'duplicate' })

      const history = router.getHistory()
      assert.equal(history.length, 3)
      assert.equal(history[2]!.role, 'assistant')
      assert.equal(history[2]!.content, '明天是元旦，注意休息。')
      assert.equal(PROACTIVE_MESSAGE_PROVIDER, 'synova-proactive')

      const regenId = await router.regenerate()
      while (!chunks.some((c) => c.messageId === regenId && c.done)) {
        await new Promise((r) => setTimeout(r, 5))
      }
      assert.equal(refreshCount, 1)

      router.dispose()
      assert.deepEqual(router.appendProactiveMessage({ deliveryId: 'dlv-2', text: 'after dispose' }), {
        appended: false,
        reason: 'disposed',
      })
    } finally {
      router.dispose()
    }
  })
})
