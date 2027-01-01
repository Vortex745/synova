// Proactive target resolution, desktop fallback tracker (Q22), and delivery. Zero LLM imports or calls.

import type { ImChannel } from '../../shared/protocol.ts'
import type { ImBindingRow, StoredImConfig } from '../im/types.ts'
import type { ProactiveDeliveryResult, ProactiveTarget } from './types.ts'

export class DesktopFallbackTracker {
  private windowClosed = false
  private reusableSessionId: string | null = null

  onWindowClosed(): void {
    this.windowClosed = true
    this.reusableSessionId = null
  }

  onWindowShown(): void {
    this.windowClosed = false
  }

  peekReusableSessionId(hasSession: (id: string) => boolean): string | null {
    if (this.windowClosed || !this.reusableSessionId) return null
    return hasSession(this.reusableSessionId) ? this.reusableSessionId : null
  }

  resolveSession(
    title: string,
    deps: {
      hasSession: (id: string) => boolean
      createSession: (title: string) => { id: string }
    }
  ): string {
    if (!this.windowClosed && this.reusableSessionId && deps.hasSession(this.reusableSessionId)) {
      return this.reusableSessionId
    }
    const created = deps.createSession(title)
    if (!this.windowClosed) {
      this.reusableSessionId = created.id
    }
    return created.id
  }
}

export function sameProactiveTarget(a: ProactiveTarget | null, b: ProactiveTarget | null): boolean {
  if (!a || !b) return false
  return a.channel === b.channel && a.chatId === b.chatId && a.sessionId === b.sessionId
}

export function resolveProactiveTarget(deps: {
  imConfig: Pick<StoredImConfig, 'enabled' | 'allowlist' | 'wechat' | 'qq'>
  bindings: readonly ImBindingRow[]
  hasProactiveContext: (channel: ImChannel, chatId: string) => boolean
  tracker: DesktopFallbackTracker
  hasSession: (id: string) => boolean
}): ProactiveTarget {
  const { imConfig, bindings, hasProactiveContext, tracker, hasSession } = deps

  if (imConfig.enabled) {
    const channelOrder: ReadonlyArray<ImChannel> = ['wechat', 'qq']
    for (const channel of channelOrder) {
      const enabled = channel === 'wechat' ? imConfig.wechat.enabled : imConfig.qq.enabled
      if (!enabled) continue
      const allowlist = imConfig.allowlist[channel].map((id) => id.trim()).filter(Boolean)
      if (allowlist.length === 0) continue
      const allowSet = new Set(allowlist)

      const candidateBindings = bindings
        .filter((b) => {
          if (b.channel !== channel) return false
          if (!allowSet.has(b.externalChatId)) return false
          if (channel === 'qq' && b.replyContext.chatKind !== 'c2c') return false
          return true
        })
        .sort((a, b) => {
          if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1
          return a.externalChatId < b.externalChatId ? -1 : a.externalChatId > b.externalChatId ? 1 : 0
        })

      for (const binding of candidateBindings) {
        if (hasProactiveContext(channel, binding.externalChatId)) {
          return {
            channel,
            chatId: binding.externalChatId,
            sessionId: binding.sessionId,
            ...(channel === 'qq' ? { chatKind: 'c2c' as const } : {}),
          }
        }
      }

      const nonPrivateQqChatIds = new Set(
        channel === 'qq'
          ? bindings.filter((b) => b.channel === 'qq' && b.replyContext.chatKind !== 'c2c').map((b) => b.externalChatId)
          : []
      )

      for (const userId of allowlist) {
        if (channel === 'qq' && nonPrivateQqChatIds.has(userId)) continue
        if (hasProactiveContext(channel, userId)) {
          return {
            channel,
            chatId: userId,
            sessionId: null,
            ...(channel === 'qq' ? { chatKind: 'c2c' as const } : {}),
          }
        }
      }
    }
  }

  return {
    channel: 'desktop',
    chatId: 'desktop',
    sessionId: tracker.peekReusableSessionId(hasSession),
  }
}

