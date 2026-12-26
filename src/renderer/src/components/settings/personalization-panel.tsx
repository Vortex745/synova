import { useId, useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/motion/button/base'
import { toast } from '@/components/motion/toast'
import { cn } from '@/lib/utils'
import { useChatStore } from '@/stores/chat-store'
import { normalizeSystemPrompt, SYSTEM_PROMPT_MAX_LENGTH } from '../../../../shared/protocol.ts'

type SaveState = { kind: 'idle' } | { kind: 'saving'; action: 'save' | 'reset' } | { kind: 'error'; message: string }

function formatError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || fallback
}

export function PersonalizationPanel() {
  const systemPrompt = useChatStore((s) => s.systemPrompt)
  const saveSystemPrompt = useChatStore((s) => s.saveSystemPrompt)
  const textareaId = useId()
  const [draft, setDraft] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<SaveState>({ kind: 'idle' })

  const value = draft ?? systemPrompt
  const normalizedValue = normalizeSystemPrompt(value)
  const charCount = normalizedValue.length
  const overLimit = charCount > SYSTEM_PROMPT_MAX_LENGTH
  const saving = saveState.kind === 'saving'
  const canSave = !saving && normalizedValue !== systemPrompt && !overLimit

  const handleSave = async () => {
    if (!canSave) return
    setSaveState({ kind: 'saving', action: 'save' })
    try {
      const result = await saveSystemPrompt(normalizedValue)
      setDraft(null)
      setSaveState({ kind: 'idle' })
      toast(result.appliedImmediately ? '回复偏好已保存' : '已保存，将在空闲时生效')
    } catch (err: unknown) {
      setSaveState({ kind: 'error', message: formatError(err, '保存失败') })
    }
  }

  const handleReset = async () => {
    if (saving || (systemPrompt.length === 0 && value.length === 0)) return
    if (systemPrompt.length === 0) {
      setDraft(null)
      setSaveState({ kind: 'idle' })
      return
    }
    setSaveState({ kind: 'saving', action: 'reset' })
    try {
      const result = await saveSystemPrompt('')
      setDraft(null)
      setSaveState({ kind: 'idle' })
      toast(result.appliedImmediately ? '已清空回复偏好' : '已清空，将在空闲时生效')
    } catch (err: unknown) {
      setSaveState({ kind: 'error', message: formatError(err, '清空失败') })
    }
  }

  const onTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      if (canSave) void handleSave()
    }
  }

  return (
    <div data-test="personalization-panel" className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={textareaId} className="text-sm font-medium text-foreground">
          回复偏好
        </label>
        <span className={cn('text-xs tabular-nums', overLimit ? 'text-destructive' : 'text-muted-foreground')}>
          {charCount} / {SYSTEM_PROMPT_MAX_LENGTH}
        </span>
      </div>

      <textarea
        id={textareaId}
        data-test="personalization-system-prompt"
        value={value}
        aria-invalid={overLimit || saveState.kind === 'error'}
        placeholder="例如：回答保持简洁直接，优先给出结论和可执行代码；用中文分点说明…"
        onChange={(event) => {
          setDraft(event.target.value)
          if (saveState.kind === 'error') setSaveState({ kind: 'idle' })
        }}
        onKeyDown={onTextareaKeyDown}
        className="min-h-[260px] flex-1 resize-none rounded-2xl border border-shell-line bg-shell-ground/70 px-4 py-3 text-sm leading-6 text-foreground transition-colors outline-none placeholder:text-muted-foreground/60 focus:border-ring focus:ring-2 focus:ring-ring/20 max-md:min-h-[200px]"
      />

      {saveState.kind === 'error' ? (
        <p role="alert" data-test="personalization-error" className="text-xs text-destructive">
          {saveState.message}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          data-test="personalization-reset"
          busy={saveState.kind === 'saving' && saveState.action === 'reset'}
          disabled={saving || (systemPrompt.length === 0 && value.length === 0)}
          onClick={() => void handleReset()}
        >
          清空
        </Button>
        <Button
          variant="primary"
          size="sm"
          data-test="personalization-save"
          busy={saveState.kind === 'saving' && saveState.action === 'save'}
          disabled={!canSave}
          onClick={() => void handleSave()}
        >
          保存
        </Button>
      </div>
    </div>
  )
}
