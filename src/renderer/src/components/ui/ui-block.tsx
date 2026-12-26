import { Check } from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { Button } from '@/components/motion/button/base'
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs'
import { Tooltip } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import { useEdgeFade } from '@/lib/hooks/use-edge-fade'
import { cn } from '@/lib/utils'
import { useChatStore } from '@/stores/chat-store'
import {
  UI_LIMITS,
  type UiAction,
  type UiBadgeNode,
  type UiBarChartNode,
  type UiButtonNode,
  type UiCalloutNode,
  type UiCardNode,
  type UiCheckboxNode,
  type UiConditionalNode,
  type UiDerivedDecl,
  type UiDividerNode,
  type UiGridNode,
  type UiJsonValue,
  type UiNode,
  type UiProgressNode,
  type UiProp,
  type UiRepeatNode,
  type UiSliderNode,
  type UiStackNode,
  type UiStatNode,
  type UiStateDecl,
  type UiTableNode,
  type UiTabsNode,
  type UiTextNode,
} from '../../../../shared/ui-blocks.ts'
import {
  UI_BANNED_KEYS,
  evaluateUiExpr,
  evaluateUiScope,
  executeUiAction,
  resolveUiProp,
} from '../../../../shared/ui-expr.ts'

const STACK_GAP = {
  sm: 'gap-2',
  md: 'gap-3',
  lg: 'gap-4',
} as const

const STACK_ALIGN = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
} as const

const STACK_JUSTIFY = {
  start: 'justify-start',
  between: 'justify-between',
  end: 'justify-end',
} as const

const GRID_COLUMNS = {
  2: 'grid-cols-1 @[420px]:grid-cols-2',
  3: 'grid-cols-1 @[420px]:grid-cols-2 @[540px]:grid-cols-3',
  4: 'grid-cols-2 @[420px]:grid-cols-4',
} as const

const TEXT_VARIANT = {
  title: 'text-xl leading-7 font-medium',
  body: 'text-sm leading-6',
  caption: 'text-xs leading-5',
} as const

const TEXT_TONE = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  ok: 'text-success',
  warn: 'text-warning',
} as const

const STAT_TONE = {
  default: 'text-foreground',
  ok: 'text-success',
  warn: 'text-warning',
} as const

const BADGE_TONE = {
  default: 'bg-muted text-foreground',
  info: 'bg-primary/10 text-foreground',
  ok: 'bg-success/15 text-success',
  warn: 'bg-warning/15 text-warning',
} as const

const PROGRESS_TONE = {
  default: 'bg-primary',
  ok: 'bg-success',
  warn: 'bg-warning',
} as const

const CALLOUT_BORDER = {
  info: 'border-l-primary',
  ok: 'border-l-success',
  warn: 'border-l-warning',
} as const

const TEXT_TONES = ['default', 'muted', 'ok', 'warn'] as const
const STAT_TONES = ['default', 'ok', 'warn'] as const
const BADGE_TONES = ['default', 'info', 'ok', 'warn'] as const
const CALLOUT_TONES = ['info', 'ok', 'warn'] as const

interface UiRuntimeValue {
  scope: Record<string, unknown>
  patchState: (patch: Record<string, UiJsonValue>) => void
  getLocal: (localKey: string, fallback: UiJsonValue) => UiJsonValue
  setLocal: (localKey: string, value: UiJsonValue) => void
}

const UiRuntimeContext = createContext<UiRuntimeValue | null>(null)

