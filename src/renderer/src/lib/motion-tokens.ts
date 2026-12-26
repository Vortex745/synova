import { useEffect, useRef, useSyncExternalStore } from 'react'
import { EASE_ENTER_CSS, EASE_EXIT_CSS, EASE_RECEDE_CSS } from './ease'

// Entrance tokens: single source for every appearing, opening or changing surface.
// Defaults match the measured presets; the dev tuner edits the same object and
// writes the derived CSS variables, so components read live values.

export type MotionKind =
  | 'menu'
  | 'submenu'
  | 'panel'
  | 'preview'
  | 'toolbar'
  | 'tooltip'
  | 'accordion'
  | 'list'
  | 'toast'
  | 'page'

export interface MotionTokens {
  /** Preview playback rate written by the tuner switch: 1 or 0.25. */
  rate: number
  menu: { squash: number; offset: number; bounceY1: number; duration: number; speed: number }
  submenu: { squash: number; offset: number; bounceY1: number; duration: number; speed: number }
  panel: { scale: number; damping: number; duration: number; speed: number }
  preview: { scale: number; damping: number; duration: number; speed: number }
  toolbar: { lag: number; slide: number; duration: number; speed: number }
  tooltip: { duration: number; offset: number; speed: number }
  accordion: { duration: number; offset: number; stagger: number; speed: number }
  list: { duration: number; offset: number; stagger: number; speed: number }
  toast: { duration: number; offset: number; stagger: number; speed: number }
  page: { duration: number; offset: number; stagger: number; speed: number }
}

export const DEFAULT_MOTION_TOKENS: MotionTokens = {
  rate: 1,
  menu: { squash: 0.86, offset: 6, bounceY1: 1.45, duration: 360, speed: 1 },
  submenu: { squash: 0.88, offset: 8, bounceY1: 1.45, duration: 360, speed: 1 },
  panel: { scale: 0.94, damping: 0.68, duration: 180, speed: 1 },
  preview: { scale: 0.78, damping: 26, duration: 540, speed: 1 },
  toolbar: { lag: 30, slide: 10, duration: 280, speed: 1 },
  tooltip: { duration: 140, offset: 4, speed: 1 },
  accordion: { duration: 280, offset: 6, stagger: 40, speed: 1 },
  list: { duration: 240, offset: 8, stagger: 30, speed: 1 },
  toast: { duration: 360, offset: 12, stagger: 24, speed: 1 },
  page: { duration: 240, offset: 8, stagger: 24, speed: 1 },
}

export const MOTION_KINDS: MotionKind[] = [
  'menu',
  'submenu',
  'panel',
  'preview',
  'toolbar',
  'tooltip',
  'accordion',
  'list',
  'toast',
  'page',
]

/** Fixed spring constants from the presets. */
export const PREVIEW_STIFFNESS = 600
export const TOAST_STIFFNESS = 600
export const TOAST_DAMPING = 30

let current: MotionTokens = DEFAULT_MOTION_TOKENS
const listeners = new Set<() => void>()
const replayListeners = new Map<MotionKind, Set<() => void>>()

export function getMotionTokens(): MotionTokens {
  return current
}

