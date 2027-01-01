import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import type { ImChannel, ImChannelRuntimeView } from '../../shared/protocol.ts'
import { createSessionHub } from '../chat/session-hub.ts'
import { createTestDb } from '../db/test-db.ts'
import { createApprovalBroker } from '../sandbox/approval-broker.ts'
import { createTaskDispatcher } from '../tasks/dispatcher.ts'
import { getTask } from '../tasks/store.ts'
import { createSqlWechatStorage } from './adapters/wechat.ts'
import { createImGateway } from './gateway.ts'
import { parseApprovalCommand, splitTextChunks } from './markdown.ts'
import {
  ensureImTables,
  getImBinding,
  getImConfig,
  listImPushTargets,
  listPendingPairings,
  resolvePairing,
  saveImConfig,
  upsertImBinding,
} from './store.ts'
import type { ImAdapter, InboundMessage } from './types.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-im-gw-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createMockAdapter(
  channel: ImChannel,
  maxChunkChars = 2000
): {
  adapter: ImAdapter
  sent: Array<{ chatId: string; text: string; replyContext: Record<string, string> }>
  typingCount: () => number
} {
  const sent: Array<{ chatId: string; text: string; replyContext: Record<string, string> }> = []
  let typing = 0
  let running = false
  const adapter: ImAdapter = {
    channel,
    maxChunkChars,
    async start() {
      running = true
    },
    async stop() {
      running = false
    },
    getRuntimeStatus(): ImChannelRuntimeView {
      return {
        channel,
        enabled: running,
        configured: true,
        state: running ? 'connected' : 'disconnected',
      }
    },
    async sendTyping() {
      typing += 1
    },
    async sendText(chatId, text, replyContext) {
      sent.push({ chatId, text, replyContext })
    },
  }
  return { adapter, sent, typingCount: () => typing }
}

function makeHarness(clockRef?: { now: number }) {
  const dir = makeTempDir()
  const db = createTestDb()
  ensureImTables(db)
  const cfg = getImConfig(db)
  cfg.enabled = true
  cfg.wechat.enabled = true
  cfg.qq.enabled = true
  saveImConfig(db, cfg)

  const approvalBroker = createApprovalBroker()
  const hub = createSessionHub({
    desktopCallbacks: {
      onChunk: () => {},
      onNotice: () => {},
      onStreamEvent: () => {},
      onThinking: () => {},
      onCompaction: () => {},
      onContext: () => {},
      onCheckpoint: () => {},
    },
    buildRouterOptions: ({ source, sessionId, newSession, uiBlocksEnabled, callbacks, getBoundSessionId }) => ({
      mode: 'fake',
      cwd: dir,
      agentDir: dir,
      sessionDir: dir,
      resumeSessionId: sessionId,
      newSession,
      uiBlocksEnabled,
      onDispatchTask: (input) =>
        dispatcher.handleDispatch({
          ...input,
          sessionId: getBoundSessionId(),
          source,
        }),
      onChunk: callbacks.onChunk,
      onNotice: callbacks.onNotice,
      onStreamEvent: callbacks.onStreamEvent,
      onThinking: callbacks.onThinking,
      onCompaction: callbacks.onCompaction,
      onContext: callbacks.onContext,
      onCheckpoint: callbacks.onCheckpoint,
      onTurnSettled: callbacks.onTurnSettled,
    }),
  })

  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot: join(dir, 'workspace'),
    agentDir: dir,
    workerMode: 'fake',
    requestApproval: approvalBroker.requestApproval,
    resolveRouter: (sessionId) => hub.resolveRouterForSession(sessionId),
    onTaskEvent: () => {},
    onNotice: () => {},
  })

  const gateway = createImGateway({
    db,
    sessionHub: hub,
    approvalBroker,
    dispatcher,
    getConfigRevision: () => 1,
    now: clockRef ? () => clockRef.now : undefined,
  })

  return { db, hub, approvalBroker, dispatcher, gateway }
}

