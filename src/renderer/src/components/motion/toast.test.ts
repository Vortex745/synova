import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { dismissToast, resetToastsForTest, toast, updateToast, useToastStore } from './toast.tsx'

const originalWindow = globalThis.window

interface FakeTimers {
  scheduled: Array<{ id: number; ms: number; fn: () => void }>
  cleared: number[]
  fire: (timerId: number) => void
}

function installFakeTimers(): FakeTimers {
  let seq = 0
  const scheduled: Array<{ id: number; ms: number; fn: () => void }> = []
  const cleared: number[] = []
  ;(globalThis as unknown as { window: unknown }).window = {
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++seq
      scheduled.push({ id, ms, fn })
      return id
    },
    clearTimeout: (id: number) => {
      cleared.push(id)
    },
  }
  return {
    scheduled,
    cleared,
    fire: (timerId) => {
      const entry = scheduled.find((item) => item.id === timerId)
      entry?.fn()
    },
  }
}

beforeEach(() => {
  resetToastsForTest()
})

afterEach(() => {
  resetToastsForTest()
  ;(globalThis as unknown as { window: unknown }).window = originalWindow
})

test('status toast keeps one active slot, scales duration by length, and triggers sheen only for success', () => {
  const timers = installFakeTimers()
  const shortId = toast('已复制')
  let active = useToastStore.getState().active
  assert.ok(active && active.kind === 'status')
  assert.equal(active.id, shortId)
  assert.equal(active.durationMs, 3000)
  assert.equal(active.sheenSeq, 1)
  assert.equal(timers.scheduled.at(-1)?.ms, 3000)

  const mediumId = toast('这是一条中等长度的状态提示消息，延长停留时间')
  active = useToastStore.getState().active
  assert.ok(active && active.kind === 'status')
  assert.equal(active.id, mediumId)
  assert.ok(active.durationMs > 3000 && active.durationMs < 5000)
  assert.equal(timers.cleared.includes(1), true, 'replacing active toast clears the old timer')

  const longId = toast('这是一条非常长的状态提示消息，包含足够多的字符以验证停留时长会封顶在五秒整')
  active = useToastStore.getState().active
  assert.ok(active && active.kind === 'status')
  assert.equal(active.id, longId)
  assert.equal(active.durationMs, 5000)

  toast('复制失败', { kind: 'status', tone: 'error' })
  active = useToastStore.getState().active
  assert.ok(active && active.kind === 'status')
  assert.equal(active.tone, 'error')
  assert.equal(active.sheenSeq, 0, 'error status toast does not trigger done sheen')
})

test('action toast enforces >=5s without initial sheen and morphs in place after undo', () => {
  const timers = installFakeTimers()
  const id = toast('已删除会话', {
    kind: 'action',
    durationMs: 2000,
    action: { label: '撤销', closeOnClick: false, onClick: () => {} },
  })
  let active = useToastStore.getState().active
  assert.ok(active && active.kind === 'action')
  assert.equal(active.durationMs, 5000)
  assert.equal(active.sheenSeq, 0, 'pending action toast enters without sheen')
  assert.equal(active.revision, 0)

  updateToast(id, '已恢复会话', { kind: 'status', tone: 'success', durationMs: 1500, sheen: true })
  active = useToastStore.getState().active
  assert.ok(active && active.kind === 'status')
  assert.equal(active.id, id)
  assert.equal(active.revision, 1, 'morphing kind increments revision')
  assert.equal(active.sheenSeq, 1, 'undo completion triggers sheen once')
  assert.equal(timers.scheduled.at(-1)?.ms, 1500)

  timers.fire(timers.scheduled.at(-1)!.id)
  assert.equal(useToastStore.getState().active, null)
})

test('progress toast stays until updated to result without timer, then schedules dismiss', () => {
  const timers = installFakeTimers()
  const id = toast('正在导入 spec.pdf · 解析中', { kind: 'progress' })
  let active = useToastStore.getState().active
  assert.ok(active && active.kind === 'progress')
  assert.equal(timers.scheduled.length, 0, 'progress toast never auto-dismisses while running')

  updateToast(id, '正在导入 spec.pdf · 识别中 2/5', { kind: 'progress' })
  active = useToastStore.getState().active
  assert.ok(active && active.kind === 'progress')
  assert.equal(active.revision, 0, 'progress text updates stay in place without morphing revision')
  assert.equal(active.message, '正在导入 spec.pdf · 识别中 2/5')

  updateToast(id, '已导入知识库：spec.pdf', {
    kind: 'result',
    tone: 'success',
    durationMs: 4000,
    action: { label: '查看', onClick: () => {} },
  })
  active = useToastStore.getState().active
  assert.ok(active && active.kind === 'result')
  assert.equal(active.id, id)
  assert.equal(active.revision, 1)
  assert.equal(active.sheenSeq, 1)
  assert.equal(timers.scheduled.at(-1)?.ms, 4000)

  dismissToast(id + 99)
  assert.ok(useToastStore.getState().active, 'stale id cannot dismiss current toast')
  dismissToast(id)
  assert.equal(useToastStore.getState().active, null)
})
