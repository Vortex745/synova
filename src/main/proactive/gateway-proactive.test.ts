import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { ImChannel, ImChannelRuntimeView } from '../../shared/protocol.ts'
import { createSessionHub } from '../chat/session-hub.ts'
import { createTestDb } from '../db/test-db.ts'
import { createImGateway } from '../im/gateway.ts'
import { ensureImTables, getImConfig, saveImConfig, upsertImBinding } from '../im/store.ts'
import { ImExplicitFailureError, type ImAdapter, type InboundMessage } from '../im/types.ts'
import { createApprovalBroker } from '../sandbox/approval-broker.ts'
import { createTaskDispatcher } from '../tasks/dispatcher.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-im-proactive-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeHarness(nowMs = Date.parse('2027-01-05T12:00:00.000Z')) {
  const dir = makeTempDir()
  const db = createTestDb()
  ensureImTables(db)
  const approvalBroker = createApprovalBroker(() => {})
  const receivedTexts: string[] = []
  const sessionHub = createSessionHub({
    desktopCallbacks: {
      onChunk: () => {},
      onNotice: () => {},
      onStreamEvent: () => {},
      onThinking: () => {},
      onCompaction: () => {},
      onContext: () => {},
      onCheckpoint: () => {},
    },
    buildRouterOptions: ({ sessionId, newSession, callbacks }) => ({
      mode: 'fake',
      agentDir: dir,
      sessionCwd: dir,
      cwd: dir,
      sessionDir: dir,
      newSession,
      resumeSessionId: sessionId,
      fakeStreamDelayMs: 0,
      onChunk: callbacks.onChunk,
      onNotice: callbacks.onNotice,
    }),
  })
  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot: dir,
    agentDir: dir,
    workerMode: 'fake',
    runWorker: async () => ({ status: 'done', report: 'ok' }),
    getSandboxMode: () => 'review',
    requestApproval: async () => 'allow',
    abortApprovals: () => {},
    onTaskReport: () => {},
    onTaskEvent: () => {},
    onNotice: () => {},
  })
  const conversationEvents: Array<[ImChannel, number]> = []
  const gateway = createImGateway({
    db,
    sessionHub,
    approvalBroker,
    dispatcher,
    getConfigRevision: () => 1,
    now: () => nowMs,
    wrapUserMessage: (text) => {
      receivedTexts.push(text)
      return `<wrapped>${text}</wrapped>`
    },
    onConversationSent: (channel, ms) => conversationEvents.push([channel, ms]),
  })
  return { db, gateway, sessionHub, receivedTexts, conversationEvents }
}

function makeAdapter(
  channel: ImChannel,
  overrides: Partial<ImAdapter> = {}
): ImAdapter & { sent: Array<{ chatId: string; text: string }> } {
  const sent: Array<{ chatId: string; text: string }> = []
  return {
    channel,
    maxChunkChars: 10,
    sent,
    start: async () => {},
    stop: async () => {},
    getRuntimeStatus: (): ImChannelRuntimeView => ({
      channel,
      enabled: true,
      configured: true,
      state: 'connected',
    }),
    hasProactiveContext: () => true,
    sendText: async (chatId, text) => {
      sent.push({ chatId, text })
    },
    ...overrides,
  }
}

