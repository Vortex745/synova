import { test } from 'vitest'
import assert from 'node:assert/strict'
import { DEFAULT_CHAT_INPUT_CAPABILITIES } from '../../../shared/protocol.ts'
import { selectDelegationChip, useChatStore, selectStreamingActive, groupPositions } from './chat-store.ts'

function reset(): void {
  useChatStore.setState({
    timelineRefs: [],
    messagesById: {},
    toolLinesByKey: {},
    taskLinesById: {},
    compactionsBySeq: {},
    subagentRunsByKey: {},
    recentSubagentKey: null,
    detailSubagentKey: null,
    activityByTaskId: {},
    thinkingByKey: {},
    uiBlocksByKey: {},
    uiStateByKey: {},
    uiBlocksEnabled: true,
    sendShortcut: 'enter',
    thinkingTier: 'low',
    availableTiers: ['low', 'high', 'max'],
    inputCapabilities: DEFAULT_CHAT_INPUT_CAPABILITIES,
    setupNotice: null,
    notice: null,
  })
}

test('thinking deltas append to one line without touching message content', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatThinking({ key: 'm1:0', phase: 'start' })
  store.applyChatThinking({ key: 'm1:0', phase: 'delta', delta: '先拆解' })
  store.applyChatThinking({ key: 'm1:0', phase: 'delta', delta: '，再作答' })
  store.applyChatThinking({ key: 'm1:0', phase: 'end' })

  const state = useChatStore.getState()
  assert.equal(state.thinkingByKey['m1:0']!.text, '先拆解，再作答')
  assert.equal(state.thinkingByKey['m1:0']!.phase, 'end')
  assert.equal(typeof state.thinkingByKey['m1:0']!.durationMs, 'number')
  assert.ok(state.thinkingByKey['m1:0']!.durationMs! >= 0)
  assert.equal(state.timelineRefs.filter((r) => r.kind === 'thinking').length, 1, 'one ref per thinking key')
  assert.equal(Object.keys(state.messagesById).length, 0, 'thinking never writes into messagesById')
})

test('standalone thinking end and restored history leave durationMs undefined', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatThinking({ key: 'm1:0', phase: 'end', delta: '单包终态' })
  assert.equal(useChatStore.getState().thinkingByKey['m1:0']!.durationMs, undefined)

  store.applyChatHistory({
    messages: [
      { id: 'u1', role: 'user', content: '问' },
      { id: 'a1', role: 'assistant', content: '答', thinking: '历史推理' },
    ],
  })
  assert.equal(useChatStore.getState().thinkingByKey['a1:history']!.durationMs, undefined)
})

test('history with thinking blocks restores the thinking row before the message', () => {
  reset()
  useChatStore.getState().applyChatHistory({
    messages: [
      { id: 'u', role: 'user', content: '问' },
      { id: 'a', role: 'assistant', content: '答', thinking: '推理文本' },
    ],
  })
  const state = useChatStore.getState()
  assert.equal(state.messagesById['a']!.content, '答')
  assert.equal(state.thinkingByKey['a:history']!.text, '推理文本')
  assert.equal(state.thinkingByKey['a:history']!.phase, 'end')
  assert.deepEqual(
    state.timelineRefs.map((r) => r.kind),
    ['message', 'thinking', 'message']
  )
})

test('tool row lands before its assistant message and merges with earlier tools in a multi-step turn', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatThinking({ key: 'a1:0', phase: 'start', delta: '先规划' })
  store.applyChatThinking({ key: 'a1:0', phase: 'end' })
  store.applyChatStream({
    kind: 'tool',
    key: 'a1:call-1',
    phase: 'start',
    toolName: 'bash',
    displayTitle: '执行命令',
  })
  store.applyChatStream({
    kind: 'tool',
    key: 'a1:call-1',
    phase: 'end',
    toolName: 'bash',
    displayTitle: '执行命令',
    status: 'success',
  })
  store.applyChatChunk({ messageId: 'a1', delta: '让我先确认一下备份文件是否存在。', done: false })
  store.applyChatStream({
    kind: 'tool',
    key: 'a1:call-2',
    phase: 'start',
    toolName: 'bash',
    displayTitle: '执行命令',
  })
  store.applyChatStream({
    kind: 'tool',
    key: 'a1:call-2',
    phase: 'end',
    toolName: 'bash',
    displayTitle: '执行命令',
    status: 'success',
  })
  store.applyChatChunk({ messageId: 'a1', delta: '已完成。', done: true, stopReason: 'stop' })

  const state = useChatStore.getState()
  assert.deepEqual(
    state.timelineRefs.map((r) => (r.kind === 'message' ? `message:${r.id}` : `${r.kind}:${r.key}`)),
    ['thinking:a1:0', 'tool:a1:call-1', 'tool:a1:call-2', 'message:a1']
  )
  assert.equal(state.messagesById['a1']!.content, '让我先确认一下备份文件是否存在。已完成。')
})

test('thinking and tool rows keep thinking -> tools -> message order regardless of arrival order', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatChunk({ messageId: 'a1', delta: '先说一句', done: false })
  store.applyChatStream({ kind: 'tool', key: 'a1:call-1', phase: 'start', toolName: 'bash' })
  store.applyChatThinking({ key: 'a1:0', phase: 'start', delta: '补发思考' })
  store.applyChatStream({ kind: 'tool', key: 'a1:call-2', phase: 'start', toolName: 'read' })
  store.applyChatStream({ kind: 'tool', key: 'orphan-tool', phase: 'start', toolName: 'bash' })

  assert.deepEqual(
    useChatStore.getState().timelineRefs.map((r) => (r.kind === 'message' ? `message:${r.id}` : `${r.kind}:${r.key}`)),
    ['thinking:a1:0', 'tool:a1:call-1', 'tool:a1:call-2', 'message:a1', 'tool:orphan-tool']
  )
})

test('thinking row lands before its assistant message when the chunk arrives first', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatChunk({ messageId: 'a1', delta: '答', done: false })
  store.applyChatThinking({ key: 'a1:0', phase: 'start', delta: '推理' })
  assert.deepEqual(
    useChatStore.getState().timelineRefs.map((r) => r.kind),
    ['thinking', 'message']
  )
})