describe('im gateway end-to-end behavior', () => {
  it('enforces default-deny pairing, dedup, group mention gate, independent sessions, and /new + /status', async () => {
    const h = makeHarness()
    const wx = createMockAdapter('wechat')
    h.gateway.registerAdapter(wx.adapter)

    try {
      const msgBase: InboundMessage = {
        channel: 'wechat',
        messageId: 'm-1',
        chatId: 'u-wx-1',
        senderId: 'u-wx-1',
        isGroup: false,
        mentionedBot: true,
        text: '你好 Synova',
        replyContext: { userId: 'u-wx-1' },
        receivedAt: new Date().toISOString(),
      }

      // 1. 陌生发送者被拦截并收到 6 位配对码
      await h.gateway.handleInbound(msgBase)
      assert.equal(wx.sent.length, 1)
      assert.ok(wx.sent[0]!.text.includes('配对码：'))
      const pending = listPendingPairings(h.db)
      assert.equal(pending.length, 1)
      assert.equal(pending[0]!.code.length, 6)

      // 2. 相同 messageId 去重不重复回复
      await h.gateway.handleInbound(msgBase)
      assert.equal(wx.sent.length, 1)

      // 3. 桌面端批准配对码 -> 加入白名单
      const approved = resolvePairing(h.db, pending[0]!.code, 'approved')
      assert.equal(approved.ok, true)
      assert.equal(listPendingPairings(h.db).length, 0)

      // 4. 群聊未 @机器人 时静默忽略
      await h.gateway.handleInbound({
        ...msgBase,
        messageId: 'm-group-ignored',
        chatId: 'group-1',
        isGroup: true,
        mentionedBot: false,
        text: '群里随便聊聊',
      })
      assert.equal(wx.sent.length, 1)

      // 5. 授权后发消息：创建独立会话、发 typing 并收到真实回复
      await h.gateway.handleInbound({ ...msgBase, messageId: 'm-2', text: '测试第一轮' })
      assert.equal(wx.typingCount(), 1)
      assert.equal(wx.sent.length, 2)
      assert.ok(wx.sent[1]!.text.includes('测试第一轮'))
      const binding1 = getImBinding(h.db, 'wechat', 'u-wx-1')
      assert.ok(binding1?.sessionId)

      // 6. /status 不进入模型直接返回状态
      await h.gateway.handleInbound({ ...msgBase, messageId: 'm-3', text: '/status' })
      assert.ok(wx.sent.at(-1)!.text.includes(`会话 ID：${binding1!.sessionId.slice(0, 8)}`))

      // 7. /new 切换至新独立会话
      await h.gateway.handleInbound({ ...msgBase, messageId: 'm-4', text: '/new' })
      const binding2 = getImBinding(h.db, 'wechat', 'u-wx-1')
      assert.ok(binding2?.sessionId)
      assert.notEqual(binding2!.sessionId, binding1!.sessionId)
    } finally {
      await h.gateway.stopAll()
      h.hub.disposeAll()
      h.db.$client.close()
    }
  })

  it('routes high-risk approval prompts to IM and settles via text commands or timeout auto-deny', async () => {
    const h = makeHarness()
    const qq = createMockAdapter('qq')
    h.gateway.registerAdapter(qq.adapter)

    const cfg = getImConfig(h.db)
    cfg.allowlist.qq = ['openid-1']
    saveImConfig(h.db, cfg)

    try {
      // 先发一条消息建立绑定会话
      await h.gateway.handleInbound({
        channel: 'qq',
        messageId: 'q-1',
        chatId: 'openid-1',
        senderId: 'openid-1',
        isGroup: false,
        mentionedBot: true,
        text: '建立会话',
        replyContext: { msgId: 'q-1', receivedAt: new Date().toISOString() },
        receivedAt: new Date().toISOString(),
      })
      const binding = getImBinding(h.db, 'qq', 'openid-1')!
      assert.ok(binding.sessionId)

      // 触发一条归属该 IM 会话的高危审批
      const decisionPromise = h.approvalBroker.requestApproval({
        taskId: 'task-im-1',
        taskTitle: '清理外部目录',
        toolName: 'bash',
        risk: 'high',
        summary: '删除外部文件',
        commandOrPath: 'rm -rf ../secret.txt',
        reason: '越界删除',
        sessionId: binding.sessionId,
        source: 'qq',
        timeoutMs: 60_000,
      })

      await new Promise((r) => setTimeout(r, 20))
      assert.ok(qq.sent.some((m) => m.text.includes('高危操作待确认 #A1')))

      // 用户在 QQ 回复「拒绝」-> 前置拦截结算，不进 LLM
      const beforeCount = qq.sent.length
      await h.gateway.handleInbound({
        channel: 'qq',
        messageId: 'q-2',
        chatId: 'openid-1',
        senderId: 'openid-1',
        isGroup: false,
        mentionedBot: true,
        text: '拒绝',
        replyContext: { msgId: 'q-2', receivedAt: new Date().toISOString() },
        receivedAt: new Date().toISOString(),
      })
      assert.equal(await decisionPromise, 'deny')
      assert.equal(qq.sent.length, beforeCount + 1)
      assert.ok(qq.sent.at(-1)!.text.includes('已拒绝高危操作 #A1'))

      // 超时自动拒绝并推送超时提示
      const timeoutDecision = h.approvalBroker.requestApproval({
        taskId: 'task-im-2',
        taskTitle: '超时测试',
        toolName: 'bash',
        risk: 'critical',
        summary: '高危写入',
        commandOrPath: 'echo 1 > /etc/hosts',
        reason: '系统目录',
        sessionId: binding.sessionId,
        source: 'qq',
        timeoutMs: 30,
      })
      assert.equal(await timeoutDecision, 'deny')
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(qq.sent.some((m) => m.text.includes('已超时，系统已自动拒绝')))
    } finally {
      await h.gateway.stopAll()
      h.hub.disposeAll()
      h.db.$client.close()
    }
  })

  it('enforces per-sender rate limits and splits long markdown preserving code fences', async () => {
    const clock = { now: 100_000 }
    const h = makeHarness(clock)
    const wx = createMockAdapter('wechat')
    h.gateway.registerAdapter(wx.adapter)
    const cfg = getImConfig(h.db)
    cfg.rateLimitPerMinute = 2
    cfg.allowlist.wechat = ['u-fast']
    saveImConfig(h.db, cfg)

    try {
      for (let i = 1; i <= 3; i++) {
        await h.gateway.handleInbound({
          channel: 'wechat',
          messageId: `rl-${i}`,
          chatId: 'u-fast',
          senderId: 'u-fast',
          isGroup: false,
          mentionedBot: true,
          text: '/help',
          replyContext: { userId: 'u-fast' },
          receivedAt: new Date(clock.now).toISOString(),
        })
      }
      assert.ok(wx.sent.at(-1)!.text.includes('发送过于频繁'))

      const chunks = splitTextChunks(`标题\n\n\`\`\`ts\n${'const x = 1;\n'.repeat(30)}\`\`\``, 140)
      assert.ok(chunks.length >= 3)
      for (const chunk of chunks) {
        assert.ok(chunk.length <= 140)
        // 每个包含代码围栏的分片都应成对闭合
        const fenceCount = (chunk.match(/```/g) ?? []).length
        assert.equal(fenceCount % 2, 0)
      }
      assert.deepEqual(parseApprovalCommand('允许 #a2'), { decision: 'allow', shortCode: 'A2' })
      assert.deepEqual(parseApprovalCommand('拒绝'), { decision: 'deny' })
    } finally {
      await h.gateway.stopAll()
      h.hub.disposeAll()
      h.db.$client.close()
    }
  })

  it('persists WeChat SDK storage inside SQLite settings cleanly', async () => {
    const db = createTestDb()
    try {
      const storage = createSqlWechatStorage(db)
      await storage.set('credentials', { token: 'tok-secret-123', userId: 'wx-user' })
      assert.equal(await storage.has('credentials'), true)
      const loaded = await storage.get<{ token: string; userId: string }>('credentials')
      assert.deepEqual(loaded, { token: 'tok-secret-123', userId: 'wx-user' })
      await storage.delete('credentials')
      assert.equal(await storage.has('credentials'), false)
    } finally {
      db.$client.close()
    }
  })

  it('lists deduped IM push targets preserving QQ chatKind and delivers proactive text with degradation', async () => {
    const h = makeHarness()
    const wx = createMockAdapter('wechat', 64)
    const qq = createMockAdapter('qq', 100)
    h.gateway.registerAdapter(wx.adapter)

    const longWxId = 'wx_user_1234567890_abcdef'
    const cfg = getImConfig(h.db)
    cfg.allowlist.wechat = [longWxId, 'wx-short']
    cfg.allowlist.qq = ['qq-group-1', 'qq-c2c-2']
    saveImConfig(h.db, cfg)

    upsertImBinding(h.db, {
      channel: 'qq',
      externalChatId: 'qq-group-1',
      sessionId: 'sess-group',
      replyContext: { chatKind: 'group', msgId: 'old-msg-id' },
    })
    upsertImBinding(h.db, {
      channel: 'qq',
      externalChatId: 'qq-c2c-1',
      sessionId: 'sess-c2c',
      replyContext: { chatKind: 'c2c', msgId: 'old-msg-id' },
    })

    try {
      const targets = listImPushTargets(h.db)
      assert.deepEqual(targets, [
        { channel: 'qq', chatId: 'qq-group-1', chatKind: 'group', label: 'QQ 群聊 · qq-group-1' },
        { channel: 'qq', chatId: 'qq-c2c-1', chatKind: 'c2c', label: 'QQ 私聊 · qq-c2c-1' },
        { channel: 'wechat', chatId: longWxId, label: '微信 · wx_use…cdef' },
        { channel: 'wechat', chatId: 'wx-short', label: '微信 · wx-short' },
        { channel: 'qq', chatId: 'qq-c2c-2', chatKind: 'c2c', label: 'QQ 私聊 · qq-c2c-2' },
      ])

      // 未注册适配器降级返回 ok: false
      const missingRes = await h.gateway.pushProactiveText(targets[0]!, 'hello')
      assert.deepEqual(missingRes, { ok: false, error: 'IM 通道未注册' })

      // QQ 主动推送不携带 msgId，保留 chatKind
      h.gateway.registerAdapter(qq.adapter)
      const qqOk = await h.gateway.pushProactiveText(targets[0]!, '群聊简报')
      assert.deepEqual(qqOk, { ok: true })
      assert.deepEqual(qq.sent, [{ chatId: 'qq-group-1', text: '群聊简报', replyContext: { chatKind: 'group' } }])

      // 微信主动推送携带 userId，超长文本分段
      const longWxText = 'X'.repeat(100)
      const wxOk = await h.gateway.pushProactiveText(targets[3]!, longWxText)
      assert.deepEqual(wxOk, { ok: true })
      assert.equal(wx.sent.length, 2)
      assert.equal(wx.sent.map((m) => m.text).join(''), longWxText)
      assert.deepEqual(wx.sent[0]!.replyContext, { userId: 'wx-short' })

      // 适配器抛错时降级返回错误字符串
      h.gateway.registerAdapter({
        ...qq.adapter,
        async sendText() {
          throw new Error('network down')
        },
      })
      const failRes = await h.gateway.pushProactiveText(targets[1]!, '测试失败')
      assert.deepEqual(failRes, { ok: false, error: 'network down' })

      // 禁用通道时拒绝发送
      const disabledCfg = getImConfig(h.db)
      disabledCfg.wechat.enabled = false
      saveImConfig(h.db, disabledCfg)
      const chDisabled = await h.gateway.pushProactiveText(targets[3]!, '不应发出')
      assert.deepEqual(chDisabled, { ok: false, error: 'IM 通道未启用' })

      disabledCfg.wechat.enabled = true
      disabledCfg.enabled = false
      saveImConfig(h.db, disabledCfg)
      const globalDisabled = await h.gateway.pushProactiveText(targets[3]!, '不应发出')
      assert.deepEqual(globalDisabled, { ok: false, error: 'IM 通道未启用' })
    } finally {
      await h.gateway.stopAll()
      h.hub.disposeAll()
      h.db.$client.close()
    }
  })
})

describe('im /stop command path session scoping', () => {
  it('/stop clears session queued+running tasks and pending approvals without touching other sessions', async () => {
    const h = makeHarness()
    const qq = createMockAdapter('qq')
    h.gateway.registerAdapter(qq.adapter)
    const cfg = getImConfig(h.db)
    cfg.allowlist.qq = ['u-one', 'u-two']
    saveImConfig(h.db, cfg)

    try {
      for (const uid of ['u-one', 'u-two']) {
        await h.gateway.handleInbound({
          channel: 'qq',
          messageId: `init-${uid}`,
          chatId: uid,
          senderId: uid,
          isGroup: false,
          mentionedBot: true,
          text: '建立绑定会话',
          replyContext: { msgId: `init-${uid}`, receivedAt: new Date().toISOString() },
          receivedAt: new Date().toISOString(),
        })
      }
      const s1 = getImBinding(h.db, 'qq', 'u-one')!.sessionId
      const s2 = getImBinding(h.db, 'qq', 'u-two')!.sessionId
      assert.notEqual(s1, s2)

      const t1 = h.dispatcher.handleDispatch({
        title: '会话一运行长任务',
        prompt: '长任务 slow-stop-a',
        sessionId: s1,
        source: 'qq',
      }).taskId
      const t2 = h.dispatcher.handleDispatch({
        title: '会话一排队任务',
        prompt: '写一个 queued-stop-a.js',
        sessionId: s1,
        source: 'qq',
      }).taskId
      const tOther = h.dispatcher.handleDispatch({
        title: '会话二排队任务',
        prompt: '写一个 queued-stop-b.js',
        sessionId: s2,
        source: 'qq',
      }).taskId

      const started = Date.now()
      while (getTask(h.db, t1)?.status !== 'running' && Date.now() - started < 10000) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(getTask(h.db, t1)?.status, 'running')

      const p1 = h.approvalBroker.requestApproval({
        taskId: t1,
        taskTitle: '会话一运行长任务',
        toolName: 'bash',
        risk: 'high',
        summary: '会话一待审批',
        commandOrPath: 'echo s1',
        reason: '测试',
        sessionId: s1,
        source: 'qq',
        timeoutMs: 60_000,
      })
      const pOther = h.approvalBroker.requestApproval({
        taskId: tOther,
        taskTitle: '会话二排队任务',
        toolName: 'bash',
        risk: 'high',
        summary: '会话二待审批',
        commandOrPath: 'echo s2',
        reason: '测试',
        sessionId: s2,
        source: 'qq',
        timeoutMs: 60_000,
      })
      assert.equal(h.approvalBroker.listPending(s1).length, 1)
      assert.equal(h.approvalBroker.listPending(s2).length, 1)

      await h.gateway.handleInbound({
        channel: 'qq',
        messageId: 'stop-one',
        chatId: 'u-one',
        senderId: 'u-one',
        isGroup: false,
        mentionedBot: true,
        text: '/stop',
        replyContext: { msgId: 'stop-one', receivedAt: new Date().toISOString() },
        receivedAt: new Date().toISOString(),
      })

      assert.equal(getTask(h.db, t1)?.status, 'aborted', '/stop aborts running task of session 1')
      assert.equal(getTask(h.db, t2)?.status, 'aborted', '/stop cancels queued task of session 1')
      assert.equal(h.approvalBroker.listPending(s1).length, 0, '/stop clears session 1 approvals')
      assert.equal(await p1, 'deny')
      assert.equal(
        getTask(h.db, tOther)?.status === 'queued' || getTask(h.db, tOther)?.status === 'running',
        true,
        'other session task must not be aborted by session 1 /stop'
      )
      assert.equal(h.approvalBroker.listPending(s2).length, 1, 'other session approvals untouched')
      assert.ok(qq.sent.some((m) => m.chatId === 'u-one' && m.text.includes('已停止当前回复')))
      assert.ok(qq.sent.some((m) => m.chatId === 'u-one' && m.text.includes('后台任务')))

      await h.dispatcher.interruptSessionTasks(s2)
      h.approvalBroker.abortSessionPending(s2)
      await pOther
    } finally {
      await h.gateway.stopAll()
    }
  })
})