describe('im gateway proactive contract', () => {
  test('enforces allowlist, QQ c2c-only, hasProactiveContext, explicit vs uncertain failure semantics', async () => {
    const h = makeHarness()
    const cfg = getImConfig(h.db)
    cfg.enabled = true
    cfg.wechat.enabled = true
    cfg.qq.enabled = true
    cfg.allowlist.wechat = ['wx-ok']
    cfg.allowlist.qq = ['qq-c2c', 'qq-group']
    saveImConfig(h.db, cfg)

    upsertImBinding(h.db, {
      channel: 'qq',
      externalChatId: 'qq-group',
      sessionId: 'sess-g',
      replyContext: { chatKind: 'group' },
    })

    const wxAdapter = makeAdapter('wechat', {
      hasProactiveContext: (chatId) => chatId === 'wx-ok',
    })
    const qqAdapter = makeAdapter('qq', { maxChunkChars: 100 })
    h.gateway.registerAdapter(wxAdapter)
    h.gateway.registerAdapter(qqAdapter)

    assert.equal(h.gateway.hasProactiveContext('wechat', 'wx-ok'), true)
    assert.equal(h.gateway.hasProactiveContext('wechat', 'wx-nope'), false)
    assert.equal(h.gateway.hasProactiveContext('qq', 'qq-group'), false)
    assert.equal(h.gateway.hasProactiveContext('qq', 'qq-c2c'), true)

    assert.equal(
      (await h.gateway.pushProactiveTextDetailed({ channel: 'wechat', chatId: 'wx-nope' }, 'hi', 'd1')).status,
      'failed'
    )
    assert.equal(
      (await h.gateway.pushProactiveTextDetailed({ channel: 'qq', chatId: 'qq-group', chatKind: 'group' }, 'hi', 'd2'))
        .status,
      'failed'
    )
    assert.equal(
      (await h.gateway.pushProactiveTextDetailed({ channel: 'qq', chatId: 'qq-c2c' }, 'hi', 'd3')).status,
      'failed'
    )
    assert.equal(
      (await h.gateway.pushProactiveTextDetailed({ channel: 'qq', chatId: 'qq-c2c', chatKind: 'c2c' }, 'hi', 'd4'))
        .status,
      'sent'
    )

    // Explicit failure on chunk 0 -> failed.
    const explicitWx = makeAdapter('wechat', {
      maxChunkChars: 100,
      sendText: async () => {
        throw new ImExplicitFailureError('no token', 'no-context')
      },
    })
    h.gateway.registerAdapter(explicitWx)
    const expRes = await h.gateway.pushProactiveTextDetailed({ channel: 'wechat', chatId: 'wx-ok' }, 'hi', 'd5')
    assert.equal(expRes.status, 'failed')

    // Ambiguous network error -> uncertain.
    const timeoutWx = makeAdapter('wechat', {
      maxChunkChars: 100,
      sendText: async () => {
        throw new Error('request timed out')
      },
    })
    h.gateway.registerAdapter(timeoutWx)
    const uncRes = await h.gateway.pushProactiveTextDetailed({ channel: 'wechat', chatId: 'wx-ok' }, 'hi', 'd6')
    assert.equal(uncRes.status, 'uncertain')

    // Multi-chunk failure after chunk 0 already succeeded -> uncertain even if error is explicit.
    let count = 0
    const partialWx = makeAdapter('wechat', {
      maxChunkChars: 64,
      sendText: async () => {
        count += 1
        if (count === 2) throw new ImExplicitFailureError('4xx on chunk 2', 'http-400')
      },
    })
    h.gateway.registerAdapter(partialWx)
    const partialRes = await h.gateway.pushProactiveTextDetailed(
      { channel: 'wechat', chatId: 'wx-ok' },
      'a'.repeat(100),
      'd7'
    )
    assert.equal(partialRes.status, 'uncertain')

    // Existing automation pushProactiveText remains unchanged.
    const okWx = makeAdapter('wechat', { maxChunkChars: 100 })
    h.gateway.registerAdapter(okWx)
    const autoRes = await h.gateway.pushProactiveText({ channel: 'wechat', chatId: 'wx-ok', label: 'WX' }, 'auto-msg')
    assert.deepEqual(autoRes, { ok: true })

    await h.gateway.stopAll()
    h.sessionHub.disposeAll()
  })

  test('wrapUserMessage and onConversationSent fire only for normal authorized messages, not slash commands', async () => {
    const nowMs = Date.parse('2027-01-05T12:00:00.000Z')
    const h = makeHarness(nowMs)
    const cfg = getImConfig(h.db)
    cfg.enabled = true
    cfg.wechat.enabled = true
    cfg.allowlist.wechat = ['wx-1']
    saveImConfig(h.db, cfg)
    const wx = makeAdapter('wechat', { maxChunkChars: 500 })
    h.gateway.registerAdapter(wx)

    const baseMsg: Omit<InboundMessage, 'messageId' | 'text'> = {
      channel: 'wechat',
      chatId: 'wx-1',
      senderId: 'wx-1',
      isGroup: false,
      mentionedBot: true,
      replyContext: { userId: 'wx-1' },
      receivedAt: new Date(nowMs).toISOString(),
    }

    await h.gateway.handleInbound({ ...baseMsg, messageId: 'm1', text: '/help' })
    assert.equal(h.conversationEvents.length, 0)
    assert.equal(h.receivedTexts.length, 0)

    await h.gateway.handleInbound({ ...baseMsg, messageId: 'm2', text: '你好' })
    assert.deepEqual(h.conversationEvents, [['wechat', nowMs]])
    assert.deepEqual(h.receivedTexts, ['你好'])

    await h.gateway.stopAll()
    h.sessionHub.disposeAll()
  })
})
