import assert from 'node:assert/strict'
import {
  property,
  array,
  tuple,
  record,
  oneof,
  constant,
  constantFrom,
  integer,
  string,
  boolean,
  uniqueArray,
  assert as fcAssert,
  type Arbitrary,
} from 'fast-check'
import { test } from 'vitest'
import { useChatStore, selectStreamingActive } from './chat-store.ts'

type ChatState = ReturnType<typeof useChatStore.getState>

// 不变量：时间线 refs 是结构骨架，内容平面是真相。任意事件交错后必须满足：
// 1) refs 不重复，且每条 ref 都能在对应平面找到内容（无悬空）；
// 2) 每个平面条目都有且只有一条 ref（无孤儿）；
// 3) 思考行与工具行排在所属 assistant 消息之前（思考行还排在同回合工具行之前）；
// 4) selectStreamingActive 等价于「存在流式消息或进行中的工具/思考行」；
// 5) deleteMessage / dropLastAssistantTurn 只删目标及其 ${id}: 前缀行，不误伤他人。

function reset(): void {
  useChatStore.setState({
    timelineRefs: [],
    messagesById: {},
    toolLinesByKey: {},
    taskLinesById: {},
    compactionsBySeq: {},
    activityByTaskId: {},
    thinkingByKey: {},
    uiBlocksByKey: {},
    uiBlocksEnabled: true,
    thinkingTier: 'high',
    availableTiers: ['low', 'high', 'max'],
    awaitingReply: false,
    notice: null,
  })
}

function refIdentity(ref: ChatState['timelineRefs'][number]): string {
  if (ref.kind === 'message') return `message:${ref.id}`
  if (ref.kind === 'task') return `task:${ref.taskId}`
  if (ref.kind === 'compaction') return `compaction:${ref.seq}`
  return `${ref.kind}:${ref.key}`
}

function assertInvariants(context: string): true {
  const state = useChatStore.getState()
  const seen = new Set<string>()
  for (const ref of state.timelineRefs) {
    const identity = refIdentity(ref)
    assert.equal(seen.has(identity), false, `${context}: 重复 ref ${identity}`)
    seen.add(identity)
    if (ref.kind === 'message') assert.ok(state.messagesById[ref.id], `${context}: 悬空 message ref ${ref.id}`)
    if (ref.kind === 'tool') assert.ok(state.toolLinesByKey[ref.key], `${context}: 悬空 tool ref ${ref.key}`)
    if (ref.kind === 'thinking') assert.ok(state.thinkingByKey[ref.key], `${context}: 悬空 thinking ref ${ref.key}`)
    if (ref.kind === 'task') assert.ok(state.taskLinesById[ref.taskId], `${context}: 悬空 task ref ${ref.taskId}`)
    if (ref.kind === 'compaction')
      assert.ok(state.compactionsBySeq[ref.seq], `${context}: 悬空 compaction ref ${ref.seq}`)
  }
  for (const id of Object.keys(state.messagesById)) {
    assert.ok(seen.has(`message:${id}`), `${context}: message ${id} 没有 ref`)
  }
  for (const key of Object.keys(state.toolLinesByKey))
    assert.ok(seen.has(`tool:${key}`), `${context}: tool ${key} 没有 ref`)
  for (const key of Object.keys(state.thinkingByKey))
    assert.ok(seen.has(`thinking:${key}`), `${context}: thinking ${key} 没有 ref`)
  for (const taskId of Object.keys(state.taskLinesById))
    assert.ok(seen.has(`task:${taskId}`), `${context}: task ${taskId} 没有 ref`)
  for (const seq of Object.keys(state.compactionsBySeq))
    assert.ok(seen.has(`compaction:${seq}`), `${context}: compaction ${seq} 没有 ref`)

  state.timelineRefs.forEach((ref, index) => {
    if (ref.kind !== 'thinking' && ref.kind !== 'tool') return
    const sep = ref.key.indexOf(':')
    if (sep <= 0) return
    const messageId = ref.key.slice(0, sep)
    const messageIndex = state.timelineRefs.findIndex(
      (candidate) => candidate.kind === 'message' && candidate.id === messageId
    )
    if (messageIndex >= 0) {
      assert.ok(
        index < messageIndex,
        `${context}: ${ref.kind === 'thinking' ? '思考行' : '工具行'} ${ref.key} 必须排在消息 ${messageId} 之前`
      )
    }
    if (ref.kind === 'thinking') {
      const firstToolIndex = state.timelineRefs.findIndex(
        (candidate) => candidate.kind === 'tool' && candidate.key.startsWith(`${messageId}:`)
      )
      if (firstToolIndex >= 0) {
        assert.ok(index < firstToolIndex, `${context}: 思考行 ${ref.key} 必须排在同回合工具行之前`)
      }
    }
  })

  const live =
    Object.values(state.messagesById).some((message) => message.role === 'assistant' && message.streaming) ||
    Object.values(state.toolLinesByKey).some((line) => line.phase === 'start') ||
    Object.values(state.thinkingByKey).some((line) => line.phase === 'start')
  assert.equal(selectStreamingActive(state), live, `${context}: 流式信号不一致`)
  return true
}

