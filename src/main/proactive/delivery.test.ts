import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { ImBindingRow, StoredImConfig } from '../im/types.ts'
import { deliverProactiveMessage, DesktopFallbackTracker, resolveProactiveTarget } from './delivery.ts'

function baseConfig(overrides: Partial<StoredImConfig> = {}): StoredImConfig {
  return {
    enabled: true,
    minimizeToTray: true,
    requireGroupMention: true,
    approvalTimeoutSec: 300,
    rateLimitPerMinute: 20,
    allowlist: { wechat: ['wx-1'], qq: ['qq-1'] },
    wechat: { enabled: true },
    qq: { enabled: true, appId: 'app', appSecretEnc: 'sec' },
    ...overrides,
  }
}

function binding(overrides: Partial<ImBindingRow>): ImBindingRow {
  return {
    channel: 'wechat',
    externalChatId: 'wx-1',
    sessionId: 'sess-wx-1',
    replyContext: {},
    cursorState: null,
    updatedAt: '2027-01-05T10:00:00.000Z',
    ...overrides,
  }
}

describe('proactive delivery & Q22 DesktopFallbackTracker', () => {
  test('prefers WeChat over QQ, excludes revoked accounts, QQ group/missing chatKind, and missing WeChat context', () => {
    const tracker = new DesktopFallbackTracker()

    const wechatPreferred = resolveProactiveTarget({
      imConfig: baseConfig(),
      bindings: [
        binding({ channel: 'qq', externalChatId: 'qq-1', sessionId: 'sess-qq-1', replyContext: { chatKind: 'c2c' } }),
        binding({ channel: 'wechat', externalChatId: 'wx-1', sessionId: 'sess-wx-1' }),
      ],
      hasProactiveContext: () => true,
      tracker,
      hasSession: () => true,
    })
    assert.deepEqual(wechatPreferred, { channel: 'wechat', chatId: 'wx-1', sessionId: 'sess-wx-1' })

    // Revoked WeChat binding excluded immediately; falls back to QQ c2c.
    const revokedWechat = resolveProactiveTarget({
      imConfig: baseConfig({ allowlist: { wechat: [], qq: ['qq-1'] } }),
      bindings: [
        binding({ channel: 'wechat', externalChatId: 'wx-1', sessionId: 'sess-wx-1' }),
        binding({ channel: 'qq', externalChatId: 'qq-1', sessionId: 'sess-qq-1', replyContext: { chatKind: 'c2c' } }),
      ],
      hasProactiveContext: () => true,
      tracker,
      hasSession: () => true,
    })
    assert.deepEqual(revokedWechat, { channel: 'qq', chatId: 'qq-1', sessionId: 'sess-qq-1', chatKind: 'c2c' })

    // WeChat missing context_token skips WeChat and falls back to QQ c2c.
    const missingWxCtx = resolveProactiveTarget({
      imConfig: baseConfig(),
      bindings: [
        binding({ channel: 'wechat', externalChatId: 'wx-1', sessionId: 'sess-wx-1' }),
        binding({ channel: 'qq', externalChatId: 'qq-1', sessionId: 'sess-qq-1', replyContext: { chatKind: 'c2c' } }),
      ],
      hasProactiveContext: (ch) => ch === 'qq',
      tracker,
      hasSession: () => true,
    })
    assert.equal(missingWxCtx.channel, 'qq')

    // QQ group binding and missing chatKind binding excluded -> falls back to desktop.
    const qqInvalidKind = resolveProactiveTarget({
      imConfig: baseConfig({ wechat: { enabled: false }, allowlist: { wechat: [], qq: ['qq-group', 'qq-missing'] } }),
      bindings: [
        binding({ channel: 'qq', externalChatId: 'qq-group', sessionId: 's-g', replyContext: { chatKind: 'group' } }),
        binding({ channel: 'qq', externalChatId: 'qq-missing', sessionId: 's-m', replyContext: {} }),
      ],
      hasProactiveContext: () => true,
      tracker,
      hasSession: () => false,
    })
    assert.deepEqual(qqInvalidKind, { channel: 'desktop', chatId: 'desktop', sessionId: null })
  })

  test('DesktopFallbackTracker Q22 lifecycle: reuse when shown, new on every close, new once after re-show, recreate if deleted', () => {
    const tracker = new DesktopFallbackTracker()
    const existing = new Set<string>()
    let seq = 0
    const deps = {
      hasSession: (id: string) => existing.has(id),
      createSession: () => {
        seq += 1
        const id = `fallback-${seq}`
        existing.add(id)
        return { id }
      },
    }

    assert.equal(tracker.peekReusableSessionId(deps.hasSession), null)
    const s1 = tracker.resolveSession('Synova 问候', deps)
    assert.equal(s1, 'fallback-1')
    assert.equal(tracker.resolveSession('Synova 问候', deps), 'fallback-1')

    // Deleted session is recreated.
    existing.delete('fallback-1')
    const s2 = tracker.resolveSession('Synova 问候', deps)
    assert.equal(s2, 'fallback-2')
    assert.equal(tracker.resolveSession('Synova 问候', deps), 'fallback-2')

    // Closed window: every fallback creates a brand new session.
    tracker.onWindowClosed()
    assert.equal(tracker.peekReusableSessionId(deps.hasSession), null)
    const s3 = tracker.resolveSession('Synova 问候', deps)
    const s4 = tracker.resolveSession('Synova 问候', deps)
    assert.equal(s3, 'fallback-3')
    assert.equal(s4, 'fallback-4')

    // Re-shown: first fallback creates new session, then reuses it.
    tracker.onWindowShown()
    assert.equal(tracker.peekReusableSessionId(deps.hasSession), null)
    const s5 = tracker.resolveSession('Synova 问候', deps)
    const s6 = tracker.resolveSession('Synova 问候', deps)
    assert.equal(s5, 'fallback-5')
    assert.equal(s6, 'fallback-5')
  })

  test('returns failed on explicit IM error, uncertain on ambiguous error, and notifies desktop click callback', async () => {
    const tracker = new DesktopFallbackTracker()
    const explicit = await deliverProactiveMessage({
      target: { channel: 'wechat', chatId: 'wx-1', sessionId: 's1' },
      deliveryId: 'd1',
      eventId: 'e1',
      title: 'T',
      text: 'Hello',
      createdAt: '2027-01-05T12:00:00.000Z',
      fallbackTitle: 'Synova 问候',
      tracker,
      pushImDetailed: async () => ({ status: 'failed', reason: 'no-context', error: 'no ctx' }),
      hasSession: () => true,
      createSession: () => ({ id: 'desktop-1' }),
      appendProactiveMessage: async () => ({ appended: true }),
      onSessionsChanged: () => {},
      pushLiveProactiveMessage: () => {},
      shouldShowNotification: () => false,
      showNotification: () => {},
      onNotificationClick: () => {},
    })
    assert.equal(explicit.status, 'failed')

    const uncertain = await deliverProactiveMessage({
      target: { channel: 'qq', chatId: 'qq-1', sessionId: 's1', chatKind: 'c2c' },
      deliveryId: 'd2',
      eventId: 'e1',
      title: 'T',
      text: 'Hello',
      createdAt: '2027-01-05T12:00:00.000Z',
      fallbackTitle: 'Synova 问候',
      tracker,
      pushImDetailed: async () => ({ status: 'uncertain', deliveryId: 'd2', error: 'timeout' }),
      hasSession: () => true,
      createSession: () => ({ id: 'desktop-1' }),
      appendProactiveMessage: async () => ({ appended: true }),
      onSessionsChanged: () => {},
      pushLiveProactiveMessage: () => {},
      shouldShowNotification: () => false,
      showNotification: () => {},
      onNotificationClick: () => {},
    })
    assert.equal(uncertain.status, 'uncertain')

    const clicked: string[] = []
    const live: Array<[string, string, string]> = []
    let sessionsChanged = 0
    const notificationClicks: Array<() => void> = []
    const desktopSent = await deliverProactiveMessage({
      target: { channel: 'desktop', chatId: 'desktop', sessionId: null },
      deliveryId: 'd3',
      eventId: 'e1',
      title: '问候',
      text: '新年好',
      createdAt: '2027-01-05T12:00:00.000Z',
      fallbackTitle: 'Synova 问候',
      tracker,
      pushImDetailed: async () => ({ status: 'failed', error: 'unused' }),
      hasSession: () => false,
      createSession: () => ({ id: 'desktop-new' }),
      appendProactiveMessage: async () => ({ appended: true }),
      onSessionsChanged: () => {
        sessionsChanged += 1
      },
      pushLiveProactiveMessage: (sid, did, txt) => live.push([sid, did, txt]),
      shouldShowNotification: () => true,
      showNotification: ({ onClick }) => {
        notificationClicks.push(onClick)
      },
      onNotificationClick: (sid) => clicked.push(sid),
    })
    assert.equal(desktopSent.status, 'sent')
    assert.equal(sessionsChanged, 1)
    assert.deepEqual(live, [['desktop-new', 'd3', '新年好']])
    notificationClicks[0]?.()
    assert.deepEqual(clicked, ['desktop-new'])
  })
})
