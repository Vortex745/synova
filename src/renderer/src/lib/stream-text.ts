// 流式文本引擎：缓冲节拍、整单位揭示、五种单位效果与开发期调参。全页共用一条 rAF。
import { addFrameTask } from './frame-loop'

export type StreamEffect = 'soft-edge' | 'decode' | 'pixel-trail' | 'blur-in' | 'rise'
export type StreamUnit = 'letter' | 'word' | 'phrase'

export interface StreamValues {
  speed: number
  edge: number
  tint: number
  colours: number
  tail: number
  flicker: number
  strength: number
  width: number
  pixel: number
  tone: number
  particles: number
  duration: number
  blur: number
  distance: number
}

export interface StreamConfig {
  effect: StreamEffect
  unit: StreamUnit
  values: StreamValues
}

export const STREAM_EFFECTS: StreamEffect[] = ['soft-edge', 'decode', 'pixel-trail', 'blur-in', 'rise']

const BASE_VALUES: StreamValues = {
  speed: 110,
  edge: 18,
  tint: 85,
  colours: 140,
  tail: 7,
  flicker: 55,
  strength: 55,
  width: 8,
  pixel: 3,
  tone: 45,
  particles: 2,
  duration: 400,
  blur: 1.5,
  distance: 2,
}

function defaultsFor(effect: StreamEffect): StreamConfig {
  if (effect === 'rise') {
    return { effect, unit: 'phrase', values: { ...BASE_VALUES, duration: 500 } }
  }
  return { effect, unit: 'letter', values: { ...BASE_VALUES } }
}

export const DEFAULT_STREAM_EFFECTS: Record<StreamEffect, StreamConfig> = {
  'soft-edge': defaultsFor('soft-edge'),
  decode: defaultsFor('decode'),
  'pixel-trail': defaultsFor('pixel-trail'),
  'blur-in': defaultsFor('blur-in'),
  rise: defaultsFor('rise'),
}

export type StreamSurface = 'answer' | 'code' | 'thinking'

export const SURFACE_EFFECT: Record<StreamSurface, StreamEffect> = {
  answer: 'blur-in',
  code: 'decode',
  thinking: 'decode',
}

export interface StreamTuning {
  selected: StreamEffect
  effects: Record<StreamEffect, StreamConfig>
}

function cloneEffects(source: Record<StreamEffect, StreamConfig>): Record<StreamEffect, StreamConfig> {
  const out = {} as Record<StreamEffect, StreamConfig>
  for (const effect of STREAM_EFFECTS) {
    const config = source[effect]
    out[effect] = { effect: config.effect, unit: config.unit, values: { ...config.values } }
  }
  return out
}

let tuning: StreamTuning = {
  selected: 'blur-in',
  effects: cloneEffects(DEFAULT_STREAM_EFFECTS),
}
const tuningListeners = new Set<() => void>()

export function getStreamTuning(): StreamTuning {
  return tuning
}

export function subscribeStreamTuning(listener: () => void): () => void {
  tuningListeners.add(listener)
  return () => {
    tuningListeners.delete(listener)
  }
}

function emitTuning(next: StreamTuning): void {
  tuning = next
  for (const listener of [...tuningListeners]) listener()
}

export function surfaceConfig(surface: StreamSurface, state: StreamTuning = tuning): StreamConfig {
  if (surface === 'answer') return state.effects[state.selected]
  return state.effects[SURFACE_EFFECT[surface]]
}

export function selectStreamEffect(effect: StreamEffect): void {
  emitTuning({ ...tuning, selected: effect })
}

export function updateStreamValue(effect: StreamEffect, key: keyof StreamValues, value: number): void {
  const config = tuning.effects[effect]
  const effects = cloneEffects(tuning.effects)
  effects[effect] = { ...config, values: { ...config.values, [key]: value } }
  emitTuning({ ...tuning, effects })
}

export function setStreamUnit(effect: StreamEffect, unit: StreamUnit): void {
  const config = tuning.effects[effect]
  const effects = cloneEffects(tuning.effects)
  effects[effect] = { ...config, unit }
  emitTuning({ ...tuning, effects })
}

export function resetStreamEffect(effect: StreamEffect): void {
  const effects = cloneEffects(tuning.effects)
  effects[effect] = defaultsFor(effect)
  emitTuning({ ...tuning, effects })
}

