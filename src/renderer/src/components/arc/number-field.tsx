// Adapted from uiarc.dev/components/number-field (hugeicons replaced with lucide-react, zero new deps).
import { Minus, Plus } from 'lucide-react'
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type Variants,
} from 'motion/react'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { cn } from '@/lib/utils'
import { arcMotionTokensV2 as motionTokens } from './motion-tokens'
import { digitPresence, RollingDigit } from './rolling-digit'
import styles from './number-field.module.css'

export type NumberFieldAffix = string | ((value: number) => string)
export type NumberFieldSize = 'sm' | 'md' | 'lg'

export interface NumberFieldProps {
  label: string
  hideLabel?: boolean
  value?: number
  defaultValue?: number
  onValueChange?: (value: number) => void
  min?: number
  max?: number
  step?: number
  largeStep?: number
  description?: string
  disabled?: boolean
  id?: string
  prefix?: NumberFieldAffix
  suffix?: NumberFieldAffix
  scrub?: boolean
  locale?: string
  formatOptions?: { minimumFractionDigits?: number; maximumFractionDigits?: number; useGrouping?: boolean }
  size?: NumberFieldSize
  limitHint?: boolean | ((edge: 'min' | 'max', limit: number) => string)
  className?: string
  style?: CSSProperties
  'data-test'?: string
}

type Source = 'button' | 'key' | 'scrub' | 'type'
type Part = { key: string; digit: number } | { key: string; text: string }

const { spring, duration, blur } = motionTokens
const enterEase = [...motionTokens.ease.enter] as [number, number, number, number]
const exitEase = [...motionTokens.ease.standard] as [number, number, number, number]
const SCRUB_PX = 6
const HOLD_DELAY = 400
const HOLD_FASTEST = 40
const LIMIT_PUSH = 240
const LIMIT_HINT_MS = 1500
const UNDER_WARN_MS = 700

const decimalsOf = (value: number) => (String(value).split('.')[1] ?? '').length
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
const affixText = (affix: NumberFieldAffix | undefined, value: number) =>
  typeof affix === 'function' ? affix(value) : (affix ?? '')
const rubber = (distance: number, limit = 10) =>
  Math.sign(distance) * (1 - 1 / ((Math.abs(distance) * 0.55) / limit + 1)) * limit

function partsOf(value: number, format: Intl.NumberFormat): Part[] {
  const parts = format.formatToParts(value)
  let place = parts.reduce((count, part) => count + (part.type === 'integer' ? part.value.length : 0), 0)
  let fraction = 0
  return parts.flatMap((part, index): Part[] => {
    if (part.type === 'integer') return Array.from(part.value, (char) => ({ key: `i${--place}`, digit: Number(char) }))
    if (part.type === 'fraction')
      return Array.from(part.value, (char) => ({ key: `f${fraction++}`, digit: Number(char) }))
    return [
      {
        key:
          part.type === 'group'
            ? `g${place}`
            : part.type === 'decimal'
              ? 'd'
              : part.type === 'minusSign'
                ? 'm'
                : `${part.type}${index}`,
        text: part.value,
      },
    ]
  })
}

const slot: Variants = {
  enter: (direction: number) => ({
    width: 0,
    scale: 0.7,
    opacity: 0,
    y: `${direction * 0.3}em`,
    filter: `blur(${blur.soft}px)`,
  }),
  center: {
    width: 'auto',
    scale: 1,
    opacity: 1,
    y: 0,
    filter: 'blur(0px)',
    transitionEnd: { filter: 'none' },
    transition: {
      width: spring.morph,
      scale: spring.morph,
      opacity: spring.morph,
      y: spring.snappy,
      filter: { duration: duration.standard, ease: exitEase },
    },
  },
  exit: (direction: number) => ({
    width: 0,
    scale: 0.7,
    opacity: 0,
    y: `${direction * -0.3}em`,
    filter: `blur(${blur.subtle}px)`,
    transition: {
      width: spring.smooth,
      scale: spring.smooth,
      y: { duration: duration.fast, ease: exitEase },
      opacity: { duration: duration.instant },
      filter: { duration: duration.instant },
    },
  }),
}