test('reset:true clears the thinking plane', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatThinking({ key: 'm1:0', phase: 'delta', delta: '文本' })
  assert.equal(Object.keys(useChatStore.getState().thinkingByKey).length, 1)
  useChatStore.getState().applyChatHistory({ messages: [], reset: true })
  assert.equal(Object.keys(useChatStore.getState().thinkingByKey).length, 0)
  assert.equal(useChatStore.getState().timelineRefs.length, 0)
})

test('selectStreamingActive: live assistant stream until done', () => {
  reset()
  assert.equal(selectStreamingActive(useChatStore.getState()), false)
  useChatStore.getState().applyChatChunk({ messageId: 'm1', delta: '你', done: false })
  assert.equal(selectStreamingActive(useChatStore.getState()), true)
  useChatStore.getState().applyChatChunk({ messageId: 'm1', delta: '好', done: true, stopReason: 'stop' })
  assert.equal(selectStreamingActive(useChatStore.getState()), false)
})

test('selectStreamingActive: tool start/end flips the signal', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatStream({ kind: 'tool', key: 'm1:0', phase: 'start', toolName: 'write' })
  assert.equal(selectStreamingActive(useChatStore.getState()), true)
  store.applyChatStream({ kind: 'tool', key: 'm1:0', phase: 'end', summary: 'write' })
  assert.equal(selectStreamingActive(useChatStore.getState()), false)
})

test('selectStreamingActive: thinking start/end flips the signal', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatThinking({ key: 'm1:0', phase: 'start' })
  assert.equal(selectStreamingActive(useChatStore.getState()), true)
  store.applyChatThinking({ key: 'm1:0', phase: 'end' })
  assert.equal(selectStreamingActive(useChatStore.getState()), false)
})

test('selectStreamingActive: restored history without stopReason is not live', () => {
  reset()
  useChatStore.getState().applyChatHistory({
    messages: [
      { id: 'u', role: 'user', content: '问' },
      { id: 'a', role: 'assistant', content: '答' },
    ],
  })
  assert.equal(selectStreamingActive(useChatStore.getState()), false)
})

test('dropLastAssistantTurn removes the last assistant turn with its thinking and tool rows', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatHistory({
    messages: [
      { id: 'u1', role: 'user', content: '第一问' },
      { id: 'a1', role: 'assistant', content: '第一答', thinking: '第一推理' },
    ],
  })
  store.applyChatStream({ kind: 'tool', key: 'a1:5', phase: 'end', toolName: 'write', summary: 'write' })
  store.applyChatChunk({ messageId: 'a2', delta: '第二', done: false })
  store.applyChatChunk({ messageId: 'a2', delta: '答', done: true, stopReason: 'stop' })
  store.applyChatThinking({ key: 'a2:0', phase: 'delta', delta: '第二推理' })
  store.applyChatStream({ kind: 'tool', key: 'a2:1', phase: 'end', toolName: 'read', summary: 'read' })

  useChatStore.getState().dropLastAssistantTurn()

  const state = useChatStore.getState()
  assert.equal(state.messagesById['a2'], undefined)
  assert.equal(state.thinkingByKey['a2:0'], undefined)
  assert.equal(state.toolLinesByKey['a2:1'], undefined)
  assert.equal(state.messagesById['u1']!.content, '第一问', 'user message kept')
  assert.equal(state.messagesById['a1']!.content, '第一答', 'earlier assistant turn kept')
  assert.equal(state.thinkingByKey['a1:history']!.text, '第一推理', 'earlier thinking row kept')
  assert.equal(state.toolLinesByKey['a1:5']!.phase, 'end', 'earlier tool row kept')
  assert.deepEqual(
    state.timelineRefs.map((r) => (r.kind === 'message' ? r.id : r.key)),
    ['u1', 'a1:history', 'a1:5', 'a1']
  )
})

test('dropLastAssistantTurn no-ops on an empty timeline', () => {
  reset()
  useChatStore.getState().dropLastAssistantTurn()
  const state = useChatStore.getState()
  assert.equal(state.timelineRefs.length, 0)
  assert.deepEqual(Object.keys(state.messagesById), [])
})

test('dropLastAssistantTurn no-ops without an assistant message and keeps summaries', () => {
  reset()
  useChatStore.getState().applyChatHistory({
    messages: [
      { id: 'u1', role: 'user', content: '问' },
      { id: 's1', role: 'assistant', content: '压缩摘要', summary: true },
    ],
  })
  useChatStore.getState().dropLastAssistantTurn()
  const state = useChatStore.getState()
  assert.equal(state.messagesById['s1']!.summary, true, 'summary entry is not a regenerable turn')
  assert.equal(state.messagesById['u1']!.content, '问')
  assert.equal(state.timelineRefs.length, 2)
})

test('awaitingReply flips on chunk/notice and deleteMessage removes the message with its rows', () => {
  reset()
  const store = useChatStore.getState()
  useChatStore.setState({ awaitingReply: true })
  store.applyChatChunk({ messageId: 'a1', delta: '第一段', done: false })
  let state = useChatStore.getState()
  assert.equal(state.awaitingReply, false, 'any chunk ends the waiting state')
  store.applyChatThinking({ key: 'a1:0', phase: 'start' })
  store.applyChatStream({ key: 'a1:tool', phase: 'start', toolName: 'write' })
  store.deleteMessage('a1')
  state = useChatStore.getState()
  assert.equal(state.messagesById['a1'], undefined)
  assert.equal(state.thinkingByKey['a1:0'], undefined, 'thinking rows of the deleted message go with it')
  assert.equal(state.toolLinesByKey['a1:tool'], undefined, 'tool rows of the deleted message go with it')
  assert.equal(state.timelineRefs.length, 0)
})

test('thinking and tool start end the waiting state before answer text arrives', () => {
  reset()
  useChatStore.setState({ awaitingReply: true })
  useChatStore.getState().applyChatThinking({ key: 'a1:0', phase: 'start' })
  assert.equal(useChatStore.getState().awaitingReply, false, 'thinking start dismisses the wait row')
  useChatStore.setState({ awaitingReply: true })
  useChatStore.getState().applyChatStream({ key: 'a1:tool', phase: 'start', toolName: 'write' })
  assert.equal(useChatStore.getState().awaitingReply, false, 'tool start dismisses the wait row')
})

test('dropLastAssistantTurn enters the waiting state for the regenerated turn', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatChunk({ messageId: 'a1', delta: '旧答', done: true, stopReason: 'stop' })
  useChatStore.setState({ awaitingReply: false })
  store.dropLastAssistantTurn()
  assert.equal(useChatStore.getState().awaitingReply, true, 'regenerate shows the dots until the new turn starts')
})