function useUiRuntime() {
  const ctx = useContext(UiRuntimeContext)
  if (!ctx) throw new Error('UiBlock components must render inside <UiBlock>')
  const { scope, patchState, getLocal, setLocal } = ctx
  const dispatch = useCallback(
    (action: UiAction, eventValue?: UiJsonValue) => {
      const patch = executeUiAction(action, scope, eventValue)
      if (Object.keys(patch).length > 0) patchState(patch)
    },
    [patchState, scope]
  )
  return { scope, dispatch, getLocal, setLocal, raw: ctx }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveString(prop: UiProp<string> | undefined, scope: Record<string, unknown>, fallback = ''): string {
  const value = resolveUiProp(prop, scope)
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return fallback
}

function resolveOptionalString(prop: UiProp<string> | undefined, scope: Record<string, unknown>): string | undefined {
  if (prop === undefined) return undefined
  const value = resolveUiProp(prop, scope)
  if (typeof value === 'string') return value || undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function resolveNumber(prop: UiProp<number> | undefined, scope: Record<string, unknown>, fallback: number): number {
  const value = resolveUiProp(prop, scope)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function resolveBoolean(prop: UiProp<boolean> | undefined, scope: Record<string, unknown>, fallback = false): boolean {
  const value = resolveUiProp(prop, scope)
  if (typeof value === 'boolean') return value
  if (value === undefined || value === null) return fallback
  return Boolean(value)
}

function resolveStatValue(prop: UiProp<string | number>, scope: Record<string, unknown>): string | number {
  const value = resolveUiProp(prop, scope)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return ''
}

function resolveEnum<T extends string>(
  prop: UiProp<T> | undefined,
  scope: Record<string, unknown>,
  allowed: readonly T[],
  fallback: T
): T {
  const value = resolveUiProp(prop, scope)
  if (typeof value !== 'string') return fallback
  return allowed.find((item) => item === value) ?? fallback
}

function coerceCell(value: unknown): string | number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return ''
}

// 递归渲染受控 UI 块：只渲染固定组件，class/style 全部来自静态语义类，不读取模型输入
function renderNode(node: UiNode, path: string, depth: number): ReactNode {
  if (depth > UI_LIMITS.maxDepth) return null
  switch (node.type) {
    case 'Stack':
      return <StackView key={path} node={node} path={path} depth={depth} />
    case 'Grid':
      return <GridView key={path} node={node} path={path} depth={depth} />
    case 'Card':
      return <CardView key={path} node={node} path={path} depth={depth} />
    case 'Text':
      return <TextView key={path} node={node} />
    case 'Stat':
      return <StatView key={path} node={node} />
    case 'Badge':
      return <BadgeView key={path} node={node} />
    case 'Divider':
      return <DividerView key={path} node={node} />
    case 'Table':
      return <TableView key={path} node={node} />
    case 'BarChart':
      return <BarChartView key={path} node={node} />
    case 'Progress':
      return <ProgressView key={path} node={node} />
    case 'Slider':
      return <SliderView key={path} node={node} path={path} />
    case 'Button':
      return <ButtonView key={path} node={node} />
    case 'Checkbox':
      return <CheckboxView key={path} node={node} path={path} />
    case 'Tabs':
      return <TabsView key={path} node={node} path={path} />
    case 'Callout':
      return <CalloutView key={path} node={node} />
    case 'Conditional':
      return <ConditionalView key={path} node={node} path={path} depth={depth} />
    case 'Repeat':
      return <RepeatView key={path} node={node} path={path} depth={depth} />
    default:
      return null
  }
}

function renderChildren(children: UiNode[] | undefined, path: string, depth: number): ReactNode {
  if (!children || children.length === 0) return null
  return children.map((child, index) => renderNode(child, `${path}.${index}`, depth))
}

function StackView({ node, path, depth }: { node: UiStackNode; path: string; depth: number }) {
  const direction = node.props?.direction ?? 'vertical'
  const gap = STACK_GAP[node.props?.gap ?? 'md']
  const align = node.props?.align ? STACK_ALIGN[node.props.align] : undefined
  const justify = node.props?.justify ? STACK_JUSTIFY[node.props.justify] : undefined
  return (
    <div
      className={cn(
        'flex min-w-0',
        direction === 'horizontal' ? 'flex-row flex-wrap' : 'flex-col',
        gap,
        align,
        justify
      )}
    >
      {renderChildren(node.children, path, depth + 1)}
    </div>
  )
}

function GridView({ node, path, depth }: { node: UiGridNode; path: string; depth: number }) {
  const columns = node.props?.columns ?? 2
  const gap = STACK_GAP[node.props?.gap ?? 'md']
  return (
    <div data-test="ui-grid" className="@container min-w-0">
      <div className={cn('grid min-w-0', GRID_COLUMNS[columns], gap)}>
        {renderChildren(node.children, path, depth + 1)}
      </div>
    </div>
  )
}

function CardView({ node, path, depth }: { node: UiCardNode; path: string; depth: number }) {
  const { scope } = useUiRuntime()
  const title = resolveOptionalString(node.props?.title, scope)
  const subtitle = resolveOptionalString(node.props?.subtitle, scope)
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-4">
      {title || subtitle ? (
        <div className="flex min-w-0 flex-col gap-0.5">
          {title ? (
            <div
              role="heading"
              aria-level={3}
              className="font-display text-base leading-6 font-medium wrap-anywhere text-foreground"
            >
              {title}
            </div>
          ) : null}
          {subtitle ? <div className="text-xs leading-5 wrap-anywhere text-muted-foreground">{subtitle}</div> : null}
        </div>
      ) : null}
      {renderChildren(node.children, path, depth + 1)}
    </section>
  )
}

function TextView({ node }: { node: UiTextNode }) {
  const { scope } = useUiRuntime()
  const text = resolveString(node.props.text, scope)
  const variant = node.props.variant ?? 'body'
  const tone = resolveEnum(node.props.tone, scope, TEXT_TONES, 'default')
  return <div className={cn('min-w-0 [overflow-wrap:anywhere]', TEXT_VARIANT[variant], TEXT_TONE[tone])}>{text}</div>
}

const compactNumber = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 })
const fullNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