const rest = (opacity: number) => ({ width: 'auto', scale: 1, opacity, y: 0, filter: 'none' })
const still: Variants = {
  enter: rest(0),
  center: { ...rest(1), transition: { duration: duration.instant } },
  exit: { width: 0, opacity: 0, transition: { duration: 0 } },
}
const cut: Variants = {
  enter: rest(1),
  center: { ...rest(1), transition: { duration: 0 } },
  exit: { width: 0, opacity: 0, transition: { duration: 0 } },
}
const stillDigit: Variants = {
  enter: { width: 'auto', opacity: 0 },
  center: { width: 'auto', opacity: 1, transition: { duration: duration.instant } },
  exit: { width: 0, opacity: 0, transition: { duration: 0 } },
}

function Digits({
  value,
  format,
  direction,
  instant,
}: {
  value: number
  format: Intl.NumberFormat
  direction: number
  instant: boolean
}) {
  const reduced = useReducedMotion()
  const variants = instant ? cut : reduced ? still : slot
  return (
    <AnimatePresence initial={false} custom={direction}>
      {partsOf(value, format).map((part) => (
        <motion.span
          key={part.key}
          className={'digit' in part ? styles.column : styles.symbol}
          custom={direction}
          variants={'digit' in part && !instant ? (reduced ? stillDigit : digitPresence) : variants}
          initial="enter"
          animate="center"
          exit="exit"
        >
          {'digit' in part ? (
            <RollingDigit digit={part.digit} direction={direction} reduced={instant || Boolean(reduced)} />
          ) : (
            part.text
          )}
        </motion.span>
      ))}
    </AnimatePresence>
  )
}

function AffixText({ text, direction, className }: { text: string; direction: number; className?: string }) {
  const reduced = useReducedMotion()
  return (
    <span className={className}>
      <AnimatePresence initial={false} custom={direction}>
        {Array.from(text, (char, index) => (
          <motion.span
            key={`${index}:${char}`}
            className={styles.char}
            custom={direction}
            variants={reduced ? still : slot}
            initial="enter"
            animate="center"
            exit="exit"
          >
            {char}
          </motion.span>
        ))}
      </AnimatePresence>
    </span>
  )
}

function LimitNote({ id, edge, text }: { id: string; edge: 1 | -1 | 0; text: string }) {
  const reduced = useReducedMotion()
  return (
    <AnimatePresence initial={false}>
      {edge !== 0 ? (
        <motion.span
          key="limit"
          id={id}
          className={styles.limit}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: `${edge * 0.45}em`, filter: `blur(${blur.subtle}px)` }}
          animate={{ opacity: 1, y: 0, filter: 'blur(0px)', transitionEnd: { filter: 'none' } }}
          exit={{
            opacity: 0,
            transition: { duration: reduced ? duration.instant : duration.standard, ease: exitEase },
          }}
          transition={
            reduced
              ? { duration: duration.instant }
              : { y: spring.snappy, opacity: { duration: duration.fast }, filter: { duration: duration.fast } }
          }
        >
          {text}
        </motion.span>
      ) : null}
    </AnimatePresence>
  )
}

function StepButton({
  toward,
  label,
  disabled,
  controls,
  limit,
  pressed,
  onPress,
  onRelease,
  onActivate,
}: {
  toward: 1 | -1
  label: string
  disabled?: boolean
  controls: string
  limit: boolean
  pressed: boolean
  onPress: () => void
  onRelease: () => void
  onActivate: () => void
}) {
  return (
    <button
      type="button"
      className={styles.step}
      disabled={disabled}
      aria-controls={controls}
      aria-label={`${toward > 0 ? '增加' : '减少'}${label}`}
      aria-disabled={limit || undefined}
      data-pressed={pressed || undefined}
      onPointerDown={(event) => {
        if (event.button === 0 && event.pointerType) onPress()
      }}
      onPointerUp={onRelease}
      onPointerLeave={onRelease}
      onPointerCancel={onRelease}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        if (event.detail === 0) onActivate()
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <span className={styles.icon}>{toward > 0 ? <Plus aria-hidden="true" /> : <Minus aria-hidden="true" />}</span>
    </button>
  )
}