export function subscribeMotionTokens(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setMotionTokens(next: MotionTokens): void {
  current = next
  applyMotionCssVars(next)
  for (const listener of listeners) listener()
}

export function updateMotionKind<K extends MotionKind>(kind: K, patch: Partial<MotionTokens[K]>): void {
  setMotionTokens({ ...current, [kind]: { ...current[kind], ...patch } })
}

export function resetMotionKind(kind: MotionKind): void {
  setMotionTokens({ ...current, [kind]: DEFAULT_MOTION_TOKENS[kind] })
}

export function setMotionRate(rate: number): void {
  if (current.rate === rate) return
  setMotionTokens({ ...current, rate })
}

export function useMotionTokens(): MotionTokens {
  return useSyncExternalStore(subscribeMotionTokens, getMotionTokens, getMotionTokens)
}

/** Time in ms after the kind's speed factor and the tuner's playback rate. */
export function effectiveMs(kind: MotionKind, base: number, tokens: MotionTokens = current): number {
  const speed = (tokens[kind] as { speed: number }).speed
  return (base * speed) / tokens.rate
}

/** Delay for the nth item in a staggered list: 20-40ms apart, capped, the rest together. */
export function staggerDelayMs(index: number, stagger: number, cap = 8): number {
  return Math.min(index, cap) * stagger
}

// ---- replay bus: the tuner asks mounted elements of a kind to play again ----

export function replayMotion(kind: MotionKind): void {
  const set = replayListeners.get(kind)
  if (!set) return
  for (const listener of [...set]) listener()
}

export function useMotionReplay(kind: MotionKind, handler: () => void): void {
  const ref = useRef(handler)
  useEffect(() => {
    ref.current = handler
  })
  useEffect(() => {
    let set = replayListeners.get(kind)
    if (!set) {
      set = new Set()
      replayListeners.set(kind, set)
    }
    const listener = () => ref.current()
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }, [kind])
}

// ---- curves ----

function cubicBezierAt(x1: number, y1: number, x2: number, y2: number, t: number): { x: number; y: number } {
  const mt = 1 - t
  return {
    x: 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t,
    y: 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t,
  }
}

/** CSS cubic-bezier easing as a function of progress 0..1. */
export function cubicBezierEase(x1: number, y1: number, x2: number, y2: number): (progress: number) => number {
  return (progress: number) => {
    if (progress <= 0) return 0
    if (progress >= 1) return 1
    let lo = 0
    let hi = 1
    for (let i = 0; i < 28; i++) {
      const mid = (lo + hi) / 2
      if (cubicBezierAt(x1, y1, x2, y2, mid).x < progress) lo = mid
      else hi = mid
    }
    return cubicBezierAt(x1, y1, x2, y2, (lo + hi) / 2).y
  }
}

export interface CurvePoint {
  x: number
  y: number
}

export function cubicBezierPoints(x1: number, y1: number, x2: number, y2: number, samples = 48): CurvePoint[] {
  const ease = cubicBezierEase(x1, y1, x2, y2)
  const points: CurvePoint[] = []
  for (let i = 0; i <= samples; i++) {
    const x = i / samples
    points.push({ x, y: ease(x) })
  }
  return points
}

/** Peak overshoot of a bounce curve, as a fraction above 1 and the x where it happens. */
export function bezierPeak(x1: number, y1: number, x2: number, y2: number): CurvePoint {
  let peak = { x: 0, y: 0 }
  for (let i = 0; i <= 1000; i++) {
    const t = i / 1000
    const point = cubicBezierAt(x1, y1, x2, y2, t)
    if (point.y > peak.y) peak = point
  }
  return peak
}

export interface SpringSpec {
  stiffness: number
  damping: number
  mass?: number
  durationMs: number
}

/** Damped harmonic response at progress 0..1 of the settle duration. */
export function springValueAt(spec: SpringSpec, progress: number): number {
  if (progress <= 0) return 0
  if (progress >= 1) return 1
  const mass = spec.mass ?? 1
  const wn = Math.sqrt(spec.stiffness / mass)
  const zeta = spec.damping / (2 * Math.sqrt(spec.stiffness * mass))
  const t = (progress * spec.durationMs) / 1000
  if (Math.abs(zeta - 1) < 1e-4) {
    return 1 - Math.exp(-wn * t) * (1 + wn * t)
  }
  if (zeta < 1) {
    const root = Math.sqrt(1 - zeta * zeta)
    const wd = wn * root
    return 1 - Math.exp(-zeta * wn * t) * (Math.cos(wd * t) + (zeta / root) * Math.sin(wd * t))
  }
  const root = Math.sqrt(zeta * zeta - 1)
  const r1 = -wn * (zeta - root)
  const r2 = -wn * (zeta + root)
  return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1)
}

export function springEase(spec: SpringSpec): (progress: number) => number {
  return (progress: number) => springValueAt(spec, progress)
}

export function springPoints(spec: SpringSpec, samples = 48): CurvePoint[] {
  const points: CurvePoint[] = []
  for (let i = 0; i <= samples; i++) {
    const x = i / samples
    points.push({ x, y: i === samples ? 1 : springValueAt(spec, x) })
  }
  return points
}

/** Peak overshoot of a sampled spring curve. */
export function curvePeak(points: CurvePoint[]): CurvePoint {
  let peak = { x: 0, y: 1 }
  for (const point of points) {
    if (point.y > peak.y) peak = point
  }
  return peak
}

/** CSS linear() sampled spring so it runs on the compositor. */
export function springLinear(spec: SpringSpec, samples = 20): string {
  const stops: string[] = []
  for (let i = 0; i <= samples; i++) {
    const value = i === samples ? 1 : springValueAt(spec, i / samples)
    stops.push(String(Number(value.toFixed(4))))
  }
  return `linear(${stops.join(', ')})`
}

/** Panel spring: landing in `durationMs`, damping ratio from the tuner. */
export function panelSpringSpec(dampingRatio: number, durationMs: number): SpringSpec {
  const duration = Math.max(0.05, durationMs / 1000)
  if (dampingRatio >= 0.99) {
    const wn = 6.6 / duration
    return { stiffness: wn * wn, damping: 2 * wn, mass: 1, durationMs }
  }
  const wn = 5.3 / (dampingRatio * duration)
  return { stiffness: wn * wn, damping: 2 * dampingRatio * wn, mass: 1, durationMs }
}

export function toastSpringSpec(tokens: MotionTokens = current): SpringSpec {
  return {
    stiffness: TOAST_STIFFNESS,
    damping: TOAST_DAMPING,
    mass: 1,
    durationMs: effectiveMs('toast', tokens.toast.duration, tokens),
  }
}

