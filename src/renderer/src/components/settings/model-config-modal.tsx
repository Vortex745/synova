import {
  ArrowUpDown,
  Brain,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Layers,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
  ScanText,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/motion/button/base'
import { Input } from '@/components/motion/input'
import { MorphingModal } from '@/components/motion/morphing-modal'
import { toast } from '@/components/motion/toast'
import { SettingSwitch } from '@/components/settings/setting-switch'
import { cn } from '@/lib/utils'
import { useModelsStore, type ModelsSaveResult } from '@/stores/models-store'
import {
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  type ModelCheckResult,
  type ModelSlotId,
  type ModelSlotView,
} from '../../../../shared/protocol.ts'

export const MODEL_SLOT_ICONS: Record<ModelSlotId, LucideIcon> = {
  chat: MessageSquare,
  worker: Terminal,
  memory: Brain,
  embedding: Layers,
  rerank: ArrowUpDown,
  ocr: ScanText,
}

const CONTEXT_WINDOW_PRESETS: ReadonlyArray<{ label: string; value: number; aliases: readonly number[] }> = [
  { label: '128K', value: 131072, aliases: [128000, 131072] },
  { label: '200K', value: 200000, aliases: [200000] },
  { label: '256K', value: 262144, aliases: [256000, 262144] },
  { label: '512K', value: 524288, aliases: [500000, 512000, 524288] },
  { label: '1M', value: 1000000, aliases: [1000000, 1048576] },
]

export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—'
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`
  if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}K`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}K`
  return String(tokens)
}

export type ModelSaveOutcome =
  | { action: 'close'; toastMessage: string }
  | { action: 'stay'; check?: ModelCheckResult; formError?: string; toastMessage?: string }

export function resolveModelSaveOutcome(result: ModelsSaveResult): ModelSaveOutcome {
  if (!result.ok) {
    return {
      action: 'stay',
      formError: result.error.trim() || '保存配置失败',
    }
  }

  if (result.check.status === 'ok') {
    return {
      action: 'close',
      toastMessage: result.appliedImmediately ? '已保存，模型可用' : '已保存，模型可用（将在空闲时生效）',
    }
  }

  const reason = result.check.message?.trim()
  return {
    action: 'stay',
    check: result.check,
    toastMessage: reason ? `检测失败：${reason}` : '配置已保存，但模型检测失败',
  }
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function ModelConfigForm({
  slot,
  primarySlot,
  onClose,
}: {
  slot: ModelSlotView
  primarySlot?: ModelSlotView | null
  onClose: () => void
}) {
  const save = useModelsStore((s) => s.save)
  const detectModels = useModelsStore((s) => s.detectModels)
  const resetDetection = useModelsStore((s) => s.resetDetection)
  const saving = useModelsStore((s) => s.savingSlot === slot.slot)
  const detecting = useModelsStore((s) => s.detecting)
  const detectedModels = useModelsStore((s) => s.detectedModels)
  const detectError = useModelsStore((s) => s.detectError)

  const [followPrimary, setFollowPrimary] = useState(slot.followingPrimary)
  const [baseUrl, setBaseUrl] = useState(slot.baseUrl)
  const [apiKey, setApiKey] = useState(slot.apiKey)
  const [showApiKey, setShowApiKey] = useState(false)
  const [model, setModel] = useState(slot.model)
  const [supportsVision, setSupportsVision] = useState(slot.supportsVision)
  const [contextWindowText, setContextWindowText] = useState(String(slot.contextWindow))
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [filterActive, setFilterActive] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [latestCheck, setLatestCheck] = useState<ModelCheckResult | undefined>(undefined)
  const [hideSlotCheck, setHideSlotCheck] = useState(false)
  const mountedRef = useRef(true)

  const followSwitchId = useId()
  const modelInputId = useId()
  const visionSwitchId = useId()
  const SlotIcon = MODEL_SLOT_ICONS[slot.slot]

  useEffect(() => {
    mountedRef.current = true
    resetDetection()
    return () => {
      mountedRef.current = false
      resetDetection()
    }
  }, [resetDetection])

  const clearFeedbackOnEdit = () => {
    setFormError(null)
    setLatestCheck(undefined)
    setHideSlotCheck(true)
  }

  const isFollowingPrimary = slot.canFollowPrimary && followPrimary
  const inheritedSource = primarySlot ?? slot
  const inheritedMetaParts: string[] = []
  if (slot.supportsContextWindowOption) {
    inheritedMetaParts.push(formatContextWindow(inheritedSource.contextWindow))
  }
  if (slot.supportsVisionOption) {
    inheritedMetaParts.push(inheritedSource.supportsVision ? '支持图片' : '仅文本')
  }

  const hasAdvanced = slot.supportsVisionOption || slot.supportsContextWindowOption
  const effectiveCheck = latestCheck ?? (hideSlotCheck ? undefined : slot.lastCheck)

  const parsedContextPreview = Number(contextWindowText.trim())
  const summaryContextValue =
    Number.isInteger(parsedContextPreview) &&
    parsedContextPreview >= MODEL_CONTEXT_WINDOW_MIN &&
    parsedContextPreview <= MODEL_CONTEXT_WINDOW_MAX
      ? parsedContextPreview
      : slot.contextWindow

  const advancedSummaryParts: string[] = []
  if (slot.supportsContextWindowOption) {
    advancedSummaryParts.push(formatContextWindow(summaryContextValue))
  }
  if (slot.supportsVisionOption) {
    advancedSummaryParts.push(supportsVision ? '支持图片' : '仅文本')
  }

  const trimmedQuery = model.trim().toLowerCase()
  const exactMatch = detectedModels.some((item) => item.toLowerCase() === trimmedQuery)
  const visibleModels =
    !filterActive || !trimmedQuery || exactMatch
      ? detectedModels
      : detectedModels.filter((item) => item.toLowerCase().includes(trimmedQuery))

  const handleDetect = async () => {
    setFormError(null)
    const trimmedBaseUrl = baseUrl.trim()
    if (!trimmedBaseUrl || !isValidHttpUrl(trimmedBaseUrl)) {
      setFormError('接口地址需为合法的 http 或 https URL')
      return
    }
    setFilterActive(false)
    await detectModels({
      protocol: slot.protocol,
      baseUrl: trimmedBaseUrl,
      apiKey: apiKey.trim(),
    })
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setFormError(null)

    let payload: Parameters<typeof save>[0]
    if (isFollowingPrimary) {
      const source = primarySlot ?? slot
      payload = {
        slot: slot.slot,
        protocol: source.protocol,
        baseUrl: source.baseUrl.trim(),
        apiKey: source.apiKey.trim(),
        model: source.model.trim(),
        supportsVision: slot.supportsVisionOption ? source.supportsVision : slot.supportsVision,
        contextWindow: source.contextWindow,
        followPrimary: true,
      }
    } else {
      const trimmedBaseUrl = baseUrl.trim()
      if (!trimmedBaseUrl || !isValidHttpUrl(trimmedBaseUrl)) {
        setFormError('接口地址需为合法的 http 或 https URL')
        return
      }

      const trimmedModel = model.trim()
      if (!trimmedModel) {
        setFormError('请填写或选择模型名称')
        return
      }

      let resolvedContextWindow = slot.contextWindow
      if (slot.supportsContextWindowOption) {
        const parsed = Number(contextWindowText.trim())
        if (!Number.isInteger(parsed) || parsed < MODEL_CONTEXT_WINDOW_MIN || parsed > MODEL_CONTEXT_WINDOW_MAX) {
          setFormError(`上下文长度需为 ${MODEL_CONTEXT_WINDOW_MIN} 到 ${MODEL_CONTEXT_WINDOW_MAX}（1M）之间的整数`)
          return
        }
        resolvedContextWindow = parsed
      }

      payload = {
        slot: slot.slot,
        protocol: slot.protocol,
        baseUrl: trimmedBaseUrl,
        apiKey: apiKey.trim(),
        model: trimmedModel,
        supportsVision: slot.supportsVisionOption ? supportsVision : slot.supportsVision,
        contextWindow: resolvedContextWindow,
        ...(slot.canFollowPrimary ? { followPrimary: false } : {}),
      }
    }

    const result = await save(payload)
    if (!mountedRef.current) return

    const outcome = resolveModelSaveOutcome(result)
    if (outcome.action === 'close') {
      toast(outcome.toastMessage)
      onClose()
      return
    }

    if (outcome.formError) {
      setLatestCheck(undefined)
      setHideSlotCheck(true)
      setFormError(outcome.formError)
      return
    }

    if (outcome.check) {
      setHideSlotCheck(false)
      setLatestCheck(outcome.check)
    }
    if (outcome.toastMessage) {
      toast(outcome.toastMessage, { tone: 'error' })
    }
  }

  const monoInputClassNames = {
    field: 'h-9 rounded-xl bg-shell-page',
    input: 'font-mono text-sm',
  }

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      data-test="model-config-form"
      className="flex flex-col gap-4"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="grid size-8 shrink-0 place-items-center rounded-xl border border-shell-line bg-shell-ground text-foreground"
          >
            <SlotIcon className="size-4" />
          </span>
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm leading-5 font-semibold text-foreground">{slot.label}</h2>
            <span className="shrink-0 rounded-md border border-shell-line bg-shell-ground px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              OpenAI Compatible
            </span>
          </div>
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
          aria-label="关闭"
          data-test="model-modal-close"
          disabled={saving}
          onClick={onClose}
        >
          <X className="size-4" />
        </Button>
      </div>

      <div className="flex flex-col gap-3.5">
        {slot.canFollowPrimary ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-shell-line bg-shell-ground/70 px-3.5 py-2.5">
            <label htmlFor={followSwitchId} className="cursor-pointer text-xs font-medium text-foreground">
              默认使用主模型
            </label>
            <SettingSwitch
              id={followSwitchId}
              checked={followPrimary}
              onCheckedChange={(checked) => {
                setFollowPrimary(checked)
                clearFeedbackOnEdit()
                if (checked) resetDetection()
              }}
              disabled={saving}
              aria-label="默认使用主模型"
              data-test="model-modal-follow-primary"
            />
          </div>
        ) : null}

        {isFollowingPrimary ? (
          <div
            data-test="model-modal-inherited-summary"
            className="flex flex-col gap-2 rounded-xl border border-shell-line bg-shell-ground/50 px-3.5 py-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">当前继承主模型</span>
              {inheritedMetaParts.length > 0 ? (
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  {inheritedMetaParts.join(' · ')}
                </span>
              ) : null}
            </div>
            <p className="truncate font-mono text-xs text-foreground" title={inheritedSource.model}>
              {inheritedSource.model || '—'}
            </p>
            <p className="truncate font-mono text-[11px] text-muted-foreground" title={inheritedSource.baseUrl}>
              {inheritedSource.baseUrl || '—'}
            </p>
          </div>
        ) : (
          <>
            <Input
              label="Base URL"
              value={baseUrl}
              onChange={(next) => {
                setBaseUrl(next)
                clearFeedbackOnEdit()
                resetDetection()
              }}
              placeholder="https://api.openai.com/v1"
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              data-test="model-modal-base-url"
              classNames={monoInputClassNames}
            />

            <Input
              label="API Key"
              type={showApiKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(next) => {
                setApiKey(next)
                clearFeedbackOnEdit()
              }}
              placeholder="sk-..."
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              data-test="model-modal-api-key"
              classNames={{
                field: 'h-9 rounded-xl bg-shell-page',
                input: 'font-mono text-sm',
                rightIcon: 'pr-1 [&_button]:size-7 [&_svg]:size-3.5',
              }}
              rightIcon={
                <button
                  type="button"
                  aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                  data-test="model-modal-toggle-key"
                  disabled={saving}
                  onClick={() => setShowApiKey((v) => !v)}
                  className="rounded-lg text-muted-foreground transition-colors outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {showApiKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              }
            />

            <div className="flex flex-col gap-1.5">
              <label htmlFor={modelInputId} className="px-1 text-sm font-medium text-foreground">
                Model
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id={modelInputId}
                  value={model}
                  onChange={(next) => {
                    setModel(next)
                    setFilterActive(true)
                    clearFeedbackOnEdit()
                  }}
                  placeholder="gpt-4o"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                  data-test="model-modal-model"
                  className="min-w-0 flex-1"
                  classNames={monoInputClassNames}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-9 shrink-0 rounded-xl px-3"
                  busy={detecting}
                  disabled={saving}
                  data-test="model-modal-detect"
                  onClick={() => void handleDetect()}
                >
                  <RefreshCw className="size-3.5" />
                  自动检测
                </Button>
              </div>

              {detectError ? (
                <p
                  role="alert"
                  data-test="model-modal-detect-error"
                  className="px-1 text-xs wrap-anywhere text-destructive"
                >
                  {detectError}
                </p>
              ) : null}

              {detectedModels.length > 0 ? (
                <div
                  data-test="model-modal-detected-list"
                  className="max-h-40 overflow-y-auto overscroll-contain rounded-xl border border-shell-line bg-shell-ground/70 p-1"
                >
                  {visibleModels.length === 0 ? (
                    <p className="py-2 text-center text-xs text-muted-foreground">无匹配模型</p>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {visibleModels.map((item) => {
                        const selected = item === model.trim()
                        return (
                          <button
                            key={item}
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setModel(item)
                              setFilterActive(false)
                              clearFeedbackOnEdit()
                            }}
                            className={cn(
                              'flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                              selected
                                ? 'bg-shell-page font-medium text-foreground ring-1 ring-shell-line ring-inset'
                                : 'text-foreground/80 hover:bg-shell-page/80 hover:text-foreground'
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate">{item}</span>
                            {selected ? <Check className="size-3.5 shrink-0 text-foreground" /> : null}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              ) : null}
            </div>

            {hasAdvanced ? (
              <div className="overflow-hidden rounded-xl border border-shell-line bg-shell-ground/70">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  data-test="model-modal-advanced-toggle"
                  onClick={() => setAdvancedOpen((v) => !v)}
                  className="flex w-full min-w-0 items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors outline-none hover:bg-foreground/[0.03] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
                    <ChevronRight
                      className={cn(
                        'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none',
                        advancedOpen && 'rotate-90'
                      )}
                    />
                    高级设置
                  </span>
                  <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
                    {advancedSummaryParts.join(' · ')}
                  </span>
                </button>

                {advancedOpen ? (
                  <div
                    data-test="model-modal-advanced-panel"
                    className="flex flex-col gap-3 border-t border-shell-line px-3.5 py-3"
                  >
                    {slot.supportsVisionOption ? (
                      <div className="flex items-center justify-between gap-3">
                        <label htmlFor={visionSwitchId} className="cursor-pointer text-xs font-medium text-foreground">
                          支持图片识别
                        </label>
                        <SettingSwitch
                          id={visionSwitchId}
                          checked={supportsVision}
                          onCheckedChange={(checked) => {
                            setSupportsVision(checked)
                            clearFeedbackOnEdit()
                          }}
                          disabled={saving}
                          aria-label="支持图片识别"
                          data-test="model-modal-vision"
                        />
                      </div>
                    ) : null}

                    {slot.supportsContextWindowOption ? (
                      <div className="flex flex-col gap-2">
                        <Input
                          label="上下文长度（上限 1M）"
                          type="number"
                          min={MODEL_CONTEXT_WINDOW_MIN}
                          max={MODEL_CONTEXT_WINDOW_MAX}
                          step={1}
                          value={contextWindowText}
                          onChange={(next) => {
                            setContextWindowText(next)
                            clearFeedbackOnEdit()
                          }}
                          disabled={saving}
                          data-test="model-modal-context-window"
                          classNames={{
                            label: 'text-xs',
                            field: 'h-9 rounded-xl bg-shell-page',
                            input: 'font-mono text-sm tabular-nums',
                          }}
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          {CONTEXT_WINDOW_PRESETS.map((preset) => {
                            const active = preset.aliases.includes(Number(contextWindowText.trim()))
                            return (
                              <button
                                key={preset.label}
                                type="button"
                                disabled={saving}
                                data-test={`model-modal-ctx-preset-${preset.label}`}
                                onClick={() => {
                                  setContextWindowText(String(preset.value))
                                  clearFeedbackOnEdit()
                                }}
                                className={cn(
                                  'inline-flex h-6 items-center rounded-full px-2.5 font-mono text-[11px] font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                                  active
                                    ? 'bg-primary text-primary-foreground'
                                    : 'border border-shell-line bg-shell-page text-muted-foreground hover:text-foreground'
                                )}
                              >
                                {preset.label}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}

        {saving ? (
          <div
            data-test="model-modal-check-status"
            data-status="checking"
            className="flex items-center gap-2 rounded-xl border border-shell-line bg-shell-ground/70 px-3 py-2 text-xs text-muted-foreground"
          >
            <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
            <span>正在保存并检测模型可用性…</span>
          </div>
        ) : effectiveCheck ? (
          effectiveCheck.status === 'ok' ? (
            <div
              data-test="model-modal-check-status"
              data-status="ok"
              className="flex items-center justify-between gap-2 rounded-xl border border-success/25 bg-success/10 px-3 py-2 text-xs text-foreground"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                <span className="truncate">模型可用</span>
              </span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                {effectiveCheck.latencyMs} ms
              </span>
            </div>
          ) : (
            <div
              role="alert"
              data-test="model-modal-check-status"
              data-status="error"
              className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" />
              <span className="min-w-0 flex-1 wrap-anywhere">检测失败：{effectiveCheck.message ?? '不可用'}</span>
            </div>
          )
        ) : null}

        {formError ? (
          <div
            role="alert"
            data-test="model-modal-error"
            className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" />
            <span className="min-w-0 flex-1 wrap-anywhere">{formError}</span>
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={saving}
          data-test="model-modal-cancel"
          onClick={onClose}
        >
          取消
        </Button>
        <Button type="submit" size="sm" variant="primary" busy={saving} data-test="model-modal-save">
          保存配置
        </Button>
      </div>
    </form>
  )
}

export function ModelConfigModal({
  slot,
  primarySlot,
  onClose,
}: {
  slot: ModelSlotView | null
  primarySlot?: ModelSlotView | null
  onClose: () => void
}) {
  const saving = useModelsStore((s) => (slot ? s.savingSlot === slot.slot : false))

  const modal = (
    <MorphingModal
      viewId={slot ? `model-config-${slot.slot}` : null}
      onClose={() => {
        if (!saving) onClose()
      }}
      placement="center"
      ariaLabel={slot ? `配置${slot.label}模型` : '配置模型'}
      className="max-w-[min(520px,calc(100vw-2rem))]"
    >
      {slot ? <ModelConfigForm key={slot.slot} slot={slot} primarySlot={primarySlot} onClose={onClose} /> : null}
    </MorphingModal>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