test('ordinary notice never clears the waiting state', () => {
  reset()
  useChatStore.setState({ awaitingReply: true })
  useChatStore.getState().applyChatNotice({ kind: 'model-not-configured', message: '未配置模型' })
  assert.equal(useChatStore.getState().awaitingReply, true)
})

test('applyChatContext stores the model-side context status', () => {
  reset()
  useChatStore.getState().applyChatContext({ tokens: 32768, window: 131072, acpEnabled: true })
  const context = useChatStore.getState().context
  assert.equal(context.tokens, 32768)
  assert.equal(context.window, 131072)
  assert.equal(context.acpEnabled, true)
})

test('applyChatUi upserts by messageId:blockIndex without touching messages or refs', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatUi({
    messageId: 'a1',
    blockIndex: 0,
    status: 'ready',
    tree: { type: 'Text', props: { text: 'hi' } },
  })
  let state = useChatStore.getState()
  assert.deepEqual(state.uiBlocksByKey['a1:0'], {
    blockIndex: 0,
    status: 'ready',
    tree: { type: 'Text', props: { text: 'hi' } },
  })
  assert.equal(state.timelineRefs.length, 0)
  assert.deepEqual(state.messagesById, {})
  store.applyChatUi({ messageId: 'a1', blockIndex: 0, status: 'error', error: 'bad' })
  state = useChatStore.getState()
  assert.deepEqual(state.uiBlocksByKey['a1:0'], { blockIndex: 0, status: 'error', error: 'bad' })
  assert.equal(state.timelineRefs.length, 0)
})

test('history restores uiBlocks and deleteMessage/reset clear them', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatHistory({
    messages: [
      { id: 'u1', role: 'user', content: '问' },
      {
        id: 'a1',
        role: 'assistant',
        content: '答',
        uiBlocks: [{ blockIndex: 0, status: 'ready', tree: { type: 'Text', props: { text: 'x' } } }],
      },
    ],
  })
  assert.equal(useChatStore.getState().uiBlocksByKey['a1:0']!.status, 'ready')
  store.deleteMessage('a1')
  assert.equal(useChatStore.getState().uiBlocksByKey['a1:0'], undefined)
  store.applyChatUi({
    messageId: 'a2',
    blockIndex: 0,
    status: 'ready',
    tree: { type: 'Text', props: { text: 'y' } },
  })
  store.applyChatHistory({ messages: [], reset: true })
  assert.deepEqual(useChatStore.getState().uiBlocksByKey, {})
})

test('dropLastAssistantTurn removes ui blocks of the dropped turn only', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatChunk({ messageId: 'a1', delta: '旧答', done: true, stopReason: 'stop' })
  store.applyChatUi({
    messageId: 'a1',
    blockIndex: 0,
    status: 'ready',
    tree: { type: 'Text', props: { text: '旧' } },
  })
  store.applyChatChunk({ messageId: 'a2', delta: '新答', done: true, stopReason: 'stop' })
  store.applyChatUi({
    messageId: 'a2',
    blockIndex: 0,
    status: 'ready',
    tree: { type: 'Text', props: { text: '新' } },
  })
  store.dropLastAssistantTurn()
  const state = useChatStore.getState()
  assert.equal(state.uiBlocksByKey['a2:0'], undefined)
  assert.ok(state.uiBlocksByKey['a1:0'], 'earlier turn ui block kept')
})

test('changeUiBlocksEnabled sets state optimistically and calibrates from the main process', async () => {
  reset()
  let fail = false
  const api = {
    setUiBlocksEnabled: async (enabled: boolean) => {
      if (fail) throw new Error('boom')
      return { enabled }
    },
    getChatStatus: async () => ({
      thinkingTier: 'high' as const,
      availableTiers: [],
      context: { tokens: 0, window: 0, acpEnabled: false },
      uiBlocksEnabled: true,
      sendShortcut: 'enter' as const,
    }),
  }
  const host = globalThis as unknown as { window?: unknown }
  const previous = host.window
  host.window = { api }
  try {
    useChatStore.getState().changeUiBlocksEnabled(false)
    assert.equal(useChatStore.getState().uiBlocksEnabled, false, 'optimistic update')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(useChatStore.getState().uiBlocksEnabled, false, 'calibrated by response')
    fail = true
    useChatStore.getState().changeUiBlocksEnabled(false)
    assert.equal(useChatStore.getState().uiBlocksEnabled, false, 'optimistic update before failure')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(useChatStore.getState().uiBlocksEnabled, true, 'recovered from getChatStatus on failure')
  } finally {
    host.window = previous
  }
})

test('changeSendShortcut updates optimistically, calibrates from response, and falls back on error', async () => {
  reset()
  let fail = false
  const api = {
    setSendShortcut: async (shortcut: 'enter' | 'ctrl-enter') => {
      if (fail) throw new Error('boom')
      return { shortcut }
    },
    getChatStatus: async () => ({
      thinkingTier: 'high' as const,
      availableTiers: [],
      context: { tokens: 0, window: 0, acpEnabled: false },
      uiBlocksEnabled: true,
      sendShortcut: 'enter' as const,
    }),
  }
  const host = globalThis as unknown as { window?: unknown }
  const previous = host.window
  host.window = { api }
  try {
    useChatStore.getState().changeSendShortcut('ctrl-enter')
    assert.equal(useChatStore.getState().sendShortcut, 'ctrl-enter', 'optimistic update')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(useChatStore.getState().sendShortcut, 'ctrl-enter', 'calibrated by response')
    fail = true
    useChatStore.getState().changeSendShortcut('ctrl-enter')
    assert.equal(useChatStore.getState().sendShortcut, 'ctrl-enter', 'optimistic update before failure')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(useChatStore.getState().sendShortcut, 'enter', 'recovered from getChatStatus on failure')
  } finally {
    host.window = previous
  }
})