let replayVersion = 0
const replayListeners = new Set<() => void>()

export function getStreamReplayVersion(): number {
  return replayVersion
}

export function subscribeStreamReplay(listener: () => void): () => void {
  replayListeners.add(listener)
  return () => {
    replayListeners.delete(listener)
  }
}

export function requestStreamReplay(): void {
  replayVersion += 1
  for (const listener of [...replayListeners]) listener()
}

// ---- 文本分段：字素、词、短语（CJK 按字，收尾标点跟随前一个字） ----

export interface StreamChar {
  value: string
  off: number
}

export interface StreamUnitRange {
  start: number
  end: number
}

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/
const CLOSING = new Set('，。、；：！？）》】」』”’…—,.;:!?)]}%')
const PHRASE_END = new Set(',.;:!?，。；：！？、')
const WHITESPACE = /^\s+$/u

export function isCjk(value: string): boolean {
  return CJK.test(value)
}

export function isWhitespace(value: string): boolean {
  return WHITESPACE.test(value)
}

export function splitGraphemes(text: string): { value: string; index: number }[] {
  const out: { value: string; index: number }[] = []
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    for (const part of segmenter.segment(text)) out.push({ value: part.segment, index: part.index })
    return out
  }
  let index = 0
  for (const value of Array.from(text)) {
    out.push({ value, index })
    index += value.length
  }
  return out
}

export function segmentStreamUnits(chars: StreamChar[], unit: StreamUnit): StreamUnitRange[] {
  const ranges: StreamUnitRange[] = []
  if (chars.length === 0) return ranges
  if (unit === 'letter') {
    for (let i = 0; i < chars.length; i++) ranges.push({ start: i, end: i + 1 })
    return ranges
  }
  if (unit === 'phrase') {
    let start = 0
    for (let i = 0; i < chars.length; i++) {
      const value = chars[i]!.value
      if (PHRASE_END.has(value)) {
        let end = i + 1
        while (end < chars.length && isWhitespace(chars[end]!.value)) end++
        ranges.push({ start, end })
        start = end
        i = end - 1
      }
    }
    if (start < chars.length) ranges.push({ start, end: chars.length })
    return ranges
  }
  // word
  let start = 0
  let i = 0
  while (i < chars.length) {
    const value = chars[i]!.value
    if (isWhitespace(value)) {
      let end = i + 1
      while (end < chars.length && isWhitespace(chars[end]!.value)) end++
      ranges.push({ start, end })
      start = end
      i = end
      continue
    }
    if (isCjk(value)) {
      let end = i + 1
      while (end < chars.length && CLOSING.has(chars[end]!.value)) end++
      ranges.push({ start, end })
      start = end
      i = end
      continue
    }
    let end = i + 1
    while (end < chars.length) {
      const next = chars[end]!.value
      if (isWhitespace(next) || isCjk(next)) break
      end++
    }
    while (end < chars.length && isWhitespace(chars[end]!.value)) end++
    ranges.push({ start, end })
    start = end
    i = end
  }
  return ranges
}

// 拉丁单词连续段：只给这些字加 nowrap，避免中文整段禁止换行。
export function wordGroupRanges(chars: StreamChar[]): StreamUnitRange[] {
  const ranges: StreamUnitRange[] = []
  let start = -1
  for (let i = 0; i < chars.length; i++) {
    const value = chars[i]!.value
    const word = !isWhitespace(value) && !isCjk(value)
    if (word) {
      if (start < 0) start = i
    } else if (start >= 0) {
      ranges.push({ start, end: i })
      start = -1
    }
  }
  if (start >= 0) ranges.push({ start, end: chars.length })
  return ranges
}

// ---- 颜色：sRGB 解析、OKLab 混合与 ease-out ----

function cubicBezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  const sample = (a: number, b: number, t: number) =>
    3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t
  return (x: number) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    let lo = 0
    let hi = 1
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2
      if (sample(x1, x2, mid) < x) lo = mid
      else hi = mid
    }
    return sample(y1, y2, (lo + hi) / 2)
  }
}

const easeOut = cubicBezier(0, 0, 0.2, 1)

type Rgb = [number, number, number]
const colorCache = new Map<string, Rgb>()
let probeCanvas: HTMLCanvasElement | null = null

