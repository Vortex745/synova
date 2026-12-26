import { ChevronRight, Image as ImageIcon, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/motion/button/base'
import { formatContextWindow, MODEL_SLOT_ICONS, ModelConfigModal } from '@/components/settings/model-config-modal'
import { cn } from '@/lib/utils'
import { useModelsStore } from '@/stores/models-store'
import type { ModelSlotId, ModelSlotView } from '../../../../shared/protocol.ts'

function extractHost(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return '—'
  try {
    return new URL(trimmed).host || trimmed
  } catch {
    return trimmed
  }
}

function statusMeta(slot: ModelSlotView): { dotClass: string; label: string } {
  if (slot.lastCheck?.status === 'ok') {
    return { dotClass: 'bg-success', label: '可用' }
  }
  if (slot.lastCheck?.status === 'error') {
    return { dotClass: 'bg-destructive', label: '异常' }
  }
  return { dotClass: 'bg-muted-foreground/40', label: '未检测' }
}

export function ModelsPanel() {
  const slots = useModelsStore((s) => s.slots)
  const loading = useModelsStore((s) => s.loading)
  const error = useModelsStore((s) => s.error)
  const load = useModelsStore((s) => s.load)
  const clearError = useModelsStore((s) => s.clearError)

  const [activeSlotId, setActiveSlotId] = useState<ModelSlotId | null>(null)
  const [overridesOpen, setOverridesOpen] = useState(false)

  useEffect(() => {
    void load()
  }, [load])

  const primarySlots = slots.filter((s) => !s.canFollowPrimary)
  const overrideSlots = slots.filter((s) => s.canFollowPrimary)
  const chatSlot = slots.find((s) => s.slot === 'chat') ?? null
  const activeSlot = activeSlotId ? (slots.find((item) => item.slot === activeSlotId) ?? null) : null

  const chatCoveredRoles = ['主对话', ...overrideSlots.filter((s) => s.followingPrimary).map((s) => s.label)].join(
    ' · '
  )

  const customSlots = overrideSlots.filter((s) => !s.followingPrimary)
  const overridesSummary =
    customSlots.length === 0
      ? `${overrideSlots.map((s) => s.label).join('、')}默认使用主模型`
      : `${customSlots.map((s) => s.label).join('、')}已单独配置`

  return (
    <div data-test="models-panel" className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">{primarySlots.length} 类模型</span>
          <span className="rounded-md border border-shell-line bg-shell-ground px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            OpenAI Compatible
          </span>
        </div>
        <Button
          size="icon"
          variant="ghost"
          className="size-8 rounded-xl text-muted-foreground hover:text-foreground"
          aria-label="刷新状态"
          data-test="models-refresh"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
        </Button>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs wrap-anywhere text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div data-test="models-grid" className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        {primarySlots.map((slot) => {
          const Icon = MODEL_SLOT_ICONS[slot.slot]
          const meta = statusMeta(slot)
          const hasRightMeta = slot.supportsContextWindowOption || slot.supportsVision
          const hasFooter = slot.slot === 'chat' || hasRightMeta
          return (
            <button
              key={slot.slot}
              type="button"
              data-test={`model-card-${slot.slot}`}
              onClick={() => {
                clearError()
                setActiveSlotId(slot.slot)
              }}
              className="group flex min-w-0 cursor-pointer flex-col gap-3 rounded-2xl border border-shell-line bg-shell-ground/70 p-4 text-left transition-colors outline-none hover:border-border-strong hover:bg-shell-ground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className="grid size-7 shrink-0 place-items-center rounded-lg border border-shell-line bg-shell-page text-foreground"
                  >
                    <Icon className="size-3.5" />
                  </span>
                  <span className="min-w-0 truncate text-sm font-medium text-foreground">{slot.label}</span>
                </div>
                <span
                  data-test={`model-card-status-${slot.slot}`}
                  className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                >
                  <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', meta.dotClass)} />
                  <span>{meta.label}</span>
                </span>
              </div>

              <div className="flex w-full min-w-0 flex-col gap-1">
                <p className="truncate font-mono text-xs text-foreground" title={slot.model}>
                  {slot.model || '—'}
                </p>
                <p className="truncate font-mono text-[11px] text-muted-foreground" title={slot.baseUrl}>
                  {extractHost(slot.baseUrl)}
                </p>
              </div>

              {hasFooter ? (
                <div className="mt-auto flex w-full min-w-0 items-center justify-between gap-2 pt-1">
                  {slot.slot === 'chat' ? (
                    <span className="truncate text-[11px] text-muted-foreground" title={chatCoveredRoles}>
                      {chatCoveredRoles}
                    </span>
                  ) : null}
                  {hasRightMeta ? (
                    <div className="ml-auto flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                      {slot.supportsContextWindowOption ? (
                        <span className="font-mono">{formatContextWindow(slot.contextWindow)}</span>
                      ) : null}
                      {slot.supportsVision ? (
                        <span className="inline-flex items-center gap-1">
                          <ImageIcon className="size-3 shrink-0" aria-hidden="true" />
                          <span>图片</span>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </button>
          )
        })}
      </div>

      {overrideSlots.length > 0 ? (
        <div
          data-test="models-overrides-section"
          className="overflow-hidden rounded-2xl border border-shell-line bg-shell-ground/50"
        >
          <button
            type="button"
            aria-expanded={overridesOpen}
            data-test="models-overrides-toggle"
            onClick={() => setOverridesOpen((v) => !v)}
            className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors outline-none hover:bg-foreground/[0.03] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
              <ChevronRight
                className={cn(
                  'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none',
                  overridesOpen && 'rotate-90'
                )}
              />
              按场景单独配置
            </span>
            <span className="min-w-0 truncate text-xs text-muted-foreground" title={overridesSummary}>
              {overridesSummary}
            </span>
          </button>

          {overridesOpen ? (
            <div
              data-test="models-overrides-grid"
              className="grid grid-cols-1 gap-3 border-t border-shell-line p-3 sm:grid-cols-2"
            >
              {overrideSlots.map((slot) => {
                const Icon = MODEL_SLOT_ICONS[slot.slot]
                const meta = statusMeta(slot)
                return (
                  <button
                    key={slot.slot}
                    type="button"
                    data-test={`model-card-${slot.slot}`}
                    onClick={() => {
                      clearError()
                      setActiveSlotId(slot.slot)
                    }}
                    className="group flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border border-shell-line bg-shell-page/70 p-3.5 text-left transition-colors outline-none hover:border-border-strong hover:bg-shell-page focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  >
                    <div className="flex w-full min-w-0 items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="grid size-6 shrink-0 place-items-center rounded-lg border border-shell-line bg-shell-ground text-foreground"
                        >
                          <Icon className="size-3.5" />
                        </span>
                        <span className="min-w-0 truncate text-sm font-medium text-foreground">{slot.label}</span>
                      </div>
                      {slot.followingPrimary ? (
                        <span
                          data-test={`model-card-status-${slot.slot}`}
                          className="shrink-0 text-xs text-muted-foreground"
                        >
                          跟随主模型
                        </span>
                      ) : (
                        <span
                          data-test={`model-card-status-${slot.slot}`}
                          className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                        >
                          <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', meta.dotClass)} />
                          <span>{meta.label}</span>
                        </span>
                      )}
                    </div>

                    <div className="flex w-full min-w-0 flex-col gap-0.5">
                      <p
                        className={cn(
                          'truncate font-mono text-xs',
                          slot.followingPrimary ? 'text-muted-foreground' : 'text-foreground'
                        )}
                        title={slot.model}
                      >
                        {slot.model || '—'}
                      </p>
                      <p className="truncate font-mono text-[11px] text-muted-foreground" title={slot.baseUrl}>
                        {extractHost(slot.baseUrl)}
                      </p>
                    </div>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <ModelConfigModal
        slot={activeSlot}
        primarySlot={chatSlot}
        onClose={() => {
          clearError()
          setActiveSlotId(null)
        }}
      />
    </div>
  )
}