export function previewSpringSpec(tokens: MotionTokens = current): SpringSpec {
  return {
    stiffness: PREVIEW_STIFFNESS,
    damping: tokens.preview.damping,
    mass: 1,
    durationMs: effectiveMs('preview', tokens.preview.duration, tokens),
  }
}

export function menuEase(kind: 'menu' | 'submenu', tokens: MotionTokens = current): (progress: number) => number {
  return cubicBezierEase(0.2, tokens[kind].bounceY1, 0.35, 1)
}

export function menuEaseCss(kind: 'menu' | 'submenu', tokens: MotionTokens = current): string {
  return `cubic-bezier(0.2, ${tokens[kind].bounceY1}, 0.35, 1)`
}

export const ENTER_EASE = cubicBezierEase(0.22, 1, 0.36, 1)

// ---- CSS variables ----

export function applyMotionCssVars(tokens: MotionTokens = current): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement.style
  root.setProperty('--motion-rate', String(tokens.rate))
  root.setProperty('--motion-enter-ease', EASE_ENTER_CSS)
  root.setProperty('--motion-exit-ease', EASE_EXIT_CSS)
  root.setProperty('--motion-recede-ease', EASE_RECEDE_CSS)
  root.setProperty('--motion-bounce-ease', menuEaseCss('menu', tokens))
  root.setProperty('--motion-submenu-bounce-ease', menuEaseCss('submenu', tokens))

  const panelDuration = effectiveMs('panel', tokens.panel.duration, tokens)
  root.setProperty('--motion-panel-duration', `${panelDuration}ms`)
  root.setProperty('--motion-panel-linear', springLinear(panelSpringSpec(tokens.panel.damping, panelDuration)))

  const previewSpec = previewSpringSpec(tokens)
  root.setProperty('--motion-preview-duration', `${previewSpec.durationMs}ms`)
  root.setProperty('--motion-preview-linear', springLinear(previewSpec))

  const toastSpec = toastSpringSpec(tokens)
  root.setProperty('--motion-toast-duration', `${toastSpec.durationMs}ms`)
  root.setProperty('--motion-toast-linear', springLinear(toastSpec))

  const pageDuration = effectiveMs('page', tokens.page.duration, tokens)
  root.setProperty('--motion-page-duration', `${pageDuration}ms`)
  root.setProperty('--motion-page-exit', `${effectiveMs('page', 120, tokens)}ms`)
  root.setProperty('--motion-page-opacity', `${effectiveMs('page', 160, tokens)}ms`)
  root.setProperty('--motion-shell-duration', `${pageDuration}ms`)
  root.setProperty('--motion-shell-exit', `${effectiveMs('page', 150, tokens)}ms`)
  root.setProperty('--motion-recede-duration', `${effectiveMs('panel', 360, tokens)}ms`)

  root.setProperty('--motion-list-duration', `${effectiveMs('list', tokens.list.duration, tokens)}ms`)
  root.setProperty('--motion-list-exit', `${effectiveMs('list', 160, tokens)}ms`)
  root.setProperty('--motion-list-stagger', `${effectiveMs('list', tokens.list.stagger, tokens)}ms`)
  root.setProperty('--motion-accordion-duration', `${effectiveMs('accordion', tokens.accordion.duration, tokens)}ms`)
  root.setProperty('--motion-accordion-collapse', `${effectiveMs('accordion', 200, tokens)}ms`)
  root.setProperty('--motion-accordion-stagger', `${effectiveMs('accordion', tokens.accordion.stagger, tokens)}ms`)
  root.setProperty('--motion-tooltip-duration', `${effectiveMs('tooltip', tokens.tooltip.duration, tokens)}ms`)
  root.setProperty('--motion-tooltip-opacity', `${effectiveMs('tooltip', 100, tokens)}ms`)
  root.setProperty('--motion-tooltip-exit', `${effectiveMs('tooltip', 120, tokens)}ms`)
  root.setProperty('--motion-toolbar-lag', `${effectiveMs('toolbar', tokens.toolbar.lag, tokens)}ms`)
  root.setProperty('--motion-toolbar-duration', `${effectiveMs('toolbar', tokens.toolbar.duration, tokens)}ms`)
}

/** Token snippet copied from the tuner in the project's lib/ease.ts style. */
export function motionTokensSnippet(tokens: MotionTokens): string {
  const lines: string[] = ['export const MOTION_TOKENS = {', `  rate: ${tokens.rate},`]
  for (const kind of MOTION_KINDS) {
    const entries = Object.entries(tokens[kind] as Record<string, number>).map(([key, value]) => `${key}: ${value}`)
    lines.push(`  ${kind}: { ${entries.join(', ')} },`)
  }
  lines.push('} as const')
  return lines.join('\n')
}

if (typeof document !== 'undefined') applyMotionCssVars()
