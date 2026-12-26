import { describe, expect, it } from 'vitest'
import type { ChatApprovalRequestEvent } from '../../shared/protocol.ts'
import { createApprovalBroker } from './approval-broker.ts'

describe('approval broker', () => {
  it('emits pending then approved/rejected and resolves promise idempotently', async () => {
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => events.push(event))

    const p1 = broker.requestApproval({
      taskId: 't-1',
      taskTitle: '测试任务',
      toolName: 'bash',
      risk: 'high',
      summary: '删除任务目录外文件',
      commandOrPath: 'rm -rf ../outside.txt',
      reason: '超出任务目录',
    })

    expect(events).toHaveLength(1)
    expect(events[0]!.status).toBe('pending')
    expect(broker.listPending()).toHaveLength(1)

    const id = events[0]!.id
    expect(broker.resolveApproval(id, 'allow')).toBe(true)
    expect(broker.resolveApproval(id, 'deny')).toBe(false)
    await expect(p1).resolves.toBe('allow')
    expect(events).toHaveLength(2)
    expect(events[1]!.status).toBe('approved')
    expect(broker.listPending()).toHaveLength(0)
  })

  it('auto-approves all pending requests when switching to full-access', async () => {
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => events.push(event))

    const p = broker.requestApproval({
      taskId: 't-2',
      taskTitle: '任务二',
      toolName: 'bash',
      risk: 'critical',
      summary: '高危命令',
      commandOrPath: 'rm -rf /',
      reason: '危险',
    })

    broker.approveAllPending()
    await expect(p).resolves.toBe('allow')
    expect(events.at(-1)?.status).toBe('approved')
    expect(broker.listPending()).toHaveLength(0)
  })

  it('aborts pending request cleanly when worker signal aborts', async () => {
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => events.push(event))
    const controller = new AbortController()

    const p = broker.requestApproval({
      taskId: 't-3',
      taskTitle: '任务三',
      toolName: 'bash',
      risk: 'high',
      summary: '删除外部文件',
      commandOrPath: 'rm -rf ../x',
      reason: '越界',
      signal: controller.signal,
    })

    controller.abort()
    await expect(p).resolves.toBe('deny')
    expect(events.at(-1)?.status).toBe('aborted')
    expect(broker.listPending()).toHaveLength(0)
  })

  it('auto-denies with timed_out when timeoutMs expires', async () => {
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => events.push(event))

    const p = broker.requestApproval({
      taskId: 't-timeout',
      taskTitle: '超时任务',
      toolName: 'bash',
      risk: 'high',
      summary: '外部写入',
      commandOrPath: 'echo x > ../a.txt',
      reason: '越界写入',
      sessionId: 'sess-im-1',
      source: 'wechat',
      timeoutMs: 30,
    })

    expect(events[0]?.shortCode).toBe('A1')
    expect(events[0]?.source).toBe('wechat')
    expect(events[0]?.expiresAt).toBeTruthy()
    await expect(p).resolves.toBe('deny')
    expect(events.at(-1)?.status).toBe('timed_out')
    expect(broker.listPending('sess-im-1')).toHaveLength(0)
  })

  it('resolves by session unambiguously or requires shortCode when multiple pending', async () => {
    const subEvents: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker()
    const unsubscribe = broker.subscribe((event) => subEvents.push(event))

    const p1 = broker.requestApproval({
      taskId: 't-a',
      taskTitle: '任务 A',
      toolName: 'bash',
      risk: 'high',
      summary: '操作 A',
      commandOrPath: 'rm ../a',
      reason: '高危',
      sessionId: 'sess-1',
      source: 'wechat',
    })
    const p2 = broker.requestApproval({
      taskId: 't-b',
      taskTitle: '任务 B',
      toolName: 'bash',
      risk: 'high',
      summary: '操作 B',
      commandOrPath: 'rm ../b',
      reason: '高危',
      sessionId: 'sess-1',
      source: 'wechat',
    })

    const ambiguous = broker.resolveBySession('sess-1', 'allow')
    expect(ambiguous.kind).toBe('ambiguous')

    const byCode = broker.resolveBySession('sess-1', 'allow', '#a1')
    expect(byCode.kind).toBe('resolved')
    await expect(p1).resolves.toBe('allow')

    // 仅剩一条待审批时无需编号即可直接拒绝
    const single = broker.resolveBySession('sess-1', 'deny')
    expect(single.kind).toBe('resolved')
    await expect(p2).resolves.toBe('deny')
    expect(subEvents.length).toBeGreaterThanOrEqual(4)
    unsubscribe()
  })
})