export function NumberField({
  label,
  hideLabel = false,
  value,
  defaultValue = 0,
  onValueChange,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
  step: stepProp = 1,
  largeStep,
  description,
  disabled,
  id,
  prefix,
  suffix,
  scrub = false,
  locale = 'en-US',
  formatOptions,
  size = 'md',
  limitHint = true,
  className,
  style,
  'data-test': dataTest,
}: NumberFieldProps) {
  const reduced = useReducedMotion()
  const generatedId = useId()
  const inputId = id ?? generatedId
  const hintId = description ? `${inputId}-description` : undefined
  const limitId = `${inputId}-limit`
  const step = stepProp > 0 ? stepProp : 1
  const [internal, setInternal] = useState(defaultValue)
  const current = value ?? internal
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [pressed, setPressed] = useState(0)
  const [scrubbing, setScrubbing] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const [pushed, setPushed] = useState<1 | -1 | 0>(0)
  const [underWarn, setUnderWarn] = useState(false)
  const controlRef = useRef<HTMLDivElement>(null)
  const pushedTimer = useRef<number | undefined>(undefined)
  const underTimer = useRef<number | undefined>(undefined)
  const strainTimer = useRef<number | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)
  const groupRef = useRef<HTMLSpanElement>(null)
  const latest = useRef(current)
  const editStart = useRef(current)
  const hold = useRef<number | undefined>(undefined)
  const drag = useRef<{ pointer: number; x: number; from: number; active: boolean } | null>(null)
  const suppressClick = useRef(false)
  const shiftFrom = useRef<number | null>(null)
  const selectNext = useRef(false)
  const live = useRef<(direction: 1 | -1, steps: number, source: Source) => boolean>(() => false)
  const scrubX = useMotionValue(0)
  const shiftX = useMotionValue(0)
  const x = useTransform(() => scrubX.get() + shiftX.get())

  const base = Number.isFinite(min) ? min : 0
  const decimals = Math.max(decimalsOf(step), decimalsOf(base))
  const minFraction = formatOptions?.minimumFractionDigits ?? decimals
  const maxFraction = Math.max(minFraction, formatOptions?.maximumFractionDigits ?? decimals)
  const grouping = formatOptions?.useGrouping ?? false
  const format = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        minimumFractionDigits: minFraction,
        maximumFractionDigits: maxFraction,
        useGrouping: grouping,
        numberingSystem: 'latn',
      }),
    [locale, minFraction, maxFraction, grouping]
  )
  const symbols = useMemo(() => {
    const parts = new Intl.NumberFormat(locale).formatToParts(-1234.5)
    return {
      group: parts.find((part) => part.type === 'group')?.value ?? ',',
      decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
    }
  }, [locale])

  const round = (next: number) => Number(next.toFixed(decimals)) || 0
  const clamp = (next: number) => Math.min(max, Math.max(min, next))
  const snap = (next: number) => round(base + Math.round((next - base) / step) * step)
  const stepFrom = (from: number, steps: number) => {
    const index = (from - base) / step
    return round(base + ((steps > 0 ? Math.floor(index + 1e-7) : Math.ceil(index - 1e-7)) + steps) * step)
  }
  const spoken = (next: number) => `${affixText(prefix, next)}${format.format(next)}${affixText(suffix, next)}`.trim()
  const parse = (text: string) => {
    const normalized = text
      .split(symbols.group)
      .join('')
      .replace(symbols.decimal, '.')
      .replace(/[^\d.-]/g, '')
    if (!/\d/.test(normalized)) return null
    const parsed = Number(normalized)
    return Number.isFinite(parsed) ? parsed : null
  }

  const typed = editing ? parse(draft) : null
  const shown = typed ?? current
  const [trail, setTrail] = useState({ value: shown, direction: 1 as 1 | -1 })
  if (trail.value !== shown) setTrail({ value: shown, direction: shown > trail.value ? 1 : -1 })
  const direction = trail.value === shown ? trail.direction : shown > trail.value ? 1 : -1

  useEffect(
    () => () => {
      window.clearTimeout(hold.current)
      window.clearTimeout(pushedTimer.current)
      window.clearTimeout(underTimer.current)
      window.clearTimeout(strainTimer.current)
    },
    []
  )

  function strain(edge: 1 | -1) {
    const control = controlRef.current
    if (control) {
      control.dataset.strain = edge > 0 ? 'max' : 'min'
      window.clearTimeout(strainTimer.current)
      strainTimer.current = window.setTimeout(() => {
        delete control.dataset.strain
      }, 420)
    }
    if (limitHint) {
      setPushed(edge)
      window.clearTimeout(pushedTimer.current)
      pushedTimer.current = window.setTimeout(() => setPushed(0), LIMIT_HINT_MS)
    }
  }

  function commitValue(next: number, source: Source) {
    if (!Number.isFinite(next)) return false
    const clamped = clamp(next)
    const limit = Math.sign(next - clamped)
    if (limit && source !== 'scrub') {
      strain(limit > 0 ? 1 : -1)
      setAnnouncement(`${spoken(clamped)}，${limit > 0 ? '已达最大值' : '已达最小值'}`)
    } else if (source === 'button' && clamped !== latest.current) {
      setAnnouncement(spoken(clamped))
    }
    if (clamped === latest.current) return false
    latest.current = clamped
    if (value === undefined) setInternal(clamped)
    onValueChange?.(clamped)
    return true
  }

  const nudge = (toward: 1 | -1, steps: number, source: Source) =>
    commitValue(stepFrom(latest.current, toward * steps), source)

  useLayoutEffect(() => {
    latest.current = current
    live.current = nudge
  })

  function captureShift() {
    const group = groupRef.current
    if (group && shiftFrom.current === null) {
      shiftFrom.current = group.getBoundingClientRect().left - scrubX.get() - shiftX.get()
    }
  }

  useLayoutEffect(() => {
    const from = shiftFrom.current
    const group = groupRef.current
    shiftFrom.current = null
    if (selectNext.current) {
      selectNext.current = false
      const input = inputRef.current
      if (input && document.activeElement === input) {
        const end = input.value.length
        input.setSelectionRange(end, end)
      }
    }
    if (from === null || !group) return
    const delta = from - (group.getBoundingClientRect().left - scrubX.get() - shiftX.get())
    if (Math.abs(delta) < 0.5) return
    shiftX.set(shiftX.get() + delta)
    if (reduced) shiftX.jump(0)
    else animate(shiftX, 0, spring.morph)
  })

  function clearUnder() {
    window.clearTimeout(underTimer.current)
    setUnderWarn(false)
  }

  function commitDraft() {
    if (!editing) return
    captureShift()
    setEditing(false)
    clearUnder()
    const parsed = parse(draft)
    if (parsed !== null) commitValue(snap(parsed), 'type')
  }

  function stopHold() {
    window.clearTimeout(hold.current)
    hold.current = undefined
    setPressed(0)
  }

  function startHold(toward: 1 | -1, amount: number, source: Source) {
    stopHold()
    commitDraft()
    const steps = Math.max(1, Math.round(amount / step))
    if (source === 'button') setPressed(toward)
    let count = 0
    const tick = () => {
      const moved = live.current(toward, steps, source)
      hold.current = window.setTimeout(tick, moved ? Math.max(HOLD_FASTEST, 150 * 0.86 ** ++count) : LIMIT_PUSH)
    }
    hold.current = window.setTimeout(tick, nudge(toward, steps, source) ? HOLD_DELAY : LIMIT_PUSH + 120)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const large = largeStep ?? step * 10
    const moves: Record<string, [1 | -1, number]> = {
      ArrowUp: [1, event.shiftKey ? large : step],
      ArrowDown: [-1, event.shiftKey ? large : step],
      PageUp: [1, large],
      PageDown: [-1, large],
    }
    const move = moves[event.key]
    if (move) {
      event.preventDefault()
      if (!event.repeat) startHold(move[0], move[1], 'key')
      return
    }
    if (
      !editing &&
      ((event.key === 'Home' && Number.isFinite(min)) || (event.key === 'End' && max < Number.MAX_SAFE_INTEGER))
    ) {
      event.preventDefault()
      commitValue(event.key === 'Home' ? min : max, 'key')
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (editing) {
        selectNext.current = true
        commitDraft()
      } else {
        event.currentTarget.select()
      }
    }
    if (event.key === 'Escape' && editing) {
      event.preventDefault()
      event.stopPropagation()
      captureShift()
      setEditing(false)
      clearUnder()
      selectNext.current = true
      commitValue(editStart.current, 'type')
    }
  }

  function onChange(text: string) {
    const allowed = new RegExp(
      `[^0-9${escapeRegex(symbols.group)}${decimals || maxFraction ? escapeRegex(symbols.decimal) : ''}${min < 0 ? '\\-' : ''}]`,
      'g'
    )
    const next = text.replace(allowed, '')
    if (!editing) editStart.current = current
    captureShift()
    setDraft(next)
    setEditing(true)
    const parsed = parse(next)
    if (parsed !== null && parsed >= min && parsed <= max && snap(parsed) === parsed) commitValue(parsed, 'type')
    clearUnder()
    if (parsed !== null && parsed < min) underTimer.current = window.setTimeout(() => setUnderWarn(true), UNDER_WARN_MS)
  }

  function onScrubStart(event: PointerEvent<HTMLLabelElement>) {
    suppressClick.current = false
    if (!scrub || disabled || event.button !== 0) return
    commitDraft()
    drag.current = { pointer: event.pointerId, x: event.clientX, from: latest.current, active: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function onScrubMove(event: PointerEvent<HTMLLabelElement>) {
    const state = drag.current
    if (!state || state.pointer !== event.pointerId) return
    const dx = event.clientX - state.x
    if (!state.active) {
      if (Math.abs(dx) < 3) return
      state.active = true
      setScrubbing(true)
    }
    const travel = dx / SCRUB_PX
    const steps = Math.trunc(travel)
    commitValue(steps ? stepFrom(state.from, steps) : state.from, 'scrub')
    const raw = state.from + travel * step
    const over = raw > max ? ((raw - max) / step) * SCRUB_PX : raw < min ? ((raw - min) / step) * SCRUB_PX : 0
    scrubX.set(reduced ? 0 : rubber(over))
  }

  function onScrubEnd(event: PointerEvent<HTMLLabelElement>) {
    const state = drag.current
    if (!state || state.pointer !== event.pointerId) return
    drag.current = null
    if (!state.active) return
    suppressClick.current = true
    setScrubbing(false)
    animate(scrubX, 0, reduced ? { duration: 0 } : spring.snappy)
    setAnnouncement(spoken(latest.current))
  }

  const stepper = (toward: 1 | -1) => ({
    toward,
    label,
    disabled,
    controls: inputId,
    limit: toward > 0 ? shown >= max : shown <= min,
    pressed: pressed === toward,
  })
  const outside: 1 | -1 | 0 = typed === null ? 0 : typed > max ? 1 : typed < min && underWarn ? -1 : 0
  const noteEdge = limitHint ? outside || pushed : 0
  const noteLimit = noteEdge > 0 ? max : min
  const noteText = !noteEdge
    ? ''
    : typeof limitHint === 'function'
      ? limitHint(noteEdge > 0 ? 'max' : 'min', noteLimit)
      : `${noteEdge > 0 ? '最大' : '最小'} ${spoken(noteLimit)}`
  const describedBy = [hintId, outside && limitHint ? limitId : undefined].filter(Boolean).join(' ') || undefined

  return (
    <div className={cn(styles.field, className)} data-size={size} style={style}>
      {!hideLabel || noteEdge !== 0 ? (
        <div className={cn(styles.head, hideLabel && styles.headCompact)}>
          {hideLabel ? (
            <span />
          ) : (
            <label
              htmlFor={inputId}
              className={styles.label}
              data-scrub={(scrub && !disabled) || undefined}
              onPointerDown={onScrubStart}
              onPointerMove={onScrubMove}
              onPointerUp={onScrubEnd}
              onPointerCancel={onScrubEnd}
              onClick={(event) => {
                if (suppressClick.current) {
                  event.preventDefault()
                  suppressClick.current = false
                }
              }}
            >
              {label}
            </label>
          )}
          <LimitNote id={limitId} edge={noteEdge} text={noteText} />
        </div>
      ) : null}
      <div
        ref={controlRef}
        className={styles.control}
        data-scrubbing={scrubbing || undefined}
        data-disabled={disabled || undefined}
        data-warn={outside ? (outside > 0 ? 'max' : 'min') : undefined}
      >
        <StepButton
          {...stepper(-1)}
          onPress={() => startHold(-1, step, 'button')}
          onRelease={stopHold}
          onActivate={() => {
            commitDraft()
            nudge(-1, 1, 'button')
          }}
        />
        <div
          className={styles.valueWrap}
          onMouseDown={(event) => {
            if (event.target !== inputRef.current) event.preventDefault()
          }}
          onClick={(event) => {
            if (!disabled && event.target !== inputRef.current) {
              inputRef.current?.focus()
              inputRef.current?.select()
            }
          }}
        >
          <motion.span ref={groupRef} className={styles.value} style={{ x }}>
            <AffixText text={affixText(prefix, shown)} direction={direction} className={styles.affix} />
            <span className={styles.number}>
              <span className={styles.display} data-hidden={editing || undefined} aria-hidden="true">
                <Digits value={shown} format={format} direction={direction} instant={editing} />
              </span>
              {editing ? (
                <span className={styles.mirror} aria-hidden="true">
                  {draft}
                </span>
              ) : null}
              <input
                ref={inputRef}
                id={inputId}
                data-test={dataTest}
                className={styles.input}
                type="text"
                role="spinbutton"
                aria-label={hideLabel ? label : undefined}
                inputMode={min < 0 ? 'text' : decimals || maxFraction ? 'decimal' : 'numeric'}
                autoComplete="off"
                spellCheck={false}
                value={editing ? draft : format.format(current)}
                disabled={disabled}
                aria-describedby={describedBy}
                aria-invalid={outside ? true : undefined}
                aria-valuenow={current}
                aria-valuetext={spoken(current)}
                aria-valuemin={Number.isFinite(min) ? min : undefined}
                aria-valuemax={max < Number.MAX_SAFE_INTEGER ? max : undefined}
                onChange={(event) => onChange(event.currentTarget.value)}
                onKeyDown={onKeyDown}
                onKeyUp={(event) => {
                  if (/^(Arrow(Up|Down)|Page(Up|Down))$/.test(event.key)) stopHold()
                }}
                onBlur={() => {
                  stopHold()
                  commitDraft()
                }}
              />
            </span>
            <AffixText text={affixText(suffix, shown)} direction={direction} className={styles.affix} />
          </motion.span>
        </div>
        <StepButton
          {...stepper(1)}
          onPress={() => startHold(1, step, 'button')}
          onRelease={stopHold}
          onActivate={() => {
            commitDraft()
            nudge(1, 1, 'button')
          }}
        />
      </div>
      <AnimatePresence initial={false}>
        {description ? (
          <motion.span
            key="message"
            className={styles.messageSlot}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={reduced ? { duration: 0 } : { duration: duration.standard, ease: enterEase }}
          >
            <span id={hintId} className={styles.hint}>
              {description}
            </span>
          </motion.span>
        ) : null}
      </AnimatePresence>
      <span className={styles.srOnly} aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </div>
  )
}
