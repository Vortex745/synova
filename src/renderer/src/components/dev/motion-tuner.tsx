import { createRoot } from 'react-dom/client'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs'
import {
  DEFAULT_MOTION_TOKENS,
  MOTION_KINDS,
  bezierPeak,
  cubicBezierPoints,
  curvePeak,
  effectiveMs,
  getMotionTokens,
  menuEaseCss,
  motionTokensSnippet,
  panelSpringSpec,
  previewSpringSpec,
  replayMotion,
  resetMotionKind,
  setMotionRate,
  springLinear,
  springPoints,
  toastSpringSpec,
  updateMotionKind,
  useMotionTokens,
  type CurvePoint,
  type MotionKind,
  type MotionTokens,
} from '@/lib/motion-tokens'

// Dev-only live tuning panel. Mounted from main.tsx behind import.meta.env.DEV,
// so production bundles never include it. It writes the same tokens the
// components read, and replays mounted elements of the active kind.

const KIND_LABELS: Record<MotionKind, string> = {
  menu: 'Menu',
  submenu: 'Submenu',
  panel: 'Panel',
  preview: 'Preview',
  toolbar: 'Toolbar',
  tooltip: 'Tooltip',
  accordion: 'Accordion',
  list: 'List',
  toast: 'Toast',
  page: 'Page',
}

type Field = 'squash' | 'offset' | 'bounceY1' | 'scale' | 'damping' | 'lag' | 'slide' | 'duration' | 'stagger' | 'speed'

interface RowDef {
  field: Field
  label: string
  hint?: string
  min: number
  max: number
  step: number
  defaultValue: number
  unit: string
  format: (value: number) => string
}

function overshootPercent(y1: number): number {
  return (bezierPeak(0.2, y1, 0.35, 1).y - 1) * 100
}

function numberText(value: number): string {
  return Number(value.toFixed(2)).toString()
}