test('groupPositions marks adjacent same-role bubbles first/mid/last and singles', () => {
  const messages = {
    u1: { id: 'u1', role: 'user', content: '1', streaming: false },
    u2: { id: 'u2', role: 'user', content: '2', streaming: false },
    u3: { id: 'u3', role: 'user', content: '3', streaming: false },
    a1: { id: 'a1', role: 'assistant', content: 'A', streaming: false },
    s1: { id: 's1', role: 'assistant', content: '摘要', streaming: false, summary: true },
  } as Record<string, import('./chat-store.ts').ChatMessage>
  const refs = [
    { kind: 'message', id: 'u1' },
    { kind: 'message', id: 'u2' },
    { kind: 'message', id: 'u3' },
    { kind: 'message', id: 'a1' },
    { kind: 'message', id: 's1' },
  ] as import('./chat-store.ts').TimelineRef[]
  assert.deepEqual(groupPositions(refs, messages), ['first', 'mid', 'last', 'single', null])
  // 中间插入思考/工具行即断组
  const broken = [
    { kind: 'message', id: 'u1' },
    { kind: 'thinking', key: 't' },
    { kind: 'message', id: 'u2' },
  ] as import('./chat-store.ts').TimelineRef[]
  assert.deepEqual(groupPositions(broken, messages), ['single', null, 'single'])
})

test('setupNotice stays isolated from extension-warning and clears on normal reply; turn error clears duplicate router-error notice', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatNotice({ kind: 'model-not-configured', message: '未配置模型' })
  store.applyChatNotice({ kind: 'extension-warning', message: 'MCP 警告' })
  assert.equal(useChatStore.getState().setupNotice, '未配置模型')
  assert.equal(useChatStore.getState().notice?.message, 'MCP 警告')

  store.dismissNotice()
  assert.equal(useChatStore.getState().notice, null)
  assert.equal(useChatStore.getState().setupNotice, '未配置模型', 'dismissing warning keeps setup banner')

  store.applyChatNotice({ kind: 'router-error', message: '上游报错' })
  store.applyChatChunk({ messageId: 'a1', delta: '模型调用失败：上游报错', done: true, stopReason: 'error' })
  assert.equal(useChatStore.getState().notice, null, 'turn error chunk clears duplicate top router-error notice')

  store.applyChatChunk({ messageId: 'a2', delta: '正常回复', done: true, stopReason: 'stop' })
  assert.equal(useChatStore.getState().setupNotice, null, 'normal reply clears setup banner')
})

test('deleteMessage returns snapshot and restoreDeletedMessage puts message and attached rows back in order', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatHistory({
    messages: [
      { id: 'u1', role: 'user', content: '问' },
      {
        id: 'a1',
        role: 'assistant',
        content: '答',
        thinking: '推理',
        uiBlocks: [{ blockIndex: 0, status: 'ready', tree: { type: 'Text', props: { text: '块' } } }],
      },
      { id: 'u2', role: 'user', content: '追问' },
    ],
  })
  store.applyChatStream({ kind: 'tool', key: 'a1:tool', phase: 'end', toolName: 'read', summary: 'read' })

  const beforeRefs = useChatStore.getState().timelineRefs
  const snapshot = store.deleteMessage('a1')
  assert.ok(snapshot)
  assert.equal(useChatStore.getState().messagesById['a1'], undefined)
  assert.equal(useChatStore.getState().thinkingByKey['a1:history'], undefined)
  assert.equal(useChatStore.getState().toolLinesByKey['a1:tool'], undefined)
  assert.equal(useChatStore.getState().uiBlocksByKey['a1:0'], undefined)

  const restored = store.restoreDeletedMessage(snapshot)
  assert.equal(restored, true)
  const after = useChatStore.getState()
  assert.deepEqual(after.timelineRefs, beforeRefs)
  assert.equal(after.messagesById['a1']?.content, '答')
  assert.equal(after.thinkingByKey['a1:history']?.text, '推理')
  assert.equal(after.toolLinesByKey['a1:tool']?.phase, 'end')
  assert.equal(after.uiBlocksByKey['a1:0']?.status, 'ready')
})

test('applyChatUi preserves uiStateByKey across streaming to ready updates and keeps state/derived', () => {
  reset()
  const store = useChatStore.getState()
  const stateDecls = [{ name: 'rate', initial: 5 }]
  const derivedDecls = [
    {
      name: 'doubled',
      expr: {
        kind: 'binary' as const,
        op: '*' as const,
        left: { kind: 'var' as const, name: 'rate' },
        right: { kind: 'lit' as const, value: 2 },
      },
    },
  ]

  store.applyChatUi({
    messageId: 'a1',
    blockIndex: 0,
    status: 'streaming',
    tree: { type: 'Text', props: { text: 'v1' } },
    state: stateDecls,
    derived: derivedDecls,
  })
  assert.equal(useChatStore.getState().uiBlocksByKey['a1:0']?.status, 'streaming')

  store.patchUiBlockState('a1:0', { rate: 12 })
  const beforeEmpty = useChatStore.getState().uiStateByKey
  store.patchUiBlockState('a1:0', {})
  assert.equal(useChatStore.getState().uiStateByKey, beforeEmpty, 'empty patch leaves state reference unchanged')

  store.applyChatUi({
    messageId: 'a1',
    blockIndex: 0,
    status: 'ready',
    tree: { type: 'Text', props: { text: 'v2' } },
    state: stateDecls,
    derived: derivedDecls,
  })
  const after = useChatStore.getState()
  const block = after.uiBlocksByKey['a1:0']
  assert.ok(block && block.status === 'ready')
  assert.deepEqual(block.state, stateDecls)
  assert.deepEqual(block.derived, derivedDecls)
  assert.deepEqual(after.uiStateByKey['a1:0'], { rate: 12 }, 'user edits survive streaming -> ready update')
})

test('uiStateByKey lifecycle: reset, dropLastAssistantTurn, and deleteMessage/restoreDeletedMessage', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatChunk({ messageId: 'a1', delta: '一', done: true, stopReason: 'stop' })
  store.patchUiBlockState('a1:0', { count: 3 })
  store.applyChatChunk({ messageId: 'a2', delta: '二', done: true, stopReason: 'stop' })
  store.patchUiBlockState('a2:0', { count: 9 })

  store.dropLastAssistantTurn()
  assert.equal(useChatStore.getState().uiStateByKey['a2:0'], undefined)
  assert.deepEqual(useChatStore.getState().uiStateByKey['a1:0'], { count: 3 })

  const snapshot = store.deleteMessage('a1')
  assert.ok(snapshot)
  assert.equal(useChatStore.getState().uiStateByKey['a1:0'], undefined)
  assert.deepEqual(snapshot.uiStateByKey, { 'a1:0': { count: 3 } })

  assert.equal(store.restoreDeletedMessage(snapshot), true)
  assert.deepEqual(useChatStore.getState().uiStateByKey['a1:0'], { count: 3 })

  store.applyChatHistory({ messages: [], reset: true })
  assert.deepEqual(useChatStore.getState().uiStateByKey, {})
})