const idArb = constantFrom('m1', 'm2', 'm3')
const chunkOp = record({
  op: constant('chunk' as const),
  id: idArb,
  delta: string({ maxLength: 8 }),
  done: boolean(),
})
const thinkingOp = record({
  op: constant('thinking' as const),
  id: idArb,
  phase: constantFrom('start' as const, 'delta' as const, 'end' as const),
  delta: string({ maxLength: 8 }),
})
const toolOp = record({
  op: constant('tool' as const),
  id: idArb,
  slot: constantFrom('tool1' as const, 'tool2' as const),
  phase: constantFrom('start' as const, 'end' as const),
  name: string({ maxLength: 6 }),
})
const taskOp = record({
  op: constant('task' as const),
  taskId: constantFrom('t1', 't2'),
  status: constantFrom(
    'running' as const,
    'done' as const,
    'failed' as const,
    'aborted' as const,
    'interrupted' as const
  ),
})
const compactionOp = record({
  op: constant('compaction' as const),
  seq: integer({ min: 1, max: 3 }),
  phase: constantFrom('start' as const, 'end' as const),
})
const historyOp = record({
  op: constant('history' as const),
  messages: uniqueArray(constantFrom('m1', 'm2', 'm3', 'h1'), { minLength: 0, maxLength: 3 }).map((ids) =>
    ids.map((id, index) => ({
      id,
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      thinking: index % 2 === 0 ? undefined : `历史思考-${id}`,
    }))
  ),
})
const deleteOp = record({ op: constant('delete' as const), id: idArb })
const dropOp = record({ op: constant('drop' as const) })
const resetOp = record({ op: constant('reset' as const) })

const liveOp = oneof(chunkOp, thinkingOp, toolOp, taskOp, compactionOp, deleteOp, dropOp)

// 协议边界：非 reset 历史只在启动时推送（did-finish-load），此时还没有任何在线事件。
// 「迟到的历史把消息插到已存在的思考行之前」是协议不会产生的交错，已作为反例记录在 HANDOFF。
const sequenceArb = tuple(oneof(historyOp, resetOp, constant(null)), array(liveOp, { maxLength: 22 })).map(
  ([head, rest]) => (head ? [head, ...rest] : rest)
)

type ArbValue<T> = T extends Arbitrary<infer U> ? U : never

function applyOp(op: ArbValue<typeof liveOp> | ArbValue<typeof historyOp> | ArbValue<typeof resetOp>): void {
  const store = useChatStore.getState()
  if (op.op === 'chunk')
    store.applyChatChunk({ messageId: op.id, delta: op.delta, done: op.done, stopReason: op.done ? 'stop' : undefined })
  else if (op.op === 'thinking') store.applyChatThinking({ key: `${op.id}:t`, phase: op.phase, delta: op.delta })
  else if (op.op === 'tool')
    store.applyChatStream({ kind: 'tool', key: `${op.id}:${op.slot}`, phase: op.phase, toolName: op.name })
  else if (op.op === 'task') store.applyChatTaskEvent({ taskId: op.taskId, title: op.taskId, status: op.status })
  else if (op.op === 'compaction') store.applyChatCompaction({ seq: op.seq, phase: op.phase, tokensBefore: 1000 })
  else if (op.op === 'history') {
    store.applyChatHistory({
      messages: op.messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: `历史-${message.id}`,
        thinking: message.thinking,
      })),
    })
  } else if (op.op === 'delete') store.deleteMessage(op.id)
  else if (op.op === 'drop') store.dropLastAssistantTurn()
  else {
    store.applyChatHistory({ messages: [], reset: true })
  }
}

