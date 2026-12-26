import { beforeEach, describe, expect, it } from 'vitest'
import type {
  ChatApprovalRequestEvent,
  ChatStatusResponse,
  SandboxApprovalDecision,
  SandboxMode,
} from '../../../shared/protocol.ts'
import { useChatStore } from './chat-store.ts'

function stubWindowApi(
  overrides: {
    sandboxMode?: SandboxMode
    pendingApprovals?: ChatApprovalRequestEvent[]
    onSetMode?: (mode: SandboxMode) => void
    onResolve?: (id: string, decision: SandboxApprovalDecision) => void
  } = {}
) {
  const status: ChatStatusResponse = {
    sessionId: 'sess-sandbox',
    thinkingTier: 'high',
    availableTiers: ['low', 'high', 'max'],
    context: { tokens: 0, window: 128000, acpEnabled: false },
    uiBlocksEnabled: true,
    sendShortcut: 'enter',
    sandboxMode: overrides.sandboxMode ?? 'review',
    pendingApprovals: overrides.pendingApprovals ?? [],
    systemPrompt: '',
    checkpoint: null,
  }
  const win = {
    api: {
      getChatStatus: async () => status,
      setSandboxMode: async (mode: SandboxMode) => {
        overrides.onSetMode?.(mode)
        return { mode }
      },
      resolveApproval: async (id: string, decision: SandboxApprovalDecision) => {
        overrides.onResolve?.(id, decision)
        return { resolved: true }
      },
    },
  }
  ;(globalThis as unknown as { window?: unknown }).window = win
}

const samplePending: ChatApprovalRequestEvent = {
  id: 'appr-1',
  taskId: 'task-1',
  taskTitle: '高危删除测试',
  toolName: 'bash',
  risk: 'high',
  summary: '删除任务目录外文件',
  commandOrPath: 'rm -rf ../outside-target.txt',
  reason: '超出当前任务目录',
  status: 'pending',
  createdAt: '2026-12-26T00:00:00.000Z',
}

beforeEach(() => {
  useChatStore.setState({
    currentSessionId: null,
    timelineRefs: [],
    messagesById: {},
    toolLinesByKey: {},
    taskLinesById: {},
    approvalsById: {},
    compactionsBySeq: {},
    activityByTaskId: {},
    thinkingByKey: {},
    uiBlocksByKey: {},
    uiStateByKey: {},
    sandboxMode: 'review',
    awaitingReply: false,
    checkpoint: null,
  })
})

describe('chat-store sandbox mode and approvals', () => {
  it('defaults to review mode and switches to full-access via IPC', async () => {
    const modes: SandboxMode[] = []
    stubWindowApi({ onSetMode: (m) => modes.push(m) })

    expect(useChatStore.getState().sandboxMode).toBe('review')
    await useChatStore.getState().changeSandboxMode('full-access')
    expect(modes).toEqual(['full-access'])
    expect(useChatStore.getState().sandboxMode).toBe('full-access')
  })

  it('upserts approval cards into timeline and preserves pending approvals across session reset', () => {
    stubWindowApi()
    useChatStore.getState().applyChatApprovalEvent(samplePending)
    expect(useChatStore.getState().timelineRefs).toEqual([{ kind: 'approval', id: 'appr-1' }])
    expect(useChatStore.getState().approvalsById['appr-1']?.status).toBe('pending')

    // 重置会话应保留挂起中的审批卡片，防止后台 Worker 永久阻塞
    useChatStore.getState().applyChatHistory({ sessionId: 'sess-2', messages: [], reset: true })
    expect(useChatStore.getState().timelineRefs).toEqual([{ kind: 'approval', id: 'appr-1' }])

    // 变为终态后再重置则正常清空
    useChatStore.getState().applyChatApprovalEvent({ ...samplePending, status: 'approved' })
    useChatStore.getState().applyChatHistory({ sessionId: 'sess-3', messages: [], reset: true })
    expect(useChatStore.getState().timelineRefs).toEqual([])
  })

  it('hydrates sandboxMode and pendingApprovals from getChatStatus', async () => {
    stubWindowApi({ sandboxMode: 'full-access', pendingApprovals: [samplePending] })
    await useChatStore.getState().hydrateStatus()

    expect(useChatStore.getState().sandboxMode).toBe('full-access')
    expect(useChatStore.getState().approvalsById['appr-1']?.summary).toBe('删除任务目录外文件')
    expect(useChatStore.getState().timelineRefs.some((ref) => ref.kind === 'approval' && ref.id === 'appr-1')).toBe(
      true
    )
  })
})