test('hydrateStatus populates availableTiers and chat status from main process and tolerates failure', async () => {
  reset()
  useChatStore.setState({
    currentSessionId: null,
    thinkingTier: 'high',
    availableTiers: [],
    context: { tokens: 0, window: 0, acpEnabled: false },
    uiBlocksEnabled: true,
    sendShortcut: 'enter',
    systemPrompt: 'keep-me',
    checkpoint: null,
  })
  let fail = false
  const api = {
    getChatStatus: async () => {
      if (fail) throw new Error('ipc unavailable')
      return {
        sessionId: 'sess-42',
        thinkingTier: 'max' as const,
        availableTiers: ['low', 'high', 'max'] as const,
        context: { tokens: 1200, window: 131072, acpEnabled: true },
        uiBlocksEnabled: false,
        sendShortcut: 'ctrl-enter' as const,
        systemPrompt: undefined as unknown as string,
        checkpoint: null,
      }
    },
  }
  const host = globalThis as unknown as { window?: unknown }
  const previous = host.window
  host.window = { api }
  try {
    const status = await useChatStore.getState().hydrateStatus()
    assert.ok(status)
    const state = useChatStore.getState()
    assert.equal(state.currentSessionId, 'sess-42')
    assert.equal(state.thinkingTier, 'max')
    assert.deepEqual(state.availableTiers, ['low', 'high', 'max'])
    assert.deepEqual(state.context, { tokens: 1200, window: 131072, acpEnabled: true })
    assert.equal(state.uiBlocksEnabled, false)
    assert.equal(state.sendShortcut, 'ctrl-enter')
    assert.equal(state.systemPrompt, 'keep-me', 'missing systemPrompt in older main response keeps current string')

    fail = true
    const failed = await useChatStore.getState().hydrateStatus()
    assert.equal(failed, null)
    assert.deepEqual(useChatStore.getState().availableTiers, ['low', 'high', 'max'])
  } finally {
    host.window = previous
  }
})

test('hydrateStatus stores inputCapabilities when provided and preserves prior value when omitted', async () => {
  reset()
  const visionCapabilities = {
    modalities: ['text' as const, 'image' as const],
    maxImagesPerMessage: 4,
    maxImageBytes: 5 * 1024 * 1024,
    maxTextFilesPerMessage: 3,
    maxTextFileBytes: 64 * 1024,
    modelName: 'gpt-4o',
  }
  let includeCapabilities = true
  const api = {
    getChatStatus: async () => ({
      sessionId: 'sess-vision',
      thinkingTier: 'high' as const,
      availableTiers: ['low', 'high'] as const,
      context: { tokens: 0, window: 128000, acpEnabled: false },
      uiBlocksEnabled: true,
      sendShortcut: 'enter' as const,
      systemPrompt: '',
      ...(includeCapabilities ? { inputCapabilities: visionCapabilities } : {}),
    }),
  }
  const host = globalThis as unknown as { window?: unknown }
  const previous = host.window
  host.window = { api }
  try {
    await useChatStore.getState().hydrateStatus()
    assert.deepEqual(useChatStore.getState().inputCapabilities, visionCapabilities)

    includeCapabilities = false
    await useChatStore.getState().hydrateStatus()
    assert.deepEqual(useChatStore.getState().inputCapabilities, visionCapabilities)
  } finally {
    host.window = previous
  }
})

test('sendMessage stores optimistic images/textFiles and forwards rich options to window.api.sendChatMessage', async () => {
  reset()
  const calls: Array<{
    text: string
    skillIds?: string[]
    attachments?: unknown[]
    options?: { imageIds?: string[]; textFiles?: unknown[] }
  }> = []
  const api = {
    sendChatMessage: async (
      text: string,
      skillIds?: string[],
      attachments?: unknown[],
      options?: { imageIds?: string[]; textFiles?: unknown[] }
    ) => {
      calls.push({ text, skillIds, attachments, options })
      return { messageId: 'server-1' }
    },
  }
  const host = globalThis as unknown as { window?: unknown }
  const previous = host.window
  host.window = { api }
  try {
    const images = [{ mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', fileName: 'shot.png' }]
    const textFiles = [
      { id: 'tf-1', fileName: 'notes.ts', byteSize: 24, lineCount: 2, content: 'const a = 1\nconst b = 2' },
    ]
    useChatStore.getState().sendMessage('', undefined, undefined, {
      imageIds: ['img-1'],
      images,
      textFiles,
    })

    const state = useChatStore.getState()
    assert.equal(state.timelineRefs.length, 1)
    const ref = state.timelineRefs[0]
    assert.equal(ref.kind, 'message')
    const msg = state.messagesById[ref.id]
    assert.equal(msg.role, 'user')
    assert.equal(msg.content, '')
    assert.deepEqual(msg.images, images)
    assert.deepEqual(msg.textFiles, textFiles)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].text, '')
    assert.equal(calls[0].attachments, undefined)
    assert.deepEqual(calls[0].options, {
      imageIds: ['img-1'],
      textFiles,
      clientMessageId: calls[0].options?.clientMessageId,
      targetSessionId: 'sess-vision',
    })
    assert.ok(typeof calls[0].options?.clientMessageId === 'string' && calls[0].options.clientMessageId.length > 0)
  } finally {
    host.window = previous
  }
})