function StatValue({ value, tone }: { value: string | number; tone: 'default' | 'ok' | 'warn' }) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const measure = () => setNarrow(el.clientWidth > 0 && el.clientWidth < 170)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    return () => observer?.disconnect()
  }, [])
  const numeric = typeof value === 'number'
  const full = numeric ? fullNumber.format(value) : value
  const short = numeric ? compactNumber.format(value) : value
  const abbreviated = numeric && narrow && short !== full
  const valueNode = (
    <span
      aria-label={abbreviated ? full : undefined}
      className={cn(
        'block w-full font-display font-medium wrap-anywhere tabular-nums',
        STAT_TONE[tone],
        abbreviated ? 'text-xl leading-8' : 'text-2xl leading-8'
      )}
    >
      {abbreviated ? short : full}
    </span>
  )
  return (
    <span ref={ref} className="block w-full">
      {abbreviated ? (
        <Tooltip content={full} side="top" align="start">
          {valueNode}
        </Tooltip>
      ) : (
        valueNode
      )}
    </span>
  )
}

function StatView({ node }: { node: UiStatNode }) {
  const { scope } = useUiRuntime()
  const label = resolveString(node.props.label, scope)
  const value = resolveStatValue(node.props.value, scope)
  const hint = resolveOptionalString(node.props.hint, scope)
  const tone = resolveEnum(node.props.tone, scope, STAT_TONES, 'default')
  return (
    <div className="@container flex min-w-0 flex-col gap-0.5">
      <span className="text-xs leading-5 wrap-anywhere text-muted-foreground">{label}</span>
      <StatValue value={value} tone={tone} />
      {hint ? <span className="text-xs leading-5 wrap-anywhere text-muted-foreground">{hint}</span> : null}
    </div>
  )
}

function BadgeView({ node }: { node: UiBadgeNode }) {
  const { scope } = useUiRuntime()
  const text = resolveString(node.props.text, scope)
  const tone = resolveEnum(node.props.tone, scope, BADGE_TONES, 'default')
  return (
    <span
      data-test="ui-badge"
      className={cn(
        'inline-flex w-fit items-center rounded-full px-2.5 py-0.5 text-[11px] leading-4 font-medium',
        BADGE_TONE[tone]
      )}
    >
      {text}
    </span>
  )
}

function DividerView({ node }: { node: UiDividerNode }) {
  const { scope } = useUiRuntime()
  const label = resolveOptionalString(node.props?.label, scope)
  if (!label) {
    return <hr className="w-full border-0 border-t border-border" />
  }
  return (
    <div className="flex min-w-0 items-center gap-3" role="separator">
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <span className="shrink-0 text-xs leading-5 text-muted-foreground">{label}</span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  )
}

