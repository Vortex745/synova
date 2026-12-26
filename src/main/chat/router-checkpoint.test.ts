import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import type { ChatCheckpointEvent, ChatChunkEvent, ChatNoticeEvent } from '../../shared/protocol.ts'
import { createRouter, type Router } from './router.ts'

function pollUntil(desc: string, probe: () => boolean, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const check = (): void => {
      if (probe()) resolve()
      else if (Date.now() - startedAt > timeoutMs) reject(new Error(`等待超时（${desc}）`))
      else setTimeout(check, 5)
    }
    check()
  })
}

async function openHarness(options: { root: string; sessionDir: string; delayMs?: number }): Promise<{
  router: Router
  chunks: ChatChunkEvent[]
  notices: ChatNoticeEvent[]
  checkpoints: ChatCheckpointEvent[]
}> {
  const chunks: ChatChunkEvent[] = []
  const notices: ChatNoticeEvent[] = []
  const checkpoints: ChatCheckpointEvent[] = []
  const router = await createRouter({
    mode: 'fake',
    cwd: options.root,
    agentDir: join(options.root, 'agent'),
    sessionDir: options.sessionDir,
    fakeStreamDelayMs: options.delayMs ?? 0,
    onChunk: (event) => chunks.push(event),
    onNotice: (event) => notices.push(event),
    onCheckpoint: (event) => checkpoints.push(event),
  })
  return { router, chunks, notices, checkpoints }
}

test('Router stopRun mid-stream saves pause checkpoint, survives restart, and resumeCheckpoint continues cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'router-cp-resume-'))
  const sessionDir = join(root, 'sessions')
  try {
    const first = await openHarness({ root, sessionDir, delayMs: 40 })
    const m1 = await first.router.send('请介绍一段长文本用于验证中途暂停与续写功能')
    // 等至少收到两个正文 delta 后再停，触发「带半截正文」分支
    await pollUntil(
      'first stream emits partial deltas',
      () => first.chunks.filter((c) => c.messageId === m1).length >= 2
    )
    await first.router.stopRun()
    await pollUntil('checkpoint settled', () => first.router.isIdle() && first.router.getCheckpoint() !== null)

    const cp = first.router.getCheckpoint()
    assert.ok(cp, 'pause checkpoint exists while idle')
    assert.equal(cp.stoppedDuring, 'stream')
    assert.ok(cp.partialChars > 0, `expected partialChars > 0, got ${cp.partialChars}`)
    assert.equal(first.checkpoints.at(-1)?.checkpoint?.entryId, cp.entryId)
    first.router.dispose()

    // 重启打开同一会话：暂停存档与被中止消息的 stopReason 仍完整保留
    const reopened = await openHarness({ root, sessionDir, delayMs: 0 })
    assert.equal(reopened.router.getCheckpoint()?.entryId, cp.entryId)
    const historyBefore = reopened.router.getHistory()
    assert.equal(historyBefore.at(-1)?.role, 'assistant')
    assert.equal(historyBefore.at(-1)?.stopReason, 'aborted')

    // 点击继续：发送隐藏 [RESUME-CHECKPOINT] 指令，完成后清除存档且不泄露内部指令进 UI 历史
    const resumeId = await reopened.router.resumeCheckpoint()
    await pollUntil('resume done', () => reopened.chunks.some((c) => c.messageId === resumeId && c.done))
    const reply = reopened.chunks
      .filter((c) => c.messageId === resumeId)
      .map((c) => c.delta)
      .join('')
    assert.ok(reply.includes('续写完成'), `expected resume reply, got: ${reply}`)
    assert.equal(reopened.router.getCheckpoint(), null)
    const historyAfter = reopened.router.getHistory()
    assert.ok(
      historyAfter.every((m) => !m.content.includes('[RESUME-CHECKPOINT]')),
      'internal resume prefix must stay out of history'
    )
    reopened.router.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Router stopRun before first token resumes via resend_last_user without duplicate user turns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'router-cp-empty-'))
  const sessionDir = join(root, 'sessions')
  try {
    const h = await openHarness({ root, sessionDir, delayMs: 600 })
    const m1 = await h.router.send('首字前中断探针')
    await pollUntil('llm call started', () => h.router.getLLMCallCount() >= 1)
    await h.router.stopRun()
    await pollUntil('settled after empty abort', () => h.router.isIdle() && h.router.getCheckpoint() !== null)
    assert.equal(h.router.getCheckpoint()?.partialChars, 0)
    assert.ok(h.chunks.some((c) => c.messageId === m1 && c.done && c.stopReason === 'aborted'))
    h.router.dispose()

    // 换无延迟实例恢复并续跑：省略空 aborted assistant，走 resend_last_user，上下文仅留一条 user
    const resumed = await openHarness({ root, sessionDir, delayMs: 0 })
    const m2 = await resumed.router.resumeCheckpoint()
    await pollUntil('resend done', () => resumed.chunks.some((c) => c.messageId === m2 && c.done))
    const reply = resumed.chunks
      .filter((c) => c.messageId === m2)
      .map((c) => c.delta)
      .join('')
    assert.equal(reply, 'OK: 首字前中断探针')
    const userMessages = resumed.router.getHistory().filter((m) => m.role === 'user')
    assert.equal(userMessages.length, 1, 'no duplicate user message after resend_last_user')
    resumed.router.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Router rollbackCheckpoint restores draft and persists rollback across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'router-cp-rollback-'))
  const sessionDir = join(root, 'sessions')
  try {
    const first = await openHarness({ root, sessionDir, delayMs: 0 })
    const m1 = await first.router.send('保留的第一轮')
    await pollUntil('turn 1 done', () => first.chunks.some((c) => c.messageId === m1 && c.done))
    first.router.dispose()

    const second = await openHarness({ root, sessionDir, delayMs: 500 })
    await second.router.send('要回退的第二轮')
    await pollUntil('turn 2 started', () => second.router.getLLMCallCount() >= 1)
    await second.router.stopRun()
    await pollUntil('turn 2 checkpoint ready', () => second.router.isIdle() && second.router.getCheckpoint() !== null)

    const { restoredDraft } = second.router.rollbackCheckpoint()
    assert.equal(restoredDraft, '要回退的第二轮')
    assert.equal(second.router.getCheckpoint(), null)
    assert.deepEqual(
      second.router.getHistory().map((m) => m.content),
      ['保留的第一轮', 'OK: 保留的第一轮']
    )
    second.router.dispose()

    // 重启后仍停在回退后的 2 条历史，被回退回合不复活
    const reopened = await openHarness({ root, sessionDir, delayMs: 0 })
    assert.equal(reopened.router.getCheckpoint(), null)
    assert.deepEqual(
      reopened.router.getHistory().map((m) => m.content),
      ['保留的第一轮', 'OK: 保留的第一轮']
    )
    reopened.router.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