test('applyChatHistory restores images and textFiles on user messages', () => {
  reset()
  const images = [{ mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,BB==', fileName: 'photo.jpg' }]
  const textFiles = [{ fileName: 'README.md', byteSize: 12, lineCount: 1, content: '# Hello world' }]
  useChatStore.getState().applyChatHistory({
    messages: [
      { id: 'u-rich', role: 'user', content: '看图和文件', images, textFiles },
      { id: 'u-plain', role: 'user', content: '普通消息', images: [], textFiles: [] },
    ],
  })
  const state = useChatStore.getState()
  assert.deepEqual(state.messagesById['u-rich']?.images, images)
  assert.deepEqual(state.messagesById['u-rich']?.textFiles, textFiles)
  assert.equal(state.messagesById['u-plain']?.images, undefined)
  assert.equal(state.messagesById['u-plain']?.textFiles, undefined)
})

test('subagent steps form one run and the chip follows recent visibility', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatSubagentStep({
    taskId: 't1',
    seq: 1,
    callId: 'c1',
    phase: 'start',
    agent: 'delegate',
    task: 'say hi',
  })
  store.applyChatSubagentStep({
    taskId: 't1',
    seq: 2,
    callId: 'c1',
    phase: 'update',
    agent: 'delegate',
    progress: { currentTool: 'write', recentOutput: ['ok'], toolCount: 1, tokens: 12 },
  })

  store.applyChatSubagentStep({
    taskId: 't1',
    seq: 1,
    callId: 'c1',
    phase: 'update',
    agent: 'delegate',
    progress: { currentTool: 'stale' },
  })
  const running = selectDelegationChip(useChatStore.getState())
  assert.equal(running?.text, '正在调用 delegate 子智能体')
  assert.equal(running?.tone, 'running')
  const run = useChatStore.getState().subagentRunsByKey['t1:c1']!
  assert.equal(run.phase, 'running')
  assert.equal(run.progress?.currentTool, 'write')
  assert.equal(run.progress?.toolCount, 1)

  store.applyChatSubagentStep({
    taskId: 't1',
    seq: 3,
    callId: 'c1',
    phase: 'end',
    agent: 'delegate',
    finalOutput: 'done',
    isError: false,
  })
  const done = selectDelegationChip(useChatStore.getState())
  assert.equal(done?.text, '子智能体已完成 · delegate')
  assert.equal(done?.tone, 'done')
  assert.equal(useChatStore.getState().subagentRunsByKey['t1:c1']!.finalOutput, 'done')

  store.dismissRecentSubagent()
  assert.equal(selectDelegationChip(useChatStore.getState()), null)
})

test('selectDelegationChip counts concurrent runs and reports failures', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatSubagentStep({ taskId: 't1', seq: 1, callId: 'c1', phase: 'start', agent: 'a' })
  store.applyChatSubagentStep({ taskId: 't2', seq: 1, callId: 'c2', phase: 'start', agent: 'b' })
  const many = selectDelegationChip(useChatStore.getState())
  assert.equal(many?.text, '2 个子智能体运行中')
  assert.equal(many?.tone, 'running')

  store.applyChatSubagentStep({ taskId: 't1', seq: 2, callId: 'c1', phase: 'end', agent: 'a', isError: false })
  const oneLeft = selectDelegationChip(useChatStore.getState())
  assert.equal(oneLeft?.text, '正在调用 b 子智能体', 'a finished run does not mask the running one')

  store.applyChatSubagentStep({ taskId: 't2', seq: 2, callId: 'c2', phase: 'end', agent: 'b', isError: true })
  const failed = selectDelegationChip(useChatStore.getState())
  assert.equal(failed?.text, '子智能体失败 · b')
  assert.equal(failed?.tone, 'failed')

  store.applyChatSubagentStep({
    taskId: 't2',
    seq: 3,
    callId: 'c2',
    phase: 'update',
    agent: 'b',
    progress: { toolCount: 9 },
  })
  const run = useChatStore.getState().subagentRunsByKey['t2:c2']!
  assert.equal(run.phase, 'failed')
  assert.equal(run.progress?.toolCount, undefined, 'late update ignored after the terminal step')
})

test('reset: true clears tool lines and every subagent plane', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatStream({ kind: 'tool', key: 'a1:tool', phase: 'end', toolName: 'write' })
  store.applyChatSubagentStep({ taskId: 't1', seq: 1, callId: 'c1', phase: 'start', agent: 'delegate' })
  store.applyChatSubagentStep({
    taskId: 't1',
    seq: 2,
    callId: 'c1',
    phase: 'end',
    agent: 'delegate',
    finalOutput: 'ok',
    isError: false,
  })
  store.openSubagentDetail('t1:c1')
  assert.equal(useChatStore.getState().detailSubagentKey, 't1:c1')

  useChatStore.getState().applyChatHistory({ messages: [], reset: true })
  const state = useChatStore.getState()
  assert.deepEqual(state.subagentRunsByKey, {})
  assert.equal(state.recentSubagentKey, null)
  assert.equal(state.detailSubagentKey, null)
  assert.deepEqual(state.toolLinesByKey, {})
})

test('openSubagentDetail ignores a key without a run', () => {
  reset()
  useChatStore.getState().openSubagentDetail('missing:run')
  assert.equal(useChatStore.getState().detailSubagentKey, null, 'no run means no drawer')
})

test('applyChatHistory deduplicates repeated history thinking refs and ignores stale cross-session pushes', () => {
  reset()
  useChatStore.setState({ currentSessionId: null })
  const store = useChatStore.getState()

  const s1Messages = [
    { id: 'history-0', role: 'user' as const, content: '问一' },
    { id: 'history-1', role: 'assistant' as const, content: '答一', thinking: '思考一' },
  ]
  store.applyChatHistory({ sessionId: 's1', messages: [], reset: true })
  store.applyChatHistory({ sessionId: 's1', messages: s1Messages })
  // 同会话重复推非 reset 历史时，思考行不得复制
  store.applyChatHistory({ sessionId: 's1', messages: s1Messages })

  let state = useChatStore.getState()
  assert.deepEqual(
    state.timelineRefs,
    [
      { kind: 'message', id: 'history-0' },
      { kind: 'thinking', key: 'history-1:history' },
      { kind: 'message', id: 'history-1' },
    ],
    'duplicate non-reset history must not duplicate thinking refs'
  )

  // 切到 s2 后，迟到的 s1 非 reset 历史必须被丢弃
  store.applyChatHistory({ sessionId: 's2', messages: [], reset: true })
  store.applyChatHistory({ sessionId: 's1', messages: s1Messages })
  state = useChatStore.getState()
  assert.equal(state.currentSessionId, 's2')
  assert.deepEqual(state.timelineRefs, [])
  assert.deepEqual(state.thinkingByKey, {})
})

test('tool output stays on the matching row until session reset', () => {
  reset()
  const store = useChatStore.getState()
  store.applyChatStream({ kind: 'tool', phase: 'start', key: 'a:1', toolName: 'bash' })
  store.applyChatStream({ kind: 'tool', phase: 'update', key: 'a:1', output: '进行中' })
  assert.equal(useChatStore.getState().toolLinesByKey['a:1']?.output, '进行中')
  store.applyChatStream({ kind: 'tool', phase: 'end', key: 'a:1', output: '完成' })
  store.applyChatStream({ kind: 'tool', phase: 'update', key: 'a:1', output: '迟到' })
  const line = useChatStore.getState().toolLinesByKey['a:1']
  assert.ok(line?.phase === 'end')
  assert.equal(line.output, '完成')
  store.applyChatHistory({ reset: true, messages: [] })
  assert.deepEqual(useChatStore.getState().toolLinesByKey, {})
})