function resolveRgb(color: string): Rgb {
  const cached = colorCache.get(color)
  if (cached) return cached
  if (!probeCanvas) probeCanvas = document.createElement('canvas')
  probeCanvas.width = 1
  probeCanvas.height = 1
  const ctx = probeCanvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return [20, 20, 20]
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 1, 1)
  const data = ctx.getImageData(0, 0, 1, 1).data
  const rgb: Rgb = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0]
  colorCache.set(color, rgb)
  return rgb
}

function srgbToLinear(value: number): number {
  const c = value / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(value: number): number {
  const c = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, Math.round(c * 255)))
}

function rgbToOklab(rgb: Rgb): [number, number, number] {
  const r = srgbToLinear(rgb[0])
  const g = srgbToLinear(rgb[1])
  const b = srgbToLinear(rgb[2])
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function oklabToRgb(lab: [number, number, number]): Rgb {
  const lp = lab[0] + 0.3963377774 * lab[1] + 0.2158037573 * lab[2]
  const mp = lab[0] - 0.1055613458 * lab[1] - 0.0638541728 * lab[2]
  const sp = lab[0] - 0.0894841775 * lab[1] - 1.291485548 * lab[2]
  const l = lp * lp * lp
  const m = mp * mp * mp
  const s = sp * sp * sp
  return [
    linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ]
}

function oklchToLab(l: number, c: number, h: number): [number, number, number] {
  const rad = (h * Math.PI) / 180
  return [l, c * Math.cos(rad), c * Math.sin(rad)]
}

function mixOklab(from: Rgb, l: number, c: number, h: number, amount: number): string {
  if (amount <= 0.001) return `rgb(${from[0]} ${from[1]} ${from[2]})`
  const a = rgbToOklab(from)
  const b = oklchToLab(l, c, h)
  const mixed: [number, number, number] = [
    a[0] + (b[0] - a[0]) * amount,
    a[1] + (b[1] - a[1]) * amount,
    a[2] + (b[2] - a[2]) * amount,
  ]
  const rgb = oklabToRgb(mixed)
  return `rgb(${rgb[0]} ${rgb[1]} ${rgb[2]})`
}

// ---- Decode 替身 ----

const DECODE_NORMAL = 'acenorsuvxz0235689=+*'
const DECODE_NARROW = 'il1!:;|.'
const DECODE_CJK = '的一是不了人我在有他这为之大来以个中上们'
const DECODE_NARROW_CHARS = new Set('ijlfrtI1!.,;:\'"|()[]-')

function hash32(a: number, b: number): number {
  let h = Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b)
  h ^= h >>> 16
  h = Math.imul(h, 0x7feb352d)
  h ^= h >>> 15
  h = Math.imul(h, 0x846ca68b)
  h ^= h >>> 16
  return h >>> 0
}

function decodeGlyph(char: string, position: number, tick: number): string {
  let set = DECODE_NORMAL
  if (isCjk(char)) set = DECODE_CJK
  else if (DECODE_NARROW_CHARS.has(char)) set = DECODE_NARROW
  return set[hash32(position, tick) % set.length] ?? set[0]!
}

// ---- 节拍器与单位状态 ----

interface UnitState {
  key: string
  end: number
  spans: Set<SpanRecord>
}

interface SpanRecord {
  el: HTMLElement
  stream: StreamState
  key: string
  off: number
  end: number
  config: StreamConfig
  unit: UnitState
  state: 'hidden' | 'active' | 'settled'
  tick: number
  glyph: string
  pixelMetrics?: { font: string; ascent: number; descent: number; lineHeight: number; char: string }
}

interface PixelLayer {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  previousPosition: string
}

interface StreamState {
  id: string
  arrived: number
  done: boolean
  replay: boolean
  replayStartedAt: number
  revealed: number
  rate: number
  speed: number
  lastTime: number
  idle: boolean
  units: Map<string, UnitState>
  pending: Set<string>
  active: Set<SpanRecord>
  births: Map<string, number>
  settled: Set<string>
  spansByEl: Map<HTMLElement, SpanRecord>
  host: HTMLElement | null
  pixel: PixelLayer | null
  ink: string
  inkRgb: Rgb
  dark: boolean
  reduced: boolean
}

const streams = new Map<string, StreamState>()
const streamListeners = new Map<string, Set<() => void>>()
const activityListeners = new Set<() => void>()

