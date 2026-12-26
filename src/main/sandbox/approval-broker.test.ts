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
})