test('task events carry sessionId and report, update one row in place, and ignore other sessions', () => {
  reset()
  useChatStore.setState({ currentSessionId: 'sess-1' })
  const store = useChatStore.getState()

  store.applyChatTaskEvent({ taskId: 't1', title: '写文件', status: 'queued', sessionId: 'sess-1' })
  store.applyChatTaskActivity({ taskId: 't1', seq: 1, kind: 'tool', label: '其他会话预览', sessionId: 'sess-2' })
  store.applyChatTaskEvent({ taskId: 't2', title: '别的会话', status: 'running', sessionId: 'sess-2' })
  store.applyChatTaskEvent({
    taskId: 't1',
    title: '写文件',
    status: 'done',
    report: '已完成写文件',
    sessionId: 'sess-2',
  })

  let state = useChatStore.getState()
  assert.deepEqual(state.taskLinesById, {
    t1: { taskId: 't1', title: '写文件', status: 'queued', time: state.taskLinesById.t1!.time, resumable: false },
  })
  assert.deepEqual(state.activityByTaskId, {})

  store.applyChatTaskEvent({ taskId: 't1', title: '写文件', status: 'running', sessionId: 'sess-1' })
  store.applyChatTaskActivity({ taskId: 't1', seq: 1, kind: 'tool', label: '写 a.js', sessionId: 'sess-1' })
  store.applyChatTaskEvent({
    taskId: 't1',
    title: '写文件',
    status: 'done',
    report: '已生成 a.js',
    sessionId: 'sess-1',
  })

  state = useChatStore.getState()
  assert.equal(state.taskLinesById.t1?.status, 'done')
  assert.equal(state.taskLinesById.t1?.report, '已生成 a.js')
  assert.equal(state.timelineRefs.filter((r) => r.kind === 'task').length, 1)
  assert.deepEqual(state.activityByTaskId, {}, 'terminal task event clears activity preview')
})

test('history restore and reload merge session tasks by taskId without duplicates or stale regression', () => {
  reset()
  const store = useChatStore.getState()
  const snap1 = {
    taskId: 't1',
    title: '任务一',
    status: 'queued' as const,
    sessionId: 's1',
    created: '2026-01-01T00:00:01.000Z',
  }
  const snap2 = {
    taskId: 't2',
    title: '任务二',
    status: 'interrupted' as const,
    report: '执行中断',
    resumable: true,
    sessionId: 's1',
    created: '2026-01-01T00:00:02.000Z',
  }

  store.applyChatHistory({ sessionId: 's1', messages: [], reset: true, tasks: [snap1, snap2] })
  store.applyChatHistory({ sessionId: 's2', messages: [], reset: true, tasks: [] })
  assert.equal(Object.keys(useChatStore.getState().taskLinesById).length, 0)
  store.applyChatTaskEvent({ taskId: 't9', title: 's2 任务', status: 'running', sessionId: 's2' })

  store.applyChatHistory({ sessionId: 's1', messages: [], reset: true, tasks: [snap1, snap2] })
  useChatStore.getState().applyChatTaskEvent({
    taskId: 't1',
    title: '任务一',
    status: 'done',
    report: '刚完成',
    sessionId: 's1',
  })
  store.applyChatHistory({
    sessionId: 's1',
    messages: [],
    tasks: [
      { ...snap1, status: 'queued' },
      snap2,
      {
        taskId: 't3',
        title: '无归属旧行',
        status: 'done' as const,
        created: '2026-01-01T00:00:03.000Z',
      },
    ],
  })

  const state = useChatStore.getState()
  assert.equal(state.currentSessionId, 's1')
  assert.equal(state.taskLinesById.t1?.status, 'done')
  assert.equal(state.taskLinesById.t1?.report, '刚完成')
  assert.equal(state.taskLinesById.t2?.resumable, true)
  assert.equal(state.taskLinesById.t2?.report, '执行中断')
  assert.equal(state.taskLinesById.t3, undefined, 'task without sessionId is not restored into a session view')
  assert.equal(state.taskLinesById.t9, undefined)
  assert.equal(state.timelineRefs.filter((r) => r.kind === 'task').length, 2)
  const taskIds = state.timelineRefs.filter((r) => r.kind === 'task').map((r) => r.taskId)
  assert.equal(new Set(taskIds).size, 2, 'no duplicate task refs after repeated history merges')
})

test('cancelTask calls preload bridge and surfaces failure message via toast path without throwing', async () => {
  reset()
  const calls: string[] = []
  ;(globalThis as unknown as { window?: unknown }).window = {
    api: {
      cancelTask: async (taskId: string) => {
        calls.push(taskId)
        return { ok: taskId !== 'bad', message: taskId === 'bad' ? '任务不存在：bad' : '已中止' }
      },
    },
  }
  try {
    await useChatStore.getState().cancelTask('t-ok')
    await useChatStore.getState().cancelTask('bad')
    assert.deepEqual(calls, ['t-ok', 'bad'])
  } finally {
    delete (globalThis as unknown as { window?: unknown }).window
  }
})