function notifyStream(stream: StreamState): void {
  const listeners = streamListeners.get(stream.id)
  if (!listeners) return
  for (const listener of [...listeners]) listener()
}

function notifyActivity(): void {
  for (const listener of [...activityListeners]) listener()
}

export function subscribeStream(streamId: string, listener: () => void): () => void {
  let listeners = streamListeners.get(streamId)
  if (!listeners) {
    listeners = new Set()
    streamListeners.set(streamId, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) streamListeners.delete(streamId)
  }
}

export function subscribeStreamActivity(listener: () => void): () => void {
  activityListeners.add(listener)
  return () => {
    activityListeners.delete(listener)
  }
}

export function hasActiveStreams(): boolean {
  for (const stream of streams.values()) if (!stream.idle) return true
  return false
}

export function isStreamIdle(streamId: string): boolean {
  const stream = streams.get(streamId)
  return stream ? stream.idle : true
}

export function hasStream(streamId: string): boolean {
  return streams.has(streamId)
}

function prefersReduced(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function createStream(id: string): StreamState {
  const stream: StreamState = {
    id,
    arrived: 0,
    done: false,
    replay: false,
    replayStartedAt: 0,
    revealed: 0,
    rate: 110,
    speed: 110,
    lastTime: 0,
    idle: false,
    units: new Map(),
    pending: new Set(),
    active: new Set(),
    births: new Map(),
    settled: new Set(),
    spansByEl: new Map(),
    host: null,
    pixel: null,
    ink: '',
    inkRgb: [20, 20, 20],
    dark: false,
    reduced: false,
  }
  streams.set(id, stream)
  notifyStream(stream)
  notifyActivity()
  ensureLoop()
  return stream
}

function ensureLoop(): void {
  // addFrameTask 幂等：同一条 frameAll 不会重复排队，任务自然停下后再次激活可重新拉起。
  addFrameTask(frameAll)
}

function markActive(stream: StreamState): void {
  if (!stream.idle) {
    ensureLoop()
    return
  }
  stream.idle = false
  notifyStream(stream)
  notifyActivity()
  ensureLoop()
}

function markIdle(stream: StreamState): void {
  if (stream.idle) return
  stream.idle = true
  cleanupPixel(stream)
  notifyStream(stream)
  notifyActivity()
}

function frameAll(now: number): boolean {
  let any = false
  for (const stream of [...streams.values()]) {
    if (stream.idle) continue
    stepStream(stream, now)
    if (!stream.idle) any = true
  }
  return any
}

export function setStreamArrived(streamId: string, arrived: number, done: boolean, primary: StreamConfig): void {
  let stream = streams.get(streamId)
  if (!stream) stream = createStream(streamId)
  stream.speed = primary.values.speed
  stream.arrived = arrived
  if (done && !stream.done) stream.done = true
  const hasWork = stream.pending.size > 0 || stream.active.size > 0 || stream.revealed < arrived || stream.replay
  if (stream.idle && !hasWork) return
  markActive(stream)
}

export function setStreamHost(streamId: string, host: HTMLElement | null): void {
  const stream = streams.get(streamId)
  if (stream) stream.host = host
}

export interface StreamSpanInfo {
  key: string
  off: number
  end: number
  config: StreamConfig
  host?: HTMLElement | null
}

function setPlain(rec: SpanRecord): void {
  const el = rec.el
  el.style.display = ''
  el.style.opacity = ''
  el.style.filter = ''
  el.style.transform = ''
  el.style.color = ''
  el.style.removeProperty('--stream-decode-color')
  el.style.removeProperty('--stream-decode-opacity')
  delete el.dataset.streamState
  delete el.dataset.glyph
  el.removeAttribute('aria-hidden')
}

function setHidden(rec: SpanRecord): void {
  setPlain(rec)
  rec.el.style.display = 'none'
  rec.el.dataset.streamState = 'hidden'
}

function settleSpan(rec: SpanRecord): void {
  if (rec.state === 'settled') return
  setPlain(rec)
  rec.state = 'settled'
  const stream = rec.stream
  stream.active.delete(rec)
  const unit = rec.unit
  let allSettled = true
  for (const span of unit.spans) {
    if (span.state !== 'settled') {
      allSettled = false
      break
    }
  }
  if (allSettled) {
    stream.settled.add(rec.key)
    stream.births.delete(rec.key)
  }
}

function getInk(stream: StreamState): { css: string; rgb: Rgb } {
  const host = stream.host
  const css = host ? getComputedStyle(host).color : getComputedStyle(document.body).color
  if (css !== stream.ink) {
    stream.ink = css
    stream.inkRgb = resolveRgb(css)
  }
  return { css: stream.ink, rgb: stream.inkRgb }
}

function applySpan(rec: SpanRecord, now: number, front: number): void {
  const stream = rec.stream
  const el = rec.el
  const birth = stream.births.get(rec.key)
  if (birth === undefined) return
  const age = Math.max(0, now - birth)
  if (stream.reduced) {
    const t = Math.min(1, age / 150)
    el.style.opacity = String(easeOut(t))
    if (t >= 1) settleSpan(rec)
    return
  }
  const { effect, values } = rec.config
  const text = el.textContent ?? ''
  const blank = text.trim() === ''
  if (effect === 'blur-in') {
    const t = Math.min(1, age / values.duration)
    el.style.opacity = String(easeOut(t))
    const blurT = Math.min(1, age / (values.duration * 0.6))
    if (blurT >= 1) {
      if (el.style.filter) el.style.filter = ''
    } else {
      const blur = values.blur * (1 - easeOut(blurT))
      el.style.filter = blur > 0.01 ? `blur(${blur.toFixed(3)}px)` : ''
    }
    if (t >= 1) settleSpan(rec)
    return
  }
  if (effect === 'rise') {
    const t = Math.min(1, age / values.duration)
    const eased = easeOut(t)
    el.style.display = 'inline-block'
    el.style.opacity = String(eased)
    const blur = 1 - eased
    el.style.filter = blur > 0.01 ? `blur(${blur.toFixed(3)}px)` : ''
    el.style.transform = t >= 1 ? '' : `translateY(${(values.distance * (1 - eased)).toFixed(2)}px)`
    if (t >= 1) settleSpan(rec)
    return
  }
  if (effect === 'soft-edge') {
    const distance = front - rec.off
    if (distance >= values.edge) {
      settleSpan(rec)
      return
    }
    const opacity = Math.max(0, Math.min(1, distance / values.edge))
    const u = Math.min(1, Math.max(0, distance) / (2.4 * values.edge))
    const amount = (values.tint / 100) * (1 - u * u)
    const h = 300 + values.colours * (0.5 - u)
    const ink = getInk(stream)
    const l = stream.dark ? 0.8 : 0.62
    const c = stream.dark ? 0.15 : 0.21
    el.style.color = mixOklab(ink.rgb, l, c, h, amount)
    el.style.opacity = String(opacity)
    return
  }
  if (effect === 'decode') {
    if (blank) {
      settleSpan(rec)
      return
    }
    const distance = front - rec.off
    if (distance >= values.tail) {
      settleSpan(rec)
      return
    }
    const t = Math.max(0, Math.min(1, distance / values.tail))
    const h = 300 + 120 * (0.5 - t)
    const l = stream.dark ? 0.8 : 0.62
    const c = stream.dark ? 0.15 : 0.21
    el.style.color = 'transparent'
    el.style.setProperty('--stream-decode-color', `oklch(${l} ${c} ${h})`)
    el.style.setProperty('--stream-decode-opacity', String((values.strength / 100) * (0.55 + 0.45 * t)))
    el.dataset.streamState = 'decode'
    el.setAttribute('aria-hidden', 'true')
    const tick = Math.floor(now / Math.max(1, values.flicker))
    if (tick !== rec.tick) {
      rec.tick = tick
      rec.glyph = decodeGlyph(text, rec.off, tick)
      el.dataset.glyph = rec.glyph
    }
    return
  }
  // pixel-trail
  if (blank) {
    settleSpan(rec)
    return
  }
  const width = values.width
  const fine = Math.ceil(width / 2)
  const distance = front - rec.off
  if (distance >= width + fine) {
    settleSpan(rec)
    return
  }
  el.style.color = 'transparent'
  el.dataset.streamState = 'pixel'
  el.setAttribute('aria-hidden', 'true')
}

function revealUnit(stream: StreamState, key: string, now: number): void {
  const unit = stream.units.get(key)
  if (!unit) {
    stream.pending.delete(key)
    return
  }
  stream.births.set(key, now)
  stream.pending.delete(key)
  for (const span of unit.spans) {
    if (span.state !== 'hidden') continue
    span.el.style.display = ''
    delete span.el.dataset.streamState
    span.state = 'active'
    stream.active.add(span)
  }
}

function stepStream(stream: StreamState, now: number): void {
  const dt = stream.lastTime === 0 ? 1 / 60 : Math.min(0.1, Math.max(0, (now - stream.lastTime) / 1000))
  stream.lastTime = now
  stream.reduced = prefersReduced()
  stream.dark = document.documentElement.classList.contains('dark')
  const backlog = Math.max(0, stream.arrived - stream.revealed)

  if (stream.replay) {
    if (stream.units.size === 0 && stream.pending.size === 0) {
      if (now - stream.replayStartedAt > 400) {
        stream.replay = false
        markIdle(stream)
      }
      return
    }
    if (stream.revealed < stream.arrived) {
      stream.rate = stream.speed
      stream.revealed = Math.min(stream.arrived, stream.revealed + stream.rate * dt)
    } else {
      stream.rate += (0.4 * stream.speed - stream.rate) * Math.min(1, dt * 5)
      stream.revealed += stream.rate * dt
    }
  } else if (stream.done) {
    if (backlog > 0) {
      stream.rate = Math.max(stream.rate, backlog / 0.3)
      stream.revealed = Math.min(stream.arrived, stream.revealed + stream.rate * dt)
    } else {
      stream.rate += (0.4 * stream.speed - stream.rate) * Math.min(1, dt * 5)
      stream.revealed += stream.rate * dt
    }
  } else {
    const target = Math.max(0.4 * stream.speed, backlog / 0.4)
    stream.rate += (target - stream.rate) * Math.min(1, dt * 5)
    if (backlog > 0) stream.revealed = Math.min(stream.arrived, stream.revealed + stream.rate * dt)
  }

  if (stream.pending.size > 0) {
    for (const key of [...stream.pending]) {
      const unit = stream.units.get(key)
      if (!unit) {
        stream.pending.delete(key)
        continue
      }
      if (stream.revealed > unit.end) revealUnit(stream, key, now)
    }
  }

  for (const rec of [...stream.active]) {
    if (rec.state !== 'active') continue
    applySpan(rec, now, stream.revealed)
  }

  let hasPixel = false
  if (!stream.reduced) {
    for (const rec of stream.active) {
      if (rec.config.effect === 'pixel-trail') {
        hasPixel = true
        break
      }
    }
  }
  if (hasPixel) drawPixelLayer(stream, now)
  else cleanupPixel(stream)

  if (stream.replay) {
    if (
      stream.units.size > 0 &&
      stream.revealed >= stream.arrived &&
      stream.pending.size === 0 &&
      stream.active.size === 0
    ) {
      stream.replay = false
      markIdle(stream)
    }
    return
  }
  if (stream.pending.size === 0 && stream.active.size === 0 && stream.revealed >= stream.arrived) {
    markIdle(stream)
  }
}

function detachSpan(rec: SpanRecord): void {
  const stream = rec.stream
  const unit = rec.unit
  unit.spans.delete(rec)
  if (unit.spans.size === 0) {
    stream.units.delete(rec.key)
    stream.pending.delete(rec.key)
  }
  stream.active.delete(rec)
  stream.spansByEl.delete(rec.el)
}

export function attachStreamSpan(streamId: string, el: HTMLElement, info: StreamSpanInfo): () => void {
  let stream = streams.get(streamId)
  if (!stream) stream = createStream(streamId)
  if (info.host && !stream.host) stream.host = info.host
  const existing = stream.spansByEl.get(el)
  if (existing) detachSpan(existing)
  let unit = stream.units.get(info.key)
  if (!unit) {
    unit = { key: info.key, end: info.end, spans: new Set() }
    stream.units.set(info.key, unit)
  }
  const rec: SpanRecord = {
    el,
    stream,
    key: info.key,
    off: info.off,
    end: info.end,
    config: info.config,
    unit,
    state: 'hidden',
    tick: -1,
    glyph: '',
  }
  unit.spans.add(rec)
  stream.spansByEl.set(el, rec)

  const birth = stream.births.get(info.key)
  if (stream.settled.has(info.key)) {
    rec.state = 'settled'
    setPlain(rec)
  } else if (birth !== undefined) {
    rec.state = 'active'
    stream.active.add(rec)
    applySpan(rec, performance.now(), stream.revealed)
    markActive(stream)
  } else {
    stream.pending.add(info.key)
    setHidden(rec)
    markActive(stream)
  }
  return () => detachSpan(rec)
}

export function releaseStream(streamId: string): void {
  const stream = streams.get(streamId)
  if (!stream) return
  cleanupPixel(stream)
  streams.delete(streamId)
  stream.units.clear()
  stream.pending.clear()
  stream.active.clear()
  stream.births.clear()
  stream.settled.clear()
  stream.spansByEl.clear()
  // 释放发生在 React 卸载清理里：订阅者正在卸载，不再通知该流；活动状态变化推迟到微任务。
  queueMicrotask(() => notifyActivity())
}

export function startStreamReplay(streamId: string, arrived: number, primary: StreamConfig): void {
  let stream = streams.get(streamId)
  if (!stream) stream = createStream(streamId)
  cleanupPixel(stream)
  stream.speed = primary.values.speed
  stream.arrived = arrived
  stream.done = false
  stream.replay = true
  stream.replayStartedAt = performance.now()
  stream.revealed = 0
  stream.rate = primary.values.speed
  stream.births.clear()
  stream.settled.clear()
  stream.active.clear()
  stream.pending.clear()
  for (const unit of stream.units.values()) {
    for (const span of unit.spans) {
      span.state = 'hidden'
      setHidden(span)
    }
    stream.pending.add(unit.key)
  }
  markActive(stream)
}

// ---- Pixel trail：单 canvas 覆盖层，粗/细像素块与粒子 ----

interface GlyphMask {
  canvas: HTMLCanvasElement
  width: number
  height: number
  blocks: Array<[number, number]>
  ascent: number
  descent: number
}

const glyphMasks = new Map<string, GlyphMask>()
const GLYPH_CACHE_LIMIT = 240

function getFontMetrics(font: string, char: string): { ascent: number; descent: number } {
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const ctx = canvas.getContext('2d')
  if (!ctx) return { ascent: 12, descent: 4 }
  ctx.font = font
  const m = ctx.measureText(char)
  return {
    ascent: m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent ?? 12,
    descent: m.fontBoundingBoxDescent ?? m.actualBoundingBoxDescent ?? 4,
  }
}

function getGlyphMask(char: string, font: string, pixel: number): GlyphMask | null {
  const key = `${font}|${pixel.toFixed(2)}|${char}`
  const cached = glyphMasks.get(key)
  if (cached) return cached
  const sizeMatch = font.match(/(\d+(?:\.\d+)?)px/)
  const size = sizeMatch ? Number(sizeMatch[1]) : 14
  const scaledFont = font.replace(/(\d+(?:\.\d+)?)px/, `${Math.max(1, size / pixel).toFixed(3)}px`)
  const probe = document.createElement('canvas')
  probe.width = 1
  probe.height = 1
  const probeCtx = probe.getContext('2d')
  if (!probeCtx) return null
  probeCtx.font = scaledFont
  const metrics = probeCtx.measureText(char)
  const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent ?? size / pixel
  const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent ?? (size / pixel) * 0.25
  const width = Math.max(1, Math.ceil(metrics.width))
  const height = Math.max(1, Math.ceil(ascent + descent))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.font = scaledFont
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#fff'
  ctx.fillText(char, 0, ascent)
  const image = ctx.getImageData(0, 0, width, height)
  const data = image.data
  const blocks: Array<[number, number]> = []
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if ((data[i + 3] ?? 0) > 105) {
        data[i] = 255
        data[i + 1] = 255
        data[i + 2] = 255
        data[i + 3] = 255
        blocks.push([x, y])
      } else {
        data[i + 3] = 0
      }
    }
  }
  ctx.putImageData(image, 0, 0)
  const mask: GlyphMask = { canvas, width, height, blocks, ascent, descent }
  glyphMasks.set(key, mask)
  while (glyphMasks.size > GLYPH_CACHE_LIMIT) {
    const oldest = glyphMasks.keys().next().value
    if (oldest === undefined) break
    glyphMasks.delete(oldest)
  }
  return mask
}