function TableView({ node }: { node: UiTableNode }) {
  const { scope } = useUiRuntime()
  const rawColumns = resolveUiProp(node.props.columns, scope)
  const columns = Array.isArray(rawColumns)
    ? rawColumns.slice(0, UI_LIMITS.maxTableColumns).map((col) => String(coerceCell(col)))
    : []
  const rawRows = resolveUiProp(node.props.rows, scope)
  const rows: (string | number)[][] = Array.isArray(rawRows)
    ? rawRows
        .slice(0, UI_LIMITS.maxTableRows)
        .filter((row): row is unknown[] => Array.isArray(row))
        .map((row) => row.slice(0, UI_LIMITS.maxTableColumns).map(coerceCell))
    : []
  const caption = resolveOptionalString(node.props.caption, scope)

  const fade = useEdgeFade<HTMLDivElement>('x', [rows.length, columns.length, JSON.stringify(rows).length])
  return (
    <div ref={fade.ref} className="min-w-0 overflow-x-auto" style={fade.style}>
      <table className="w-full border-collapse text-left text-xs leading-5">
        {caption ? (
          <caption className="pb-2 text-left text-xs leading-5 wrap-anywhere text-muted-foreground">{caption}</caption>
        ) : null}
        <thead>
          <tr className="border-b border-border">
            {columns.map((column, index) => (
              <th
                key={index}
                scope="col"
                className="py-2 pr-4 align-top font-medium wrap-anywhere text-muted-foreground last:pr-0"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-b border-border last:border-b-0">
              {row.map((cell, cellIndex) => (
                <td
                  key={cellIndex}
                  className={cn(
                    'py-2 pr-4 align-top text-foreground last:pr-0',
                    typeof cell === 'number' ? 'whitespace-nowrap tabular-nums' : 'wrap-anywhere tabular-nums'
                  )}
                >
                  {typeof cell === 'number' ? fullNumber.format(cell) : cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function BarValue({ value }: { value: number }) {
  const exact = fullNumber.format(value)
  const short = compactNumber.format(value)
  const abbreviated = short !== exact
  const content = abbreviated ? short : exact
  if (!abbreviated) {
    return <span className="shrink-0 text-[11px] leading-4 text-muted-foreground tabular-nums">{content}</span>
  }
  return (
    <Tooltip content={exact} side="top">
      <span aria-label={exact} className="shrink-0 text-[11px] leading-4 text-muted-foreground tabular-nums">
        {content}
      </span>
    </Tooltip>
  )
}

function BarChartView({ node }: { node: UiBarChartNode }) {
  const { scope } = useUiRuntime()
  const rawData = resolveUiProp(node.props.data, scope)
  const data: { label: string; value: number }[] = []
  if (Array.isArray(rawData)) {
    for (const item of rawData) {
      if (data.length >= UI_LIMITS.maxBars) break
      if (!isPlainRecord(item)) continue
      const num = typeof item.value === 'number' ? item.value : Number(item.value)
      if (!Number.isFinite(num)) continue
      const label =
        typeof item.label === 'string'
          ? item.label
          : typeof item.label === 'number' && Number.isFinite(item.label)
            ? String(item.label)
            : ''
      data.push({ label, value: num })
    }
  }
  const title = resolveOptionalString(node.props.title, scope)
  const unit = resolveOptionalString(node.props.unit, scope)
  const max = data.reduce((highest, item) => Math.max(highest, item.value), 0)
  const fade = useEdgeFade<HTMLDivElement>('x', [data.length, data.map((item) => item.value).join(',')])
  return (
    <div className="@container flex min-w-0 flex-col gap-2">
      {title || unit ? (
        <div className="flex items-baseline justify-between gap-2">
          {title ? (
            <span className="min-w-0 text-xs leading-5 wrap-anywhere text-muted-foreground">{title}</span>
          ) : null}
          {unit ? <span className="shrink-0 text-xs leading-5 text-muted-foreground">{unit}</span> : null}
        </div>
      ) : null}
      <div ref={fade.ref} className="scrollbar-hide min-w-0 overflow-x-auto" style={fade.style}>
        <div className="flex w-max min-w-full items-end gap-1.5" role="img" aria-label={title ?? '柱状图'}>
          {data.map((item, index) => {
            const ratio = max > 0 ? Math.max(0, item.value) / max : 0
            return (
              <div key={index} className="flex min-w-8 flex-1 basis-0 flex-col items-center gap-1">
                <BarValue value={item.value} />
                <div className="flex h-20 w-full items-end justify-center">
                  <div
                    className="w-full max-w-10 rounded-t-md bg-primary transition-[height] duration-150 ease-out motion-reduce:transition-none"
                    style={{ height: `${Math.min(1, ratio) * 100}%` }}
                  />
                </div>
                <TruncatedText
                  className="w-full text-center text-xs leading-5 text-muted-foreground"
                  tooltipText={item.label}
                >
                  {item.label}
                </TruncatedText>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function ProgressView({ node }: { node: UiProgressNode }) {
  const { scope } = useUiRuntime()
  const rawValue = resolveNumber(node.props.value, scope, 0)
  const rawMax = resolveNumber(node.props.max, scope, 100)
  const safeMax = rawMax > 0 ? rawMax : 100
  const clamped = Math.max(0, Math.min(safeMax, rawValue))
  const percent = Math.round((clamped / safeMax) * 100)
  const label = resolveOptionalString(node.props.label, scope)
  const hint = resolveOptionalString(node.props.hint, scope)
  const tone = resolveEnum(node.props.tone, scope, STAT_TONES, 'default')
  return (
    <div data-test="ui-progress" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs leading-5">
        {label ? <span className="min-w-0 wrap-anywhere text-foreground">{label}</span> : <span />}
        <span className={cn('shrink-0 text-right text-muted-foreground tabular-nums', !hint && 'min-w-[4.5ch]')}>
          {hint ?? `${percent}%`}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label ?? '进度'}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-150 ease-out motion-reduce:transition-none',
            PROGRESS_TONE[tone]
          )}
          style={{ width: `${(clamped / safeMax) * 100}%` }}
        />
      </div>
    </div>
  )
}

function SliderView({ node, path }: { node: UiSliderNode; path: string }) {
  const { scope, dispatch, getLocal, setLocal } = useUiRuntime()
  const { id, onChange } = node.props
  const label = resolveString(node.props.label, scope)
  const min = resolveNumber(node.props.min, scope, 0)
  const rawMax = resolveNumber(node.props.max, scope, 100)
  const max = rawMax >= min ? rawMax : min
  const rawStep = resolveNumber(node.props.step, scope, 1)
  const step = rawStep > 0 ? rawStep : 1
  const resolvedValue = resolveNumber(node.props.value, scope, min)
  const unit = resolveOptionalString(node.props.unit, scope)

  const localKey = `__slider:${id ?? path}`
  let current = resolvedValue
  if (!onChange) {
    const stored = getLocal(localKey, resolvedValue)
    if (typeof stored === 'number' && Number.isFinite(stored)) current = stored
  }

  const maxChars = Math.max(String(min).length, String(max).length) + (unit ? unit.length + 1 : 0)

  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="flex items-baseline justify-between gap-2 text-sm leading-6">
        <TruncatedText className="min-w-0 flex-1 text-foreground" tooltipText={label}>
          {label}
        </TruncatedText>
        <span
          className="shrink-0 text-right text-foreground tabular-nums"
          style={{ minWidth: `${maxChars}ch` }}
          data-test={id ? `ui-slider-value-${id}` : undefined}
        >
          {unit ? `${current} ${unit}` : current}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={current}
        aria-label={label}
        data-test={id ? `ui-slider-${id}` : undefined}
        onChange={(event) => {
          const next = Number(event.target.value)
          if (!Number.isFinite(next)) return
          if (onChange) dispatch(onChange, next)
          else setLocal(localKey, next)
        }}
        className="w-full accent-primary"
      />
      <span className="flex justify-between text-xs leading-5 text-muted-foreground tabular-nums">
        <span>{min}</span>
        <span>{max}</span>
      </span>
    </label>
  )
}

function ButtonView({ node }: { node: UiButtonNode }) {
  const { scope, dispatch } = useUiRuntime()
  const label = resolveString(node.props.label, scope)
  const disabled = resolveBoolean(node.props.disabled, scope, false)
  const variant = node.props.variant ?? 'primary'
  const { onClick } = node.props
  return (
    <Button
      size="sm"
      variant={variant}
      disabled={disabled}
      data-test="ui-button"
      onClick={() => {
        if (onClick) dispatch(onClick)
      }}
    >
      {label}
    </Button>
  )
}

function CheckboxView({ node, path }: { node: UiCheckboxNode; path: string }) {
  const { scope, dispatch, getLocal, setLocal } = useUiRuntime()
  const { id, onChange } = node.props
  const label = resolveString(node.props.label, scope)
  const resolvedChecked = resolveBoolean(node.props.checked, scope, false)
  const hint = resolveOptionalString(node.props.hint, scope)

  const localKey = `__checkbox:${id ?? path}`
  let checked = resolvedChecked
  if (!onChange) {
    const stored = getLocal(localKey, resolvedChecked)
    if (typeof stored === 'boolean') checked = stored
  }

  return (
    <label
      data-test={id ? `ui-checkbox-${id}` : 'ui-checkbox'}
      className="group flex min-h-8 min-w-0 cursor-pointer items-start gap-2.5 py-1 select-none"
    >
      <span className="relative mt-0.5 flex size-4 shrink-0 items-center justify-center">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => {
            const next = event.target.checked
            if (onChange) dispatch(onChange, next)
            else setLocal(localKey, next)
          }}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          className={cn(
            'flex size-4 items-center justify-center rounded border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-card',
            checked
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-muted-foreground/45 bg-background text-transparent group-hover:border-foreground/70'
          )}
        >
          <Check className="size-3" strokeWidth={2.5} />
        </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          className={cn(
            'text-sm leading-5 wrap-anywhere transition-colors',
            checked ? 'text-muted-foreground line-through' : 'text-foreground'
          )}
        >
          {label}
        </span>
        {hint ? <span className="text-xs leading-5 wrap-anywhere text-muted-foreground">{hint}</span> : null}
      </span>
    </label>
  )
}

function TabsView({ node, path }: { node: UiTabsNode; path: string }) {
  const { scope, dispatch, getLocal, setLocal } = useUiRuntime()
  const { id, onChange } = node.props
  const rawOptions = resolveUiProp(node.props.options, scope)
  const options: { label: string; value: string }[] = []
  const seen = new Set<string>()
  if (Array.isArray(rawOptions)) {
    for (const item of rawOptions) {
      if (options.length >= UI_LIMITS.maxTabOptions) break
      if (!isPlainRecord(item)) continue
      const optValue =
        typeof item.value === 'string'
          ? item.value
          : typeof item.value === 'number' && Number.isFinite(item.value)
            ? String(item.value)
            : null
      if (optValue === null || seen.has(optValue)) continue
      const optLabel =
        typeof item.label === 'string'
          ? item.label
          : typeof item.label === 'number' && Number.isFinite(item.label)
            ? String(item.label)
            : optValue
      seen.add(optValue)
      options.push({ label: optLabel, value: optValue })
    }
  }
  if (options.length === 0) return null

  const resolvedValue = resolveString(node.props.value, scope)
  const localKey = `__tabs:${id ?? path}`
  let candidate = resolvedValue
  if (!onChange) {
    const stored = getLocal(localKey, resolvedValue)
    if (typeof stored === 'string') candidate = stored
  }
  const activeValue = options.some((opt) => opt.value === candidate) ? candidate : options[0].value

  return (
    <div data-test={id ? `ui-tabs-${id}` : 'ui-tabs'} className="min-w-0">
      <Tabs
        variant="segment"
        value={activeValue}
        onValueChange={(next) => {
          if (onChange) dispatch(onChange, next)
          else setLocal(localKey, next)
        }}
      >
        <TabsList className="border border-border bg-muted/60">
          {options.map((option) => (
            <TabsTrigger key={option.value} value={option.value} className="h-7 px-3 text-xs">
              {option.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
    </div>
  )
}

function CalloutView({ node }: { node: UiCalloutNode }) {
  const { scope } = useUiRuntime()
  const text = resolveString(node.props.text, scope)
  const title = resolveOptionalString(node.props.title, scope)
  const tone = resolveEnum(node.props.tone, scope, CALLOUT_TONES, 'info')
  return (
    <div className={cn('rounded-xl border-l-2 bg-muted/60 px-3 py-2.5', CALLOUT_BORDER[tone])} role="note">
      {title ? <div className="text-sm leading-6 font-medium wrap-anywhere text-foreground">{title}</div> : null}
      <div className="text-sm leading-6 [overflow-wrap:anywhere] text-muted-foreground">{text}</div>
    </div>
  )
}

function ConditionalView({ node, path, depth }: { node: UiConditionalNode; path: string; depth: number }) {
  const { scope } = useUiRuntime()
  let truthy = false
  try {
    truthy = Boolean(evaluateUiExpr(node.test, scope))
  } catch {
    truthy = false
  }
  if (!node.alternate) {
    return node.consequent ? (
      <AgentDisclosure open={truthy}>{renderNode(node.consequent, `${path}.t`, depth + 1)}</AgentDisclosure>
    ) : null
  }
  const branch = truthy ? node.consequent : node.alternate
  if (!branch) return null
  return renderNode(branch, `${path}.${truthy ? 't' : 'f'}`, depth + 1)
}

function RepeatItemScope({
  parent,
  childScope,
  children,
}: {
  parent: UiRuntimeValue
  childScope: Record<string, unknown>
  children: ReactNode
}) {
  const value = useMemo<UiRuntimeValue>(() => ({ ...parent, scope: childScope }), [parent, childScope])
  return <UiRuntimeContext.Provider value={value}>{children}</UiRuntimeContext.Provider>
}

function RepeatView({ node, path, depth }: { node: UiRepeatNode; path: string; depth: number }) {
  const { scope, raw } = useUiRuntime()
  let items: unknown
  try {
    items = evaluateUiExpr(node.items, scope)
  } catch {
    return null
  }
  if (!Array.isArray(items) || items.length === 0) return null
  const bounded = items.slice(0, UI_LIMITS.maxChildren)
  const bindItem = !UI_BANNED_KEYS.has(node.itemParam)
  const bindIndex = Boolean(node.indexParam && !UI_BANNED_KEYS.has(node.indexParam))
  return (
    <>
      {bounded.map((item, index) => {
        const childScope: Record<string, unknown> = { ...scope }
        if (bindItem) childScope[node.itemParam] = item
        if (bindIndex && node.indexParam) childScope[node.indexParam] = index
        return (
          <RepeatItemScope key={index} parent={raw} childScope={childScope}>
            {renderNode(node.template, `${path}.${index}`, depth + 1)}
          </RepeatItemScope>
        )
      })}
    </>
  )
}

export interface UiBlockProps {
  blockKey: string
  tree: UiNode
  state?: UiStateDecl[]
  derived?: UiDerivedDecl[]
  streaming?: boolean
}

export function UiBlock({ blockKey, tree, state, derived, streaming }: UiBlockProps) {
  const overrides = useChatStore((s) => s.uiStateByKey[blockKey])
  const patchUiBlockState = useChatStore((s) => s.patchUiBlockState)
  const scope = useMemo(() => evaluateUiScope(state, overrides, derived), [state, overrides, derived])
  const patchState = useCallback(
    (patch: Record<string, UiJsonValue>) => {
      patchUiBlockState(blockKey, patch)
    },
    [blockKey, patchUiBlockState]
  )
  const getLocal = useCallback(
    (localKey: string, fallback: UiJsonValue): UiJsonValue => {
      if (overrides && Object.prototype.hasOwnProperty.call(overrides, localKey)) {
        const existing = overrides[localKey]
        if (existing !== undefined) return existing
      }
      return fallback
    },
    [overrides]
  )
  const setLocal = useCallback(
    (localKey: string, value: UiJsonValue) => {
      patchUiBlockState(blockKey, { [localKey]: value })
    },
    [blockKey, patchUiBlockState]
  )
  const runtime = useMemo<UiRuntimeValue>(
    () => ({ scope, patchState, getLocal, setLocal }),
    [scope, patchState, getLocal, setLocal]
  )

  return (
    <UiRuntimeContext.Provider value={runtime}>
      <div data-test="ui-block" data-ui-streaming={streaming ? 'true' : undefined} className="chat-ui my-3 min-w-0">
        {renderNode(tree, '0', 0)}
      </div>
    </UiRuntimeContext.Provider>
  )
}