test('interleaved A/B/C sends keep B/C waiting when A streams/finishes or notice arrives', async () => {
  reset()
  useChatStore.setState({ currentSessionId: 'sess-abc', pendingReplies: {}, awaitingReply: false })
  const calls: Array<{ clientMessageId?: string; targetSessionId?: string }> = []
  const pendingInvokes = new Map<string, (v: { messageId: string }) => void>()
  ;(globalThis as unknown as { window?: unknown }).window = {
    setTimeout,
    clearTimeout,
    api: {
      sendChatMessage: (_text: string, _s?: string[], _a?: unknown, options?: { clientMessageId?: string }) =>
        new Promise<{ messageId: string }>((resolve) => {
          calls.push(options ?? {})
          if (options?.clientMessageId) pendingInvokes.set(options.clientMessageId, resolve)
        }),
    },
  }
  try {
    useChatStore.getState().sendMessage('A')
    useChatStore.getState().sendMessage('B')
    useChatStore.getState().sendMessage('C')
    const ids = calls.map((c) => c.clientMessageId)
    assert.equal(ids.length, 3)
    assert.ok(ids.every((x) => typeof x === 'string' && x.length > 0))
    assert.equal(new Set(ids).size, 3, 'each send preallocates a distinct reply id')
    assert.ok(
      calls.every((c) => c.targetSessionId === 'sess-abc'),
      'target session id sent on each request'
    )
    const [idA, idB, idC] = ids as [string, string, string]
    assert.deepEqual(Object.keys(useChatStore.getState().pendingReplies).sort(), [idA, idB, idC].sort())
    assert.equal(useChatStore.getState().awaitingReply, true)

    useChatStore.getState().applyChatChunk({ messageId: idA, delta: 'A 的回答', done: false })
    useChatStore.getState().applyChatChunk({ messageId: idA, delta: '', done: true, stopReason: 'stop' })
    useChatStore.getState().applyChatNotice({ kind: 'extension-warning', message: '扩展诊断提示' })
    useChatStore.getState().applyChatStream({ key: `${idA}:t1`, phase: 'start', toolName: 'bash' })
    useChatStore.getState().applyChatThinking({ key: `${idA}:0`, phase: 'start' })

    let st = useChatStore.getState()
    assert.equal(st.pendingReplies[idA], undefined, 'A first output clears only A')
    assert.ok(st.pendingReplies[idB] && st.pendingReplies[idC], 'B and C still waiting')
    assert.equal(st.awaitingReply, true)

    useChatStore.getState().applyChatThinking({ key: `${idB}:0`, phase: 'start' })
    st = useChatStore.getState()
    assert.equal(st.pendingReplies[idB], undefined, 'B own thinking clears B')
    assert.ok(st.pendingReplies[idC], 'C still waiting after B starts')
    assert.equal(st.awaitingReply, true)

    useChatStore.getState().applyChatChunk({ messageId: idC, delta: '', done: true, stopReason: 'stop' })
    st = useChatStore.getState()
    assert.deepEqual(st.pendingReplies, {})
    assert.equal(st.awaitingReply, false)

    for (const [id, resolve] of pendingInvokes) {
      resolve({ messageId: id })
    }
    await new Promise((r) => setTimeout(r, 5))
    st = useChatStore.getState()
    assert.deepEqual(st.pendingReplies, {})
    assert.equal(st.awaitingReply, false)
  } finally {
    delete (globalThis as unknown as { window?: unknown }).window
  }
})

test('first chunk or done before send confirmation never resurrects pending state; one failure only fails itself', async () => {
  reset()
  useChatStore.setState({ currentSessionId: 'sess-f', pendingReplies: {}, awaitingReply: false })
  const invokers = new Map<string, { resolve: (v: { messageId: string }) => void; reject: (e: Error) => void }>()
  ;(globalThis as unknown as { window?: unknown }).window = {
    setTimeout,
    clearTimeout,
    api: {
      sendChatMessage: (_t: string, _s?: string[], _a?: unknown, options?: { clientMessageId?: string }) =>
        new Promise<{ messageId: string }>((resolve, reject) => {
          if (options?.clientMessageId) invokers.set(options.clientMessageId, { resolve, reject })
        }),
    },
  }
  try {
    useChatStore.getState().sendMessage('早到终态')
    useChatStore.getState().sendMessage('稍后失败')
    const [idA, idB] = [...invokers.keys()]
    useChatStore.getState().applyChatChunk({ messageId: idA, delta: '完整回复', done: true, stopReason: 'stop' })
    invokers.get(idA)!.resolve({ messageId: idA })
    invokers.get(idB)!.reject(new Error('会话已切换，消息未发送'))
    await new Promise((r) => setTimeout(r, 5))

    const st = useChatStore.getState()
    assert.deepEqual(st.pendingReplies, {}, 'late confirmation and failed invoke both clean only their own entry')
    assert.equal(st.awaitingReply, false)
  } finally {
    delete (globalThis as unknown as { window?: unknown }).window
  }
})

test('one send rejection leaves later sends pending; switchSession asks confirmation with count and confirms via action', async () => {
  reset()
  useChatStore.setState({ currentSessionId: 'sess-c', pendingReplies: {}, awaitingReply: false })
  const invokers = new Map<string, { resolve: (v: { messageId: string }) => void; reject: (e: Error) => void }>()
  const switchArgs: Array<[string, boolean | undefined]> = []
  ;(globalThis as unknown as { window?: unknown }).window = {
    setTimeout,
    clearTimeout,
    api: {
      sendChatMessage: (_t: string, _s?: string[], _a?: unknown, options?: { clientMessageId?: string }) =>
        new Promise<{ messageId: string }>((resolve, reject) => {
          if (options?.clientMessageId) invokers.set(options.clientMessageId, { resolve, reject })
        }),
      switchChatSession: async (id: string, confirmCancelPending?: boolean) => {
        switchArgs.push([id, confirmCancelPending])
        if (!confirmCancelPending) return { switched: false, pendingCount: 2 }
        return { switched: true }
      },
    },
  }
  try {
    useChatStore.getState().sendMessage('会失败的')
    useChatStore.getState().sendMessage('继续等的')
    const [badId, goodId] = [...invokers.keys()]
    invokers.get(badId)!.reject(new Error('网络中断'))
    await new Promise((r) => setTimeout(r, 5))
    let st = useChatStore.getState()
    assert.equal(st.pendingReplies[badId], undefined)
    assert.ok(st.pendingReplies[goodId], 'later send remains pending after earlier failure')
    assert.equal(st.awaitingReply, true)

    await useChatStore.getState().switchSession('target-sess')
    assert.equal(useChatStore.getState().currentSessionId, 'sess-c', 'stays on current session before confirmation')
    const { useToastStore } = await import('@/components/motion/toast')
    const toastRec = useToastStore.getState().active
    assert.ok(toastRec && toastRec.kind === 'action', 'action toast shown for pending confirmation')
    assert.ok(toastRec.message.includes('2'), 'toast states how many follow-ups will be cancelled')
    if (toastRec.kind === 'action') await toastRec.action.onClick()
    await new Promise((r) => setTimeout(r, 5))
    assert.deepEqual(switchArgs, [
      ['target-sess', undefined],
      ['target-sess', true],
    ])
  } finally {
    delete (globalThis as unknown as { window?: unknown }).window
  }
})
