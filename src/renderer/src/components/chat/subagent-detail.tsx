import { useState, useEffect } from 'react'
import { CircleCheck, CircleAlert, LoaderCircle, CircleX } from 'lucide-react'
import { useChatStore, selectDelegationChip, type SubagentRun } from '@/stores/chat-store'
import type { ChatSubagentDetailResponse } from '../../../../shared/protocol.ts'
import { cn } from '@/lib/utils'
const ICON = 'size-3.5 shrink-0'
export function DelegationChip() {
  const runs = useChatStore((s) => s.subagentRunsByKey)
  const recentKey = useChatStore((s) => s.recentSubagentKey)
  const openDetail = useChatStore((s) => s.openSubagentDetail)
  const chip = selectDelegationChip({ subagentRunsByKey: runs, recentSubagentKey: recentKey })
  if (!chip) return null
  const Icon = chip.tone === 'running' ? LoaderCircle : chip.tone === 'failed' ? CircleAlert : CircleCheck
  return (
    <button
      type="button"
      className={cn('delegation-chip', chip.tone === 'failed' && 'delegation-chip-failed')}
      data-test="delegation-chip"
      data-tone={chip.tone}
      onClick={() => openDetail(chip.key)}
    >
      <Icon className={cn(ICON, chip.tone === 'running' && 'animate-spin')} aria-hidden="true" />
      <span className="truncate">{chip.text}</span>
    </button>
  )
}

export function SubagentDetailDrawer() {
  const detailKey = useChatStore((s) => s.detailSubagentKey)
  const run = useChatStore((s) => (s.detailSubagentKey ? s.subagentRunsByKey[s.detailSubagentKey] : undefined))
  const close = useChatStore((s) => s.closeSubagentDetail)
  const [replay, setReplay] = useState<{
    key: string
    phase: SubagentRun['phase']
    response: ChatSubagentDetailResponse
  } | null>(null)
  const runKey = run?.key
  const taskId = run?.taskId
  const callId = run?.callId
  const phase = run?.phase

  // 运行中先取一次（子会话可能已写出一部分）；进入终态后再取一次，补齐全量步骤。
  // phase 放在依赖里：若打开抽屉时子代理还在跑，结束后必须重新回放，否则永远停在「仅实时进展」
  useEffect(() => {
    if (!runKey || !taskId || !callId || !phase) return
    let cancelled = false
    window.api
      .getSubagentDetail(taskId, callId)
      .then((response) => {
        if (!cancelled) setReplay({ key: runKey, phase, response })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [runKey, taskId, callId, phase])

  useEffect(() => {
    if (!detailKey) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detailKey, close])

  if (!run) return null
  const detail = replay && replay.key === run.key && replay.phase === run.phase ? replay.response : null
  const progress = run.progress
  const statusText = run.phase === 'running' ? '运行中' : run.phase === 'failed' ? '失败' : '已完成'
  const finalOutput = run.finalOutput ?? detail?.finalOutput
  return (
    <aside className="subagent-drawer" data-test="subagent-drawer" aria-label="子智能体过程">
      <div className="subagent-drawer-head">
        <span className="truncate">{run.agent}</span>
        <span className="shrink-0 text-muted-foreground">{statusText}</span>
        <button
          type="button"
          className="subagent-drawer-close"
          aria-label="关闭"
          data-test="subagent-drawer-close"
          onClick={close}
        >
          <CircleX className={ICON} />
        </button>
      </div>
      {run.task && <div className="subagent-drawer-task">{run.task}</div>}
      <div className="subagent-drawer-scroll">
        {progress && (progress.toolCount !== undefined || progress.tokens !== undefined) && (
          <div className="subagent-drawer-meta">
            {progress.toolCount !== undefined && <span>工具 {progress.toolCount}</span>}
            {progress.tokens !== undefined && <span>{progress.tokens} tokens</span>}
          </div>
        )}
        {run.phase === 'running' && (progress?.currentTool || progress?.recentOutput?.length) && (
          <div className="subagent-live" data-test="subagent-live">
            {progress?.currentTool && (
              <div className="subagent-live-tool">
                {progress.currentTool}
                {progress.currentToolArgs ? ` ${progress.currentToolArgs}` : ''}
              </div>
            )}
            {progress?.recentOutput?.map((line, i) => (
              <div key={`${i}:${line}`} className="subagent-live-line">
                {line}
              </div>
            ))}
          </div>
        )}
        {detail && detail.steps.length > 0 ? (
          <div className="subagent-steps" data-test="subagent-steps">
            {detail.steps.map((step) => (
              <div key={step.id} className="subagent-step" data-kind={step.kind}>
                <div className="subagent-step-head">
                  <span className="truncate">{step.label}</span>
                  {step.isError && <CircleAlert className={cn(ICON, 'text-destructive')} />}
                </div>
                {step.input && <pre className="chat-step-pre">{step.input}</pre>}
                {step.output && <pre className="chat-step-pre">{step.output}</pre>}
              </div>
            ))}
          </div>
        ) : (
          <div className="subagent-note">仅实时进展</div>
        )}
        {finalOutput && (
          <pre className="chat-step-pre subagent-final" data-test="subagent-final">
            {finalOutput}
          </pre>
        )}
      </div>
    </aside>
  )
}
