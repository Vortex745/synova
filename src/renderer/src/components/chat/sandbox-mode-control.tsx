import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import { Button } from '@/components/motion/button/base'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu'
import { MorphingModal } from '@/components/motion/morphing-modal'
import { cn } from '@/lib/utils'
import { useChatStore } from '@/stores/chat-store'
import type { SandboxMode } from '../../../../shared/protocol.ts'

const MODE_LABELS: Record<SandboxMode, string> = {
  review: '审查模式',
  'full-access': '完全访问',
}

export function SandboxModeControl() {
  const sandboxMode = useChatStore((s) => s.sandboxMode)
  const changeSandboxMode = useChatStore((s) => s.changeSandboxMode)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)

  const isFullAccess = sandboxMode === 'full-access'

  const handleSelectMode = (next: string) => {
    const mode = next as SandboxMode
    if (mode === sandboxMode) return
    if (mode === 'full-access') {
      setConfirmOpen(true)
      return
    }
    void changeSandboxMode('review')
  }

  const handleConfirmFullAccess = () => {
    if (confirming) return
    setConfirming(true)
    void changeSandboxMode('full-access').finally(() => {
      setConfirming(false)
      setConfirmOpen(false)
    })
  }

  const confirmModal = (
    <MorphingModal
      viewId={confirmOpen ? 'sandbox-full-access-confirm' : null}
      onClose={() => {
        if (!confirming) setConfirmOpen(false)
      }}
      placement="center"
      recede={false}
      ariaLabel="确认切换到完全访问模式"
      className="max-w-[min(420px,calc(100vw-2rem))]"
    >
      {confirmOpen ? (
        <div className="flex flex-col gap-4" data-test="sandbox-full-access-modal">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="grid size-8 shrink-0 place-items-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400"
              >
                <ShieldAlert className="size-4" />
              </span>
              <h2 className="text-sm leading-5 font-semibold text-foreground">切换到完全访问模式？</h2>
            </div>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
              aria-label="取消切换"
              disabled={confirming}
              onClick={() => setConfirmOpen(false)}
            >
              <X className="size-4" />
            </Button>
          </div>

          <p className="text-xs leading-5 text-muted-foreground">
            开启后，后台任务执行删除外部文件、修改任务目录外路径等高危操作将默认直接放行，不再在聊天窗口请求确认。主对话只读命令行仍保持锁定。
          </p>

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={confirming}
              data-test="sandbox-cancel-full-access"
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              busy={confirming}
              className="bg-amber-600 text-white hover:bg-amber-700 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400"
              data-test="sandbox-confirm-full-access"
              onClick={handleConfirmFullAccess}
            >
              同意并开启
            </Button>
          </div>
        </div>
      ) : null}
    </MorphingModal>
  )

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            pressScale={1}
            className={cn(
              'h-8 gap-1.5 px-2.5 text-xs font-normal transition-colors',
              isFullAccess
                ? 'text-amber-600 hover:bg-amber-500/10 hover:text-amber-700 active:bg-amber-500/15 data-[state=open]:bg-amber-500/15 dark:text-amber-400 dark:hover:text-amber-300'
                : 'text-muted-foreground hover:text-foreground active:bg-muted/80 data-[state=open]:bg-muted/80'
            )}
            aria-label={`执行权限模式 ${MODE_LABELS[sandboxMode]}`}
            data-test="sandbox-mode-trigger"
            data-mode={sandboxMode}
          >
            {isFullAccess ? (
              <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <ShieldCheck aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span>{MODE_LABELS[sandboxMode]}</span>
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="min-w-44">
          <DropdownMenuRadioGroup value={sandboxMode} onValueChange={handleSelectMode}>
            <DropdownMenuRadioItem value="review" textValue="审查模式" closeOnSelect data-test="sandbox-mode-review">
              <span className="flex flex-col">
                <span className="text-xs font-medium text-foreground">审查模式</span>
                <span className="text-[11px] text-muted-foreground">高危操作需允许或拒绝</span>
              </span>
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="full-access"
              textValue="完全访问模式"
              closeOnSelect
              data-test="sandbox-mode-full-access"
            >
              <span className="flex flex-col">
                <span className="text-xs font-medium text-amber-600 dark:text-amber-400">完全访问模式</span>
                <span className="text-[11px] text-muted-foreground">默认允许所有高危操作</span>
              </span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {typeof document !== 'undefined' ? createPortal(confirmModal, document.body) : confirmModal}
    </>
  )
}
