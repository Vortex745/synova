import { useState } from 'react'
import { Check, ShieldAlert, Slash, X } from 'lucide-react'
import { Button } from '@/components/motion/button/base'
import { cn } from '@/lib/utils'
import type { ChatApprovalRequestEvent, SandboxApprovalDecision } from '../../../../shared/protocol.ts'

export function ApprovalCard({
  approval,
  onResolve,
}: {
  approval: ChatApprovalRequestEvent
  onResolve: (id: string, decision: SandboxApprovalDecision) => Promise<void>
}) {
  const [pendingDecision, setPendingDecision] = useState<SandboxApprovalDecision | null>(null)

  const handleDecision = (decision: SandboxApprovalDecision) => {
    if (pendingDecision || approval.status !== 'pending') return
    setPendingDecision(decision)
    void onResolve(approval.id, decision).finally(() => setPendingDecision(null))
  }

  if (approval.status !== 'pending') {
    const isApproved = approval.status === 'approved'
    const isAborted = approval.status === 'aborted'
    const isTimedOut = approval.status === 'timed_out'
    const statusText = isApproved ? '已允许' : isAborted ? '已中止' : isTimedOut ? '已超时拒绝' : '已拒绝'
    return (
      <div
        data-test="approval-card"
        data-approval-id={approval.id}
        data-status={approval.status}
        className="flex items-center gap-2 rounded-xl border border-border/70 bg-shell-ground/60 px-3 py-2 text-xs text-muted-foreground"
      >
        {isApproved ? (
          <Check aria-hidden="true" className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : isAborted ? (
          <Slash aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <X aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
        )}
        <span className="truncate font-medium text-foreground/85">{approval.summary}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
          {approval.commandOrPath}
        </span>
        <span
          className={cn(
            'shrink-0 text-[11px] font-medium',
            isApproved
              ? 'text-emerald-600 dark:text-emerald-400'
              : isAborted
                ? 'text-muted-foreground'
                : 'text-destructive'
          )}
        >
          {statusText}
        </span>
      </div>
    )
  }

  const isCritical = approval.risk === 'critical'

  return (
    <div
      role="region"
      aria-label={`待审查操作：${approval.summary}`}
      data-test="approval-card"
      data-approval-id={approval.id}
      data-status="pending"
      className={cn(
        'flex flex-col gap-2.5 rounded-2xl border bg-card/85 p-3.5 shadow-xs',
        isCritical ? 'border-destructive/40' : 'border-amber-500/40'
      )}
    >
      <div className="flex items-start gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-xl',
            isCritical ? 'bg-destructive/12 text-destructive' : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
          )}
        >
          <ShieldAlert className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-xs leading-5 font-semibold text-foreground">{approval.summary}</span>
            <span className="truncate text-[11px] leading-4 text-muted-foreground">{approval.taskTitle}</span>
          </div>
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{approval.reason}</p>
        </div>
      </div>

      <pre
        data-test="approval-command"
        className="max-h-28 overflow-auto rounded-xl bg-shell-ground px-3 py-2 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-foreground"
      >
        {approval.commandOrPath}
      </pre>

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          busy={pendingDecision === 'deny'}
          disabled={pendingDecision !== null}
          data-test="approval-deny"
          onClick={() => handleDecision('deny')}
        >
          拒绝
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          busy={pendingDecision === 'allow'}
          disabled={pendingDecision !== null}
          data-test="approval-allow"
          onClick={() => handleDecision('allow')}
        >
          允许
        </Button>
      </div>
    </div>
  )
}