function ensurePixelLayer(stream: StreamState): PixelLayer | null {
  if (stream.pixel) return stream.pixel
  const host = stream.host
  if (!host) return null
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  canvas.dataset.streamPixel = 'true'
  canvas.style.position = 'absolute'
  canvas.style.left = '0'
  canvas.style.top = '0'
  canvas.style.pointerEvents = 'none'
  canvas.style.zIndex = '2'
  canvas.style.imageRendering = 'pixelated'
  const previousPosition = host.style.position
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative'
  host.appendChild(canvas)
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    canvas.remove()
    host.style.position = previousPosition
    return null
  }
  const layer: PixelLayer = { canvas, ctx, previousPosition }
  stream.pixel = layer
  return layer
}

function cleanupPixel(stream: StreamState): void {
  const layer = stream.pixel
  if (!layer) return
  stream.pixel = null
  const host = layer.canvas.parentElement
  layer.canvas.remove()
  if (host) host.style.position = layer.previousPosition
}

function drawPixelLayer(stream: StreamState, now: number): void {
  const layer = ensurePixelLayer(stream)
  const host = stream.host
  if (!layer || !host) return
  const ctx = layer.ctx
  const canvas = layer.canvas
  const hostRect = host.getBoundingClientRect()
  const width = host.clientWidth
  const height = host.clientHeight
  const scale = host.offsetWidth > 0 ? hostRect.width / host.offsetWidth : 1
  const dpr = Math.max(1, (window.devicePixelRatio || 1) * scale)
  const pixelW = Math.round(width * dpr)
  const pixelH = Math.round(height * dpr)
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW
    canvas.height = pixelH
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.imageSmoothingEnabled = false
  const ink = getInk(stream)
  ctx.fillStyle = ink.css
  const snap = (value: number) => Math.round(value * dpr) / dpr

  for (const rec of stream.active) {
    if (rec.config.effect !== 'pixel-trail' || rec.state !== 'active') continue
    const values = rec.config.values
    const distance = stream.revealed - rec.off
    const coarseWidth = values.width
    const fineWidth = Math.ceil(coarseWidth / 2)
    if (distance >= coarseWidth + fineWidth) continue
    const coarse = distance < coarseWidth
    const requested = coarse ? values.pixel : values.pixel / 2
    const deviceBlocks = Math.max(2, Math.round(requested * dpr))
    const block = deviceBlocks / dpr
    const el = rec.el
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) continue
    const cs = getComputedStyle(el)
    const fontSize = Number.parseFloat(cs.fontSize) || 14
    const lineHeight = Number.parseFloat(cs.lineHeight) || fontSize * 1.5
    const font = `${cs.fontStyle} ${cs.fontWeight} ${fontSize}px ${cs.fontFamily}`
    const char = (el.textContent ?? '').slice(0, 2)
    if (!rec.pixelMetrics) {
      const metrics = getFontMetrics(font, char)
      rec.pixelMetrics = { font, ascent: metrics.ascent, descent: metrics.descent, lineHeight, char }
    }
    const metrics = rec.pixelMetrics
    const mask = getGlyphMask(metrics.char, metrics.font, block)
    if (!mask) continue
    const baseline = rect.top - hostRect.top + (lineHeight - (metrics.ascent + metrics.descent)) / 2 + metrics.ascent
    const glyphX = snap(rect.left - hostRect.left)
    const glyphY = snap(baseline - mask.ascent * block)
    ctx.globalAlpha = values.tone / 100
    ctx.drawImage(mask.canvas, glyphX, glyphY, mask.width * block, mask.height * block)

    const birth = stream.births.get(rec.key)
    const age = birth === undefined ? Infinity : now - birth
    if (values.particles > 0 && age < 240 && mask.blocks.length > 0) {
      const e = easeOut(Math.min(1, age / 240))
      for (let i = 0; i < values.particles; i++) {
        const h1 = hash32(rec.off + i * 97, 17)
        const h2 = hash32(rec.off + i * 131, 29)
        const h3 = hash32(rec.off + i * 53, 41)
        const blockPos = mask.blocks[h1 % mask.blocks.length]!
        const back = 2 + (h2 % 4)
        const up = 1 + (h3 % 3)
        const bx = glyphX + blockPos[0] * block - back * block * e
        const by = glyphY + blockPos[1] * block - up * block * e
        const size = age < 120 ? block : block / 2
        const inset = (block - size) / 2
        ctx.fillRect(snap(bx + inset), snap(by + inset), size, size)
      }
    }
  }
  ctx.globalAlpha = 1
}