export type ImDetailedSendResult =
  | { status: 'sent'; deliveryId: string }
  | { status: 'failed'; reason?: string; error: string }
  | { status: 'uncertain'; deliveryId: string; error: string }

export interface DeliverProactiveDeps {
  target: ProactiveTarget
  deliveryId: string
  eventId: string
  title: string
  text: string
  createdAt: string
  fallbackTitle: string
  tracker: DesktopFallbackTracker
  pushImDetailed: (target: ProactiveTarget, text: string, deliveryId: string) => Promise<ImDetailedSendResult>
  hasSession: (id: string) => boolean
  createSession: (title: string) => { id: string }
  appendProactiveMessage: (params: {
    sessionId: string
    deliveryId: string
    eventId?: string
    text: string
    createdAt?: string
  }) => Promise<{ appended: boolean; reason?: 'paused' | 'busy' | 'duplicate' | 'missing' }>
  onSessionsChanged: () => void
  pushLiveProactiveMessage: (sessionId: string, deliveryId: string, text: string) => void
  shouldShowNotification: () => boolean
  showNotification: (params: { title: string; body: string; onClick: () => void }) => void
  onNotificationClick: (sessionId: string) => void
}

export async function deliverProactiveMessage(deps: DeliverProactiveDeps): Promise<ProactiveDeliveryResult> {
  const { target, deliveryId, eventId, text, title, createdAt } = deps

  if (target.channel === 'wechat' || target.channel === 'qq') {
    let result: ImDetailedSendResult
    try {
      result = await deps.pushImDetailed(target, text, deliveryId)
    } catch (err) {
      return {
        status: 'uncertain',
        deliveryId,
        error: err instanceof Error ? err.message : String(err),
        channel: target.channel,
        targetChatId: target.chatId,
        sessionId: target.sessionId,
      }
    }
    if (result.status === 'sent') {
      return {
        status: 'sent',
        deliveryId: result.deliveryId,
        channel: target.channel,
        targetChatId: target.chatId,
        sessionId: target.sessionId,
      }
    }
    if (result.status === 'uncertain') {
      return {
        status: 'uncertain',
        deliveryId: result.deliveryId,
        error: result.error,
        channel: target.channel,
        targetChatId: target.chatId,
        sessionId: target.sessionId,
      }
    }
    return {
      status: 'failed',
      error: result.error,
      channel: target.channel,
      ...(result.reason ? { reason: result.reason } : {}),
    }
  }

  let sessionId: string
  try {
    sessionId = deps.tracker.resolveSession(deps.fallbackTitle, {
      hasSession: deps.hasSession,
      createSession: deps.createSession,
    })
  } catch (err) {
    return {
      status: 'failed',
      channel: 'desktop',
      reason: 'session-create-failed',
      error: err instanceof Error ? err.message : String(err),
    }
  }

  let appended: { appended: boolean; reason?: 'paused' | 'busy' | 'duplicate' | 'missing' }
  try {
    appended = await deps.appendProactiveMessage({
      sessionId,
      deliveryId,
      eventId,
      text,
      createdAt,
    })
  } catch (err) {
    return {
      status: 'uncertain',
      deliveryId,
      channel: 'desktop',
      targetChatId: 'desktop',
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    }
  }
  if (!appended.appended && appended.reason !== 'duplicate') {
    return {
      status: 'failed',
      channel: 'desktop',
      reason: appended.reason,
      error: `Desktop append blocked: ${appended.reason ?? 'unknown'}`,
    }
  }

  try {
    deps.onSessionsChanged()
    if (appended.appended) {
      deps.pushLiveProactiveMessage(sessionId, deliveryId, text)
    }
    if (deps.shouldShowNotification()) {
      deps.showNotification({
        title,
        body: text,
        onClick: () => deps.onNotificationClick(sessionId),
      })
    }
  } catch {
    // Message is already written; notification/UI errors must not flip delivery outcome.
  }
  return {
    status: 'sent',
    deliveryId,
    channel: 'desktop',
    targetChatId: 'desktop',
    sessionId,
  }
}
