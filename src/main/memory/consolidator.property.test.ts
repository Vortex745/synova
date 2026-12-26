import assert from 'node:assert/strict'
import { asyncProperty, property, array, string, stringMatching, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MEMORY_FILE_NAME,
  hasNewContent,
  readMemoryMeta,
  runConsolidation,
  snapshotSessions,
  type MemoryChatClient,
} from './consolidator.ts'
import {
  MANUAL_COMPRESS_PREFIX,
  TASK_EVENT_ENVELOPE_MARKER,
  TASK_REPORT_PREFIX,
  USER_ENVELOPE_MARKER,
  unwrapUserMessageTexts,
} from '../chat/pi-shared.ts'

// 已修 bug 的回归属性（2026-11-08）：jsonl 按字节偏移增量续读，MEMORY.md 被删必须全量重读。
// 不变量：
// 1) 整理成功后，每个会话的偏移恒等于文件字节数（不回过、不超尾）；
// 2) 没有新增内容时不再调用模型（零 LLM 成本）；
// 3) 增量轮次的摘录只含新内容，不重复旧内容；
// 4) MEMORY.md 缺失时偏移归零，下一轮摘录回到全量。

interface CapturedCall {
  text: string
}

function fakeClient(calls: CapturedCall[]): MemoryChatClient {
  return {
    async chatComplete(req) {
      calls.push({
        text: req.messages
          .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
          .join('\n'),
      })
      return '## 核心记录\n- 属性测试用户'
    },
  }
}

function line(role: 'user' | 'assistant', text: string): string {
  return `${JSON.stringify({ type: 'message', message: { role, content: text } })}\n`
}

function sizes(dir: string): Record<string, number> {
  const snapshot = snapshotSessions(dir)
  for (const [name, size] of Object.entries(snapshot)) {
    assert.equal(statSync(join(dir, name)).size, size)
  }
  return snapshot
}

test('增量整理：偏移单调到 EOF、空转不调模型、旧内容不重读、MEMORY.md 删除后全量重读', async () => {
  await fcAssert(
    asyncProperty(
      array(stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 4 }),
      array(stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 4 }),
      stringMatching(/^[a-z0-9]{1,8}$/),
      async (firstTokens, appendedTokens, laterToken) => {
        const dir = mkdtempSync(join(tmpdir(), 'memory-prop-'))
        try {
          for (let i = 0; i < firstTokens.length; i++) {
            const name = i % 2 === 0 ? 'a.jsonl' : 'b.jsonl'
            appendFileSync(join(dir, name), line('user', `旧-${firstTokens[i]}-${i}`), 'utf8')
          }
          const calls: CapturedCall[] = []
          const client = fakeClient(calls)

          const first = await runConsolidation({ agentDir: dir, client, model: 'fake' })
          assert.equal(first.kind, 'ok')
          assert.ok(existsSync(join(dir, MEMORY_FILE_NAME)))
          const metaAfterFirst = readMemoryMeta(dir)
          for (const [name, size] of Object.entries(sizes(dir))) {
            assert.equal(metaAfterFirst.offsets[name], size, '偏移必须推进到 EOF')
          }
          for (const token of firstTokens) {
            assert.ok(calls[0]!.text.includes(token), '首次必须读到全部旧内容')
          }

          assert.equal(hasNewContent(dir), false, '没有新增时不应认为有新内容')
          const second = await runConsolidation({ agentDir: dir, client, model: 'fake' })
          assert.equal(second.kind, 'no-change')
          assert.equal(calls.length, 1, '空转不得调用模型')

          appendFileSync(
            join(dir, 'a.jsonl'),
            appendedTokens.map((token) => line('user', `新-${token}`)).join(''),
            'utf8'
          )
          assert.equal(hasNewContent(dir), true)
          const third = await runConsolidation({ agentDir: dir, client, model: 'fake' })
          assert.equal(third.kind, 'ok')
          assert.equal(calls.length, 2)
          for (const token of appendedTokens) assert.ok(calls[1]!.text.includes(`新-${token}`))
          for (const token of firstTokens) {
            assert.equal(calls[1]!.text.includes(`旧-${token}-`), false, '增量轮次不得重读旧内容')
          }

          appendFileSync(join(dir, 'b.jsonl'), line('assistant', `追加-${laterToken}`), 'utf8')
          rmSync(join(dir, MEMORY_FILE_NAME))
          assert.equal(hasNewContent(dir), true, 'MEMORY.md 被删必须触发全量重读')
          const fourth = await runConsolidation({ agentDir: dir, client, model: 'fake' })
          assert.equal(fourth.kind, 'ok')
          assert.equal(calls.length, 3)
          for (const token of firstTokens) assert.ok(calls[2]!.text.includes(token), '删除后必须全量回读旧会话')
          assert.ok(calls[2]!.text.includes(laterToken))

          const finalMeta = readMemoryMeta(dir)
          const finalSizes = sizes(dir)
          for (const [name, size] of Object.entries(finalSizes)) {
            assert.equal(finalMeta.offsets[name], size)
          }
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    ),
    { numRuns: 20 }
  )
})

test('坏 meta 只多读不漏读：非法偏移按 0 处理', () => {
  fcAssert(
    property(
      string({ maxLength: 50 }).map((s) => s.replace(/[{}"]/g, '')),
      (noise) => {
        const dir = mkdtempSync(join(tmpdir(), 'memory-meta-'))
        try {
          writeFileSync(join(dir, 'a.jsonl'), line('user', '内容'), 'utf8')
          writeFileSync(
            join(dir, 'memory.meta.json'),
            JSON.stringify({ offsets: { 'a.jsonl': 99999, 'b.jsonl': -1 }, updatedAt: noise }),
            'utf8'
          )
          const meta = readMemoryMeta(dir)
          assert.equal(meta.offsets['b.jsonl'], undefined, '负数偏移必须丢弃')
          assert.equal(hasNewContent(dir), true, '偏移大于文件时必须重读')
          assert.equal(readFileSync(join(dir, 'a.jsonl'), 'utf8').length > 0, true)
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    ),
    { numRuns: 30 }
  )
})

test('合并信封拆壳零丢失用户原话且零泄露内部协议前缀', () => {
  fcAssert(
    property(
      array(stringMatching(/^[a-zA-Z0-9\u4e00-\u9fa5]{1,12}$/), { minLength: 1, maxLength: 5 }),
      array(stringMatching(/^[a-zA-Z0-9]{1,12}$/), { minLength: 1, maxLength: 4 }),
      (realTexts, taskTexts) => {
        const blocks = [
          ...taskTexts.map((t) => `${TASK_EVENT_ENVELOPE_MARKER}\n${TASK_REPORT_PREFIX} ${t}`),
          ...realTexts.map((t) => `${USER_ENVELOPE_MARKER}\n${t}`),
          `${USER_ENVELOPE_MARKER}\n${MANUAL_COMPRESS_PREFIX}\n内部压缩`,
        ]
        const unwrapped = unwrapUserMessageTexts(blocks.join('\n'))
        assert.deepEqual(unwrapped, realTexts)
        for (const item of unwrapped) {
          assert.ok(!item.startsWith(TASK_REPORT_PREFIX))
          assert.ok(!item.startsWith(TASK_EVENT_ENVELOPE_MARKER))
          assert.ok(!item.startsWith(MANUAL_COMPRESS_PREFIX))
          assert.ok(!item.startsWith(USER_ENVELOPE_MARKER))
        }
      }
    ),
    { numRuns: 50 }
  )
})