function rowsFor(kind: MotionKind): RowDef[] {
  const d = DEFAULT_MOTION_TOKENS[kind] as unknown as Record<Field, number>
  const speed: RowDef = {
    field: 'speed',
    label: 'Speed',
    hint: 'duration factor',
    min: 0.5,
    max: 2,
    step: 0.05,
    defaultValue: 1,
    unit: '×',
    format: numberText,
  }
  switch (kind) {
    case 'menu':
    case 'submenu':
      return [
        {
          field: 'squash',
          label: 'Squash',
          hint: kind === 'menu' ? 'height it starts at' : 'width it starts at',
          min: 0.5,
          max: 1,
          step: 0.01,
          defaultValue: d.squash,
          unit: '',
          format: (v) => v.toFixed(2),
        },
        {
          field: 'offset',
          label: 'Offset',
          min: 0,
          max: 24,
          step: 1,
          defaultValue: d.offset,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'bounceY1',
          label: 'Bounce',
          hint: 'cubic-bezier(0.2, y1, 0.35, 1)',
          min: 1,
          max: 2.2,
          step: 0.01,
          defaultValue: d.bounceY1,
          unit: '%',
          format: (v) => `+${overshootPercent(v).toFixed(1)}%`,
        },
        speed,
      ]
    case 'panel':
      return [
        {
          field: 'scale',
          label: 'Start scale',
          min: 0.6,
          max: 1,
          step: 0.01,
          defaultValue: d.scale,
          unit: '',
          format: (v) => v.toFixed(2),
        },
        {
          field: 'damping',
          label: 'Damping ratio',
          min: 0.35,
          max: 1,
          step: 0.01,
          defaultValue: d.damping,
          unit: '',
          format: (v) => v.toFixed(2),
        },
        speed,
      ]
    case 'preview':
      return [
        {
          field: 'scale',
          label: 'Start scale',
          min: 0.5,
          max: 1,
          step: 0.01,
          defaultValue: d.scale,
          unit: '',
          format: (v) => v.toFixed(2),
        },
        {
          field: 'damping',
          label: 'Damping',
          hint: 'at stiffness 600',
          min: 16,
          max: 50,
          step: 1,
          defaultValue: d.damping,
          unit: '',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
    case 'toolbar':
      return [
        {
          field: 'lag',
          label: 'Lag',
          hint: 'buttons trail surface',
          min: 0,
          max: 120,
          step: 1,
          defaultValue: d.lag,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'slide',
          label: 'Slide',
          min: 0,
          max: 40,
          step: 1,
          defaultValue: d.slide,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
    case 'tooltip':
      return [
        {
          field: 'duration',
          label: 'Duration',
          min: 60,
          max: 400,
          step: 5,
          defaultValue: d.duration,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'offset',
          label: 'Offset',
          min: 0,
          max: 24,
          step: 1,
          defaultValue: d.offset,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
    case 'accordion':
      return [
        {
          field: 'duration',
          label: 'Duration',
          min: 100,
          max: 600,
          step: 5,
          defaultValue: d.duration,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'offset',
          label: 'Offset',
          min: 0,
          max: 24,
          step: 1,
          defaultValue: d.offset,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'stagger',
          label: 'Stagger',
          hint: 'content delay',
          min: 0,
          max: 160,
          step: 1,
          defaultValue: d.stagger,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
    case 'list':
      return [
        {
          field: 'duration',
          label: 'Duration',
          min: 80,
          max: 600,
          step: 5,
          defaultValue: d.duration,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'offset',
          label: 'Offset',
          min: 0,
          max: 24,
          step: 1,
          defaultValue: d.offset,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'stagger',
          label: 'Stagger',
          min: 0,
          max: 100,
          step: 1,
          defaultValue: d.stagger,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
    case 'toast':
      return [
        {
          field: 'duration',
          label: 'Duration',
          hint: 'spring 600 / 30',
          min: 160,
          max: 800,
          step: 5,
          defaultValue: d.duration,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'offset',
          label: 'Offset',
          min: 0,
          max: 32,
          step: 1,
          defaultValue: d.offset,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'stagger',
          label: 'Stagger',
          hint: 'content delay',
          min: 0,
          max: 120,
          step: 1,
          defaultValue: d.stagger,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
    case 'page':
      return [
        {
          field: 'duration',
          label: 'Duration',
          min: 120,
          max: 600,
          step: 5,
          defaultValue: d.duration,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'offset',
          label: 'Offset',
          min: 0,
          max: 24,
          step: 1,
          defaultValue: d.offset,
          unit: 'px',
          format: (v) => String(Math.round(v)),
        },
        {
          field: 'stagger',
          label: 'Stagger',
          hint: 'content delay',
          min: 0,
          max: 120,
          step: 1,
          defaultValue: d.stagger,
          unit: 'ms',
          format: (v) => String(Math.round(v)),
        },
        speed,
      ]
  }
}

interface CurveData {
  points: CurvePoint[]
  peak: CurvePoint
  durationMs: number
  hasOvershoot: boolean
}

const ENTER_POINTS = cubicBezierPoints(0.22, 1, 0.36, 1)

function curveFor(kind: MotionKind, tokens: MotionTokens): CurveData {
  if (kind === 'menu' || kind === 'submenu') {
    const durationMs = effectiveMs(kind, tokens[kind].duration, tokens)
    const points = cubicBezierPoints(0.2, tokens[kind].bounceY1, 0.35, 1)
    const peak = bezierPeak(0.2, tokens[kind].bounceY1, 0.35, 1)
    return { points, peak, durationMs, hasOvershoot: peak.y > 1.005 }
  }
  if (kind === 'panel') {
    const durationMs = effectiveMs('panel', tokens.panel.duration, tokens)
    const spec = panelSpringSpec(tokens.panel.damping, durationMs)
    const points = springPoints(spec)
    const peak = curvePeak(points)
    return { points, peak, durationMs, hasOvershoot: peak.y > 1.005 }
  }
  if (kind === 'preview') {
    const spec = previewSpringSpec(tokens)
    const points = springPoints(spec)
    const peak = curvePeak(points)
    return { points, peak, durationMs: spec.durationMs, hasOvershoot: peak.y > 1.005 }
  }
  if (kind === 'toast') {
    const spec = toastSpringSpec(tokens)
    const points = springPoints(spec)
    const peak = curvePeak(points)
    return { points, peak, durationMs: spec.durationMs, hasOvershoot: peak.y > 1.005 }
  }
  const base =
    kind === 'toolbar'
      ? tokens.toolbar.duration
      : kind === 'tooltip'
        ? tokens.tooltip.duration
        : kind === 'accordion'
          ? tokens.accordion.duration
          : kind === 'list'
            ? tokens.list.duration
            : tokens.page.duration
  const durationMs = effectiveMs(kind, base, tokens)
  return { points: ENTER_POINTS, peak: { x: 1, y: 1 }, durationMs, hasOvershoot: false }
}

function sampleY(points: CurvePoint[], x: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    if (a && b && x <= b.x) {
      const t = b.x === a.x ? 1 : (x - a.x) / (b.x - a.x)
      return a.y + (b.y - a.y) * t
    }
  }
  return 1
}

const PANEL_STYLE: CSSProperties = {
  position: 'fixed',
  zIndex: 200,
  width: 392,
  maxHeight: 'calc(100vh - 16px)',
  overflowY: 'auto',
  borderRadius: 14,
  border: '1px solid var(--border-strong)',
  background: 'var(--popover)',
  color: 'var(--popover-foreground)',
  boxShadow: '0 18px 44px -14px rgb(0 0 0 / 0.4)',
  padding: 10,
  fontSize: 12,
  lineHeight: 1.35,
  userSelect: 'none',
}

const SMALL_BUTTON: CSSProperties = {
  height: 24,
  padding: '0 8px',
  borderRadius: 999,
  border: '1px solid var(--border-strong)',
  background: 'transparent',
  color: 'var(--foreground)',
  fontSize: 11,
  fontWeight: 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

const RANGE_CSS = `
.mt-range { -webkit-appearance: none; appearance: none; width: 100%; height: 18px; margin: 0; background: transparent; cursor: pointer; outline: none; }
.mt-range::-webkit-slider-runnable-track { height: 6px; border-radius: 999px; border: 1px solid var(--border-strong); box-sizing: border-box; background: linear-gradient(to right, var(--foreground) 0%, var(--foreground) var(--fill, 50%), transparent var(--fill, 50%)); }
.mt-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 6px; height: 16px; border-radius: 2px; border: 0; background: var(--foreground); margin-top: -6px; }
.mt-range:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 2px var(--ring); }
`

function SliderRow({
  row,
  value,
  onChange,
  onRelease,
}: {
  row: RowDef
  value: number
  onChange: (value: number) => void
  onRelease: () => void
}) {
  const percent = ((value - row.min) / (row.max - row.min)) * 100
  const defaultPercent = ((row.defaultValue - row.min) / (row.max - row.min)) * 100
  const display =
    row.field === 'bounceY1' ? `+${overshootPercent(value).toFixed(1)}%` : `${row.format(value)}${row.unit}`
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '82px minmax(0, 1fr) 62px', gap: 8, alignItems: 'center' }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 11, fontWeight: 500 }}>{row.label}</div>
        {row.hint ? (
          <div
            style={{
              fontSize: 10,
              color: 'var(--muted-foreground)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {row.hint}
          </div>
        ) : null}
      </div>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: `calc(${defaultPercent}% - 0.5px)`,
            top: 2,
            bottom: 2,
            width: 1,
            background: 'var(--muted-foreground)',
            opacity: 0.75,
            pointerEvents: 'none',
            zIndex: 1,
          }}
        />
        <input
          className="mt-range"
          type="range"
          min={row.min}
          max={row.max}
          step={row.step}
          value={value}
          aria-label={row.label}
          style={{ '--fill': `${Math.max(0, Math.min(100, percent))}%` } as CSSProperties}
          onChange={(event) => onChange(Number(event.target.value))}
          onPointerUp={onRelease}
          onKeyUp={onRelease}
          onBlur={onRelease}
        />
      </div>
      <div
        style={{
          border: '1px solid var(--border-strong)',
          borderRadius: 6,
          padding: '2px 6px',
          textAlign: 'right',
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          fontSize: 11,
        }}
      >
        {display}
      </div>
    </div>
  )
}

function CurveGraph({ data, playhead }: { data: CurveData; playhead: number | null }) {
  const width = 372
  const height = 92
  const padLeft = 8
  const padRight = 8
  const padTop = 10
  const padBottom = 18
  const yMax = Math.max(1.12, data.peak.y + 0.04)
  const px = (x: number) => padLeft + x * (width - padLeft - padRight)
  const py = (y: number) => height - padBottom - (y / yMax) * (height - padTop - padBottom)
  const path = data.points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${px(point.x).toFixed(2)} ${py(point.y).toFixed(2)}`)
    .join(' ')
  const peakLabel = data.hasOvershoot
    ? `Peak +${((data.peak.y - 1) * 100).toFixed(1)}% at ${Math.round(data.peak.x * data.durationMs)}ms`
    : 'No overshoot'
  return (
    <div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label="Curve progress over time"
      >
        <line
          x1={px(0)}
          y1={py(1)}
          x2={px(1)}
          y2={py(1)}
          stroke="var(--border-strong)"
          strokeDasharray="3 3"
          strokeWidth="1"
        />
        <line x1={px(0)} y1={py(0)} x2={px(1)} y2={py(0)} stroke="var(--border)" strokeWidth="1" />
        <path
          d={path}
          fill="none"
          stroke="var(--foreground)"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {data.hasOvershoot ? (
          <>
            <line
              x1={px(data.peak.x)}
              y1={py(1)}
              x2={px(data.peak.x)}
              y2={py(data.peak.y)}
              stroke="var(--muted-foreground)"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle
              cx={px(data.peak.x)}
              cy={py(data.peak.y)}
              r="3"
              fill="var(--accent)"
              stroke="var(--foreground)"
              strokeWidth="1"
            />
          </>
        ) : null}
        {playhead !== null ? (
          <circle cx={px(playhead)} cy={py(sampleY(data.points, playhead))} r="3.5" fill="var(--foreground)" />
        ) : null}
      </svg>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: 8,
          fontSize: 10,
          color: 'var(--muted-foreground)',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <span>0ms</span>
        <span style={{ color: 'var(--foreground)' }}>{peakLabel}</span>
        <span>{Math.round(data.durationMs)}ms</span>
      </div>
    </div>
  )
}

function Specimen({ kind, tick, tokens }: { kind: MotionKind; tick: number; tokens: MotionTokens }) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLDivElement | null>>([])
  const tokensRef = useRef(tokens)
  useEffect(() => {
    tokensRef.current = tokens
  })

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    stage.getAnimations({ subtree: true }).forEach((animation) => animation.cancel())
    const t = tokensRef.current
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const animations: Animation[] = []
    const play = (element: Element | null | undefined, keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
      if (!element) return
      try {
        animations.push(element.animate(keyframes, options))
      } catch {
        animations.push(
          element.animate(keyframes, { duration: options.duration, delay: options.delay, easing: 'ease-out' })
        )
      }
    }
    const card = cardRef.current
    if (reduce) {
      play(card, [{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: 'ease-out', fill: 'both' })
      return () => animations.forEach((animation) => animation.cancel())
    }
    if (kind === 'menu' || kind === 'submenu') {
      const k = t[kind]
      const duration = effectiveMs(kind, k.duration, t)
      const transform =
        kind === 'menu'
          ? `translateY(${-k.offset}px) scale(0.96, ${k.squash})`
          : `translateX(${-k.offset}px) scale(${k.squash}, 0.98)`
      play(
        card,
        [{ transform }, { transform: kind === 'menu' ? 'translateY(0px) scale(1, 1)' : 'translateX(0px) scale(1, 1)' }],
        {
          duration,
          easing: menuEaseCss(kind, t),
          fill: 'both',
        }
      )
      play(card, [{ opacity: 0 }, { opacity: 1 }], {
        duration: effectiveMs(kind, 170, t),
        easing: 'ease',
        fill: 'both',
      })
    } else if (kind === 'panel') {
      const duration = effectiveMs('panel', t.panel.duration, t)
      const spec = panelSpringSpec(t.panel.damping, duration)
      play(
        card,
        [{ transform: `translateY(8px) scale(${t.panel.scale})` }, { transform: 'translateY(0px) scale(1)' }],
        {
          duration,
          easing: springLinear(spec),
          fill: 'both',
        }
      )
      play(card, [{ opacity: 0 }, { opacity: 1 }], {
        duration: effectiveMs('panel', 80, t),
        easing: 'ease-out',
        fill: 'both',
      })
    } else if (kind === 'preview') {
      const spec = previewSpringSpec(t)
      play(card, [{ transform: `scale(${t.preview.scale})` }, { transform: 'scale(1)' }], {
        duration: spec.durationMs,
        easing: springLinear(spec),
        fill: 'both',
      })
      play(card, [{ opacity: 0 }, { opacity: 1 }], {
        duration: effectiveMs('preview', 110, t),
        easing: 'ease-out',
        fill: 'both',
      })
    } else if (kind === 'toast') {
      const spec = toastSpringSpec(t)
      play(
        card,
        [{ transform: `translateY(${-t.toast.offset}px) scale(0.96)` }, { transform: 'translateY(0px) scale(1)' }],
        {
          duration: spec.durationMs,
          easing: springLinear(spec),
          fill: 'both',
        }
      )
      play(card, [{ opacity: 0 }, { opacity: 1 }], { duration: spec.durationMs / 2, easing: 'ease-out', fill: 'both' })
    } else if (kind === 'tooltip') {
      play(
        card,
        [{ transform: `translateY(${t.tooltip.offset}px) scale(0.97)` }, { transform: 'translateY(0px) scale(1)' }],
        {
          duration: effectiveMs('tooltip', t.tooltip.duration, t),
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'both',
        }
      )
      play(card, [{ opacity: 0 }, { opacity: 1 }], {
        duration: effectiveMs('tooltip', 100, t),
        easing: 'ease-out',
        fill: 'both',
      })
    } else if (kind === 'toolbar') {
      const surfaceFade = effectiveMs('toolbar', 140, t)
      const surfaceSettle = effectiveMs('toolbar', 160, t)
      const buttonDuration = effectiveMs('toolbar', t.toolbar.duration, t)
      const lag = effectiveMs('toolbar', t.toolbar.lag, t)
      play(
        card,
        [
          { opacity: 0, transform: 'translateY(-3px) scale(0.96)' },
          { opacity: 1, transform: 'translateY(0px) scale(1)' },
        ],
        {
          duration: surfaceSettle,
          easing: 'ease',
          fill: 'both',
        }
      )
      play(card, [{ opacity: 0 }, { opacity: 1 }], { duration: surfaceFade, easing: 'ease', fill: 'both' })
      itemRefs.current.forEach((item) => {
        play(
          item,
          [
            { opacity: 0.72, transform: `translateX(${-t.toolbar.slide}px)` },
            { opacity: 1, transform: 'translateX(0px)' },
          ],
          {
            duration: buttonDuration,
            delay: lag,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'both',
          }
        )
      })
    } else if (kind === 'accordion') {
      const duration = effectiveMs('accordion', t.accordion.duration, t)
      const delay = effectiveMs('accordion', t.accordion.stagger, t)
      play(card, [{ height: '0px' }, { height: '48px' }], {
        duration,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'both',
      })
      play(
        contentRef.current,
        [
          { opacity: 0, transform: `translateY(${-t.accordion.offset}px)` },
          { opacity: 1, transform: 'translateY(0px)' },
        ],
        {
          duration,
          delay,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'both',
        }
      )
    } else if (kind === 'list') {
      const duration = effectiveMs('list', t.list.duration, t)
      const stagger = effectiveMs('list', t.list.stagger, t)
      itemRefs.current.forEach((item, index) => {
        const delay = Math.min(index, 8) * stagger
        play(
          item,
          [
            { opacity: 0, transform: `translateY(${t.list.offset}px)` },
            { opacity: 1, transform: 'translateY(0px)' },
          ],
          {
            duration,
            delay,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'both',
          }
        )
        play(item, [{ opacity: 0 }, { opacity: 1 }], {
          duration: duration / 2,
          delay,
          easing: 'ease-out',
          fill: 'both',
        })
      })
    } else {
      const duration = effectiveMs('page', t.page.duration, t)
      const opacity = effectiveMs('page', 160, t)
      const delay = effectiveMs('page', t.page.stagger, t)
      play(card, [{ transform: `translateX(${t.page.offset}px)` }, { transform: 'translateX(0px)' }], {
        duration,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'both',
      })
      play(card, [{ opacity: 0 }, { opacity: 1 }], { duration: opacity, easing: 'ease-out', fill: 'both' })
      play(contentRef.current, [{ opacity: 0 }, { opacity: 1 }], {
        duration: opacity,
        delay,
        easing: 'ease-out',
        fill: 'both',
      })
    }
    return () => animations.forEach((animation) => animation.cancel())
  }, [kind, tick])

  const cardBase: CSSProperties = {
    borderRadius: 8,
    border: '1px solid var(--border-strong)',
    background: 'var(--card)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 10,
    color: 'var(--muted-foreground)',
    overflow: 'hidden',
  }

  return (
    <div
      ref={stageRef}
      aria-hidden="true"
      style={{
        position: 'relative',
        height: 68,
        borderRadius: 10,
        border: '1px solid var(--border)',
        background: 'color-mix(in oklab, var(--muted) 55%, transparent)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        marginBottom: 8,
      }}
    >
      {kind === 'list' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: 170 }}>
          {[0, 1, 2, 3].map((index) => (
            <div
              key={index}
              ref={(element) => {
                itemRefs.current[index] = element
              }}
              style={{ ...cardBase, height: 9, justifyContent: 'flex-start', paddingLeft: 8, fontSize: 0 }}
            />
          ))}
        </div>
      ) : kind === 'toolbar' ? (
        <div
          ref={cardRef}
          style={{ ...cardBase, height: 28, width: 170, gap: 6, padding: '0 6px', transformOrigin: 'center bottom' }}
        >
          {[0, 1, 2].map((index) => (
            <div
              key={index}
              ref={(element) => {
                itemRefs.current[index] = element
              }}
              style={{ height: 16, flex: 1, borderRadius: 999, background: 'var(--foreground)', opacity: 0.85 }}
            />
          ))}
        </div>
      ) : kind === 'accordion' ? (
        <div ref={cardRef} style={{ ...cardBase, width: 170, height: 48, alignItems: 'flex-start', padding: 8 }}>
          <div ref={contentRef} style={{ width: '100%' }}>
            <div style={{ height: 8, borderRadius: 999, background: 'var(--foreground)', opacity: 0.75 }} />
            <div
              style={{
                marginTop: 6,
                height: 8,
                width: '72%',
                borderRadius: 999,
                background: 'var(--muted-foreground)',
                opacity: 0.45,
              }}
            />
          </div>
        </div>
      ) : (
        <div
          ref={cardRef}
          style={{
            ...cardBase,
            width: kind === 'tooltip' ? 92 : kind === 'toast' ? 170 : 128,
            height: kind === 'tooltip' ? 22 : kind === 'toast' ? 26 : 50,
            transformOrigin:
              kind === 'menu'
                ? 'center top'
                : kind === 'submenu'
                  ? 'left center'
                  : kind === 'tooltip'
                    ? 'center bottom'
                    : kind === 'toast'
                      ? 'center top'
                      : 'center',
          }}
        >
          {kind === 'page' ? (
            <div
              ref={contentRef}
              style={{ width: '70%', height: 8, borderRadius: 999, background: 'var(--foreground)', opacity: 0.75 }}
            />
          ) : kind === 'panel' || kind === 'preview' ? (
            'window'
          ) : (
            kind
          )}
        </div>
      )}
    </div>
  )
}

export function MotionTuner() {
  const tokens = useMotionTokens()
  const [kind, setKind] = useState<MotionKind>('menu')
  const [tick, setTick] = useState(0)
  const [playhead, setPlayhead] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ dx: number; dy: number } | null>(null)
  const rafRef = useRef<number | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  const rows = useMemo(() => rowsFor(kind), [kind])
  const values = tokens[kind] as unknown as Record<Field, number>
  const curve = useMemo(() => curveFor(kind, tokens), [kind, tokens])

  const modified = rows.some((row) => Math.abs(values[row.field] - row.defaultValue) > 1e-6)

  const replay = useCallback(() => {
    setTick((value) => value + 1)
    replayMotion(kind)
    const duration = curveFor(kind, getMotionTokens()).durationMs
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    const startedAt = performance.now()
    const step = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / Math.max(1, duration))
      setPlayhead(progress)
      if (progress < 1) {
        rafRef.current = requestAnimationFrame(step)
      } else {
        rafRef.current = null
        window.setTimeout(() => setPlayhead(null), 240)
      }
    }
    rafRef.current = requestAnimationFrame(step)
  }, [kind])

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    []
  )

  const copyTokens = () => {
    const text = motionTokensSnippet(getMotionTokens())
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1200)
      })
      .catch(() => {})
  }

  const resetKind = () => {
    resetMotionKind(kind)
    replay()
  }

  const onHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button, input')) return
    const panel = panelRef.current
    if (!panel) return
    const rect = panel.getBoundingClientRect()
    dragRef.current = { dx: event.clientX - rect.left, dy: event.clientY - rect.top }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const width = panelRef.current?.offsetWidth ?? 392
    const left = Math.max(4, Math.min(window.innerWidth - width - 4, event.clientX - drag.dx))
    const top = Math.max(4, Math.min(window.innerHeight - 48, event.clientY - drag.dy))
    setPos({ left, top })
  }
  const onHeaderPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
  }

  return (
    <div
      ref={panelRef}
      data-test="motion-tuner"
      style={{
        ...PANEL_STYLE,
        ...(pos ? { left: pos.left, top: pos.top } : { right: 12, bottom: 12 }),
      }}
    >
      <style>{RANGE_CSS}</style>
      <div
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={onHeaderPointerUp}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 8,
          cursor: 'grab',
          touchAction: 'none',
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600 }}>Motion tuner</span>
        <div style={{ display: 'flex', gap: 6 }}>
          {modified ? (
            <button type="button" style={SMALL_BUTTON} onClick={resetKind}>
              Reset
            </button>
          ) : null}
          <button type="button" style={SMALL_BUTTON} onClick={copyTokens}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Tabs value={kind} onValueChange={(value) => setKind(value as MotionKind)} variant="segment">
            <TabsList aria-label="Motion kinds">
              {MOTION_KINDS.map((item) => (
                <TabsTrigger key={item} value={item} className="h-6 px-2 py-0 text-[11px]">
                  {KIND_LABELS[item]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
        <Tabs value={String(tokens.rate)} onValueChange={(value) => setMotionRate(Number(value))} variant="segment">
          <TabsList aria-label="Preview speed">
            <TabsTrigger value="1" className="h-6 px-2 py-0 text-[11px]">
              1x
            </TabsTrigger>
            <TabsTrigger value="0.25" className="h-6 px-2 py-0 text-[11px]">
              0.25x
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <button type="button" style={SMALL_BUTTON} onClick={replay}>
          Replay
        </button>
      </div>

      <Specimen kind={kind} tick={tick} tokens={tokens} />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 7, marginBottom: 10 }}>
        {rows.map((row) => (
          <SliderRow
            key={row.field}
            row={row}
            value={values[row.field]}
            onChange={(value) => updateMotionKind(kind, { [row.field]: value } as Partial<MotionTokens[MotionKind]>)}
            onRelease={replay}
          />
        ))}
      </div>

      <CurveGraph data={curve} playhead={playhead} />
    </div>
  )
}

export function mountMotionTuner(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector('[data-test="motion-tuner"]')) return
  const host = document.createElement('div')
  host.id = 'motion-tuner-root'
  document.body.appendChild(host)
  createRoot(host).render(<MotionTuner />)
}