test('任意事件序列后时间线结构始终自洽', () => {
  fcAssert(
    property(sequenceArb, (ops) => {
      reset()
      ops.forEach((op, index) => {
        applyOp(op)
        assert.ok(assertInvariants(`第 ${index} 步 ${op.op}`))
      })
    }),
    { numRuns: 80 }
  )
})

test('chunk 拼接恒等：任意 delta 序列拼出的正文等于 OR 原文', () => {
  fcAssert(
    property(
      array(record({ id: idArb, delta: string({ maxLength: 10 }), done: boolean() }), { minLength: 1, maxLength: 40 }),
      (chunks) => {
        reset()
        const expected = new Map<string, string>()
        for (const chunk of chunks) {
          useChatStore.getState().applyChatChunk({ messageId: chunk.id, delta: chunk.delta, done: chunk.done })
          expected.set(chunk.id, (expected.get(chunk.id) ?? '') + chunk.delta)
        }
        const state = useChatStore.getState()
        for (const [id, content] of expected) assert.equal(state.messagesById[id]!.content, content)
        assert.equal(Object.keys(state.messagesById).length, expected.size)
      }
    ),
    { numRuns: 80 }
  )
})

test('deleteMessage 只删除目标与其 ${id}: 前缀行', () => {
  fcAssert(
    property(sequenceArb, idArb, (ops, target) => {
      reset()
      ops.forEach(applyOp)
      const before = useChatStore.getState()
      const existed = before.messagesById[target] !== undefined
      const survivorMessages = Object.keys(before.messagesById).filter((id) => id !== target)
      const survivorThinking = Object.keys(before.thinkingByKey).filter((key) => !key.startsWith(`${target}:`))
      const survivorTools = Object.keys(before.toolLinesByKey).filter((key) => !key.startsWith(`${target}:`))
      useChatStore.getState().deleteMessage(target)
      const after = useChatStore.getState()
      assert.equal(after.messagesById[target], undefined)
      if (!existed) {
        assert.deepEqual(after.messagesById, before.messagesById, '目标消息不存在时必须 no-op')
        assert.deepEqual(after.toolLinesByKey, before.toolLinesByKey, '目标消息不存在时不得清工具行')
        return
      }
      for (const id of survivorMessages) assert.ok(after.messagesById[id], `误删消息 ${id}`)
      for (const key of survivorThinking) assert.ok(after.thinkingByKey[key], `误删思考行 ${key}`)
      for (const key of survivorTools) assert.ok(after.toolLinesByKey[key], `误删工具行 ${key}`)
      assert.equal(
        Object.keys(after.thinkingByKey).some((key) => key.startsWith(`${target}:`)),
        false
      )
      assert.equal(
        Object.keys(after.toolLinesByKey).some((key) => key.startsWith(`${target}:`)),
        false
      )
      assert.ok(assertInvariants('delete 后'))
    }),
    { numRuns: 60 }
  )
})

test('dropLastAssistantTurn 只回撤最后一个非摘要 assistant 回合', () => {
  fcAssert(
    property(sequenceArb, (ops) => {
      reset()
      ops.forEach(applyOp)
      const before = useChatStore.getState()
      let lastAssistant: string | null = null
      for (let i = before.timelineRefs.length - 1; i >= 0; i--) {
        const ref = before.timelineRefs[i]!
        if (ref.kind !== 'message') continue
        const message = before.messagesById[ref.id]
        if (message && message.role === 'assistant' && !message.summary) {
          lastAssistant = ref.id
          break
        }
      }
      useChatStore.getState().dropLastAssistantTurn()
      const after = useChatStore.getState()
      if (lastAssistant === null) {
        assert.equal(after.timelineRefs.length, before.timelineRefs.length, '无可回撤回合时必须 no-op')
        return
      }
      assert.equal(after.messagesById[lastAssistant], undefined)
      for (const [id, message] of Object.entries(before.messagesById)) {
        if (id === lastAssistant) continue
        assert.ok(after.messagesById[id], `误删消息 ${message.id}`)
      }
      assert.ok(assertInvariants('drop 后'))
    }),
    { numRuns: 60 }
  )
})
