import { useId, useRef, type KeyboardEvent } from 'react'
import { toast } from '@/components/motion/toast'
import { SettingSwitch } from '@/components/settings/setting-switch'
import { useTheme } from '@/components/theme-provider'
import { skipNextThreadFlip } from '@/lib/chat-flip'
import { cn } from '@/lib/utils'
import { useChatStore } from '@/stores/chat-store'
import { THINKING_TIERS, type SendShortcut } from '../../../../shared/protocol.ts'

interface SegmentedOption<T extends string> {
  value: T
  label: string
  testId: string
  disabled?: boolean
  lang?: string
  className?: string
}

const THEME_OPTIONS: ReadonlyArray<SegmentedOption<'light' | 'dark' | 'system'>> = [
  { value: 'light', label: '浅色', testId: 'general-theme-light' },
  { value: 'dark', label: '深色', testId: 'general-theme-dark' },
  { value: 'system', label: '跟随系统', testId: 'general-theme-system' },
]

const SEND_SHORTCUT_OPTIONS: ReadonlyArray<SegmentedOption<SendShortcut>> = [
  {
    value: 'enter',
    label: 'Enter',
    lang: 'en',
    className: 'font-mono tabular-nums',
    testId: 'general-send-shortcut-enter',
  },
  {
    value: 'ctrl-enter',
    label: 'Ctrl+Enter',
    lang: 'en',
    className: 'font-mono tabular-nums',
    testId: 'general-send-shortcut-ctrl-enter',
  },
]

function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  dataTest,
}: {
  ariaLabel: string
  value: T
  options: ReadonlyArray<SegmentedOption<T>>
  onChange: (next: T) => void
  dataTest?: string
}) {
  const buttonRefs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({})
  const selectedIsEnabled = options.some((option) => option.value === value && !option.disabled)
  const fallbackValue = options.find((option) => !option.disabled)?.value

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = options.filter((option) => !option.disabled)
    if (enabled.length === 0) return
    const currentIndex = enabled.findIndex((option) => option.value === value)
    let target: SegmentedOption<T> | undefined
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      target = enabled[(currentIndex + 1) % enabled.length]
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      target = enabled[(currentIndex - 1 + enabled.length) % enabled.length]
    } else if (event.key === 'Home') {
      target = enabled[0]
    } else if (event.key === 'End') {
      target = enabled[enabled.length - 1]
    }
    if (!target) return
    event.preventDefault()
    onChange(target.value)
    buttonRefs.current[target.value]?.focus({ preventScroll: true })
  }

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-test={dataTest}
      onKeyDown={onKeyDown}
      className="inline-flex shrink-0 items-center gap-0.5 rounded-xl bg-foreground/[0.06] p-0.5 dark:bg-foreground/[0.07]"
    >
      {options.map((option) => {
        const selected = option.value === value
        const tabIndex = selectedIsEnabled ? (selected ? 0 : -1) : option.value === fallbackValue ? 0 : -1
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[option.value] = el
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={option.disabled}
            tabIndex={tabIndex}
            data-test={option.testId}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex h-7 items-center justify-center rounded-[10px] px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none max-md:h-9',
              selected
                ? 'bg-shell-page text-foreground shadow-xs ring-1 ring-shell-line ring-inset dark:bg-foreground/[0.14]'
                : 'text-foreground/70 hover:text-foreground disabled:hover:text-foreground/70',
              option.className
            )}
          >
            <span lang={option.lang}>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function GeneralPanel() {
  const { theme, setTheme } = useTheme()
  const uiBlocksEnabled = useChatStore((s) => s.uiBlocksEnabled)
  const changeUiBlocksEnabled = useChatStore((s) => s.changeUiBlocksEnabled)
  const thinkingTier = useChatStore((s) => s.thinkingTier)
  const availableTiers = useChatStore((s) => s.availableTiers)
  const changeThinkingTier = useChatStore((s) => s.changeThinkingTier)
  const sendShortcut = useChatStore((s) => s.sendShortcut)
  const changeSendShortcut = useChatStore((s) => s.changeSendShortcut)
  const uiSwitchId = useId()

  const tierOptions: ReadonlyArray<SegmentedOption<(typeof THINKING_TIERS)[number]>> = THINKING_TIERS.map((tier) => ({
    value: tier,
    label: tier,
    lang: 'en',
    testId: `general-thinking-tier-${tier}`,
    disabled: availableTiers.length > 0 && !availableTiers.includes(tier),
  }))

  return (
    <div
      data-test="general-panel"
      className="divide-y divide-shell-line rounded-2xl border border-shell-line bg-shell-ground/70"
    >
      <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 px-5 py-3 max-md:px-4">
        <span className="text-sm font-medium text-foreground">主题</span>
        <SegmentedControl ariaLabel="主题" value={theme} options={THEME_OPTIONS} onChange={setTheme} />
      </div>

      <div className="flex min-h-14 items-center justify-between gap-4 px-5 py-3 max-md:px-4">
        <label htmlFor={uiSwitchId} className="cursor-pointer text-sm font-medium text-foreground">
          智能界面
        </label>
        <SettingSwitch
          id={uiSwitchId}
          checked={uiBlocksEnabled}
          aria-label="智能界面"
          data-test="general-ui-blocks"
          onCheckedChange={(next) => {
            skipNextThreadFlip()
            changeUiBlocksEnabled(next)
            toast(next ? '智能界面已开启' : '智能界面已关闭')
          }}
        />
      </div>

      <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 px-5 py-3 max-md:px-4">
        <span className="text-sm font-medium text-foreground">默认思考档位</span>
        <SegmentedControl
          ariaLabel="默认思考档位"
          dataTest="general-thinking-tier"
          value={thinkingTier}
          options={tierOptions}
          onChange={changeThinkingTier}
        />
      </div>

      <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 px-5 py-3 max-md:px-4">
        <span className="text-sm font-medium text-foreground">发送快捷键</span>
        <SegmentedControl
          ariaLabel="发送快捷键"
          value={sendShortcut}
          options={SEND_SHORTCUT_OPTIONS}
          onChange={changeSendShortcut}
        />
      </div>
    </div>
  )
}
