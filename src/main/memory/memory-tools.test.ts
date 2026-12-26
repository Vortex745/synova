import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import type { ChatChunkEvent } from '../../shared/protocol.ts'
import { createRouter } from '../chat/router.ts'
import { MEMORY_FILE_NAME, readTopic } from './store.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-tools-test-'))
  dirs.push(dir)
  return dir
}

function untilDone(chunks: ChatChunkEvent[], messageId: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (chunks.some((c) => c.messageId === messageId && c.done)) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
}

function replyOf(chunks: ChatChunkEvent[], messageId: string): string {
  return chunks
    .filter((c) => c.messageId === messageId)
    .map((c) => c.delta)
    .join('')
}

describe('router memory tools closed loop (fake mode)', () => {
  it('memory_write 落盘后新会话立即可见并可 memory_read，search_transcripts 可召回历史原话，onTurnSettled 仅在空闲触发', async () => {
    const dir = newAgentDir()
    const chunks1: ChatChunkEvent[] = []
    let changedCount = 0
    let settledCount = 0

    const r1 = await createRouter({
      mode: 'fake',
      cwd: dir,
      agentDir: dir,
      sessionDir: dir,
      newSession: true,
      fakeStreamDelayMs: 20,
      onChunk: (e) => chunks1.push(e),
      onNotice: () => {},
      onMemoryChanged: () => {
        changedCount += 1
      },
      onTurnSettled: () => {
        settledCount += 1
      },
    })

    const m1 = await r1.send('历史暗语：深蓝海豚42')
    const m2 = await r1.send('记忆写入 release-rules: # 发布规范\n每次发版必须通过 smoke test')
    await untilDone(chunks1, m1)
    await untilDone(chunks1, m2)

    assert.equal(changedCount, 1)
    assert.equal(settledCount, 1, 'busy queued turns must fire onTurnSettled only once when truly idle')
    assert.ok(readTopic(dir, 'release-rules').includes('smoke test'))
    assert.ok(readFileSync(join(dir, MEMORY_FILE_NAME), 'utf8').includes('memory/release-rules.md'))
    r1.dispose()

    const chunks2: ChatChunkEvent[] = []
    const r2 = await createRouter({
      mode: 'fake',
      cwd: dir,
      agentDir: dir,
      sessionDir: dir,
      newSession: true,
      onChunk: (e) => chunks2.push(e),
      onNotice: () => {},
    })
    const prompt2 = r2.getSystemPrompt()
    assert.ok(prompt2.includes('<long_term_memory>'))
    assert.ok(prompt2.includes('memory/release-rules.md'))
    assert.ok(prompt2.includes('仅作历史参考'))
    assert.ok(prompt2.includes('仅在用户明确要求'))
    assert.ok(!prompt2.includes('直接遵守'), 'long-term memory must never instruct the model to obey unconditionally')
    assert.ok(!prompt2.includes('MEMORY.md">'), 'MEMORY.md must never be wrapped inside <project_instructions>')
    assert.ok(prompt2.includes('memory_write'))
    assert.ok(prompt2.includes('memory_read'))
    assert.ok(prompt2.includes('search_transcripts'))

    const readTopicId = await r2.send('记忆读取 release-rules')
    await untilDone(chunks2, readTopicId)
    assert.ok(replyOf(chunks2, readTopicId).includes('smoke test'))

    const readOverviewId = await r2.send('记忆读取')
    await untilDone(chunks2, readOverviewId)
    assert.ok(replyOf(chunks2, readOverviewId).includes('memory/release-rules.md'))

    const searchId = await r2.send('历史检索 深蓝海豚42')
    await untilDone(chunks2, searchId)
    assert.ok(replyOf(chunks2, searchId).includes('深蓝海豚42'))

    r2.dispose()
  })
})
