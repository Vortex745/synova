// 线程 FLIP（第 3 节）：自底向上布局的正文档流 + 连续布局快照。
// 新行不在这里做位移入场（行内包装负责 8px 升起与淡入）；这里负责其余行让位：
// 新行插入时邻行用列表曲线在同一时长内让开，删除时上方行等幽灵淡出后按 30ms 错落合拢。
// 流式增长的连续布局跳变仍走水纹弹簧；只动 transform，绝不动画 top/height/margin。
import { CIRRUS_THREAD, prefersReducedMotion, spring, tween, type SpringCancel } from './chat-spring'
import { ENTER_EASE, effectiveMs, getMotionTokens, staggerDelayMs } from './motion-tokens'

export const DOTS_KEY = '::dots' // 点阵行：新行不升起、不果冻

const CASCADE_FIRST_MS = 100 // 删除行先淡出，再合拢空隙
const BOUNCE = 0 // 合拢不回弹
const CONTACT_PX = 2 // 允许探入组间隙，但距下方消息 2px 处停住

interface RowState {
  el: HTMLElement
  dy: number // 当前施加的 translateY（动画记账，中断续跑靠它）
  cancel: SpringCancel | null
  enter: ((delayMs: number) => void) | null
}

const rows = new Map<string, RowState>()
const keyByEl = new WeakMap<Element, string>()
const layoutTop = new Map<string, number>()
let container: HTMLElement | null = null
// undefined=无待处理；null=删除行上方无行；string=级联起点（被删行的上一行 key）
let cascadeFrom: string | null | undefined
// 用户主动触发的单次布局跳变（如展开思考正文）：下一次 run 只重建快照、不做 FLIP 补偿
let placeNext = false
// 折叠区高度动画期间暂停 FLIP：下方行随高度自然移动，不拉回也不补偿
let holdCount = 0
// 历史恢复/重置整批挂载：下一次 run 一次性放置，不播入场错落
let suppressEntrances = false

export function suppressNextEntrances(): void {
  suppressEntrances = true
}

export function holdThreadFlip(): () => void {
  holdCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    holdCount = Math.max(0, holdCount - 1)
    if (holdCount === 0) runThreadFlip()
  }
}

function clearRow(row: RowState): void {
  row.cancel?.()
  row.cancel = null
  row.dy = 0
  row.el.style.transform = ''
}

interface RowGeom {
  layout: number
  height: number
}

function applyTarget(
  row: RowState,
  target: number,
  delayMs: number,
  mode: 'spring' | 'tween',
  geom?: RowGeom,
  below?: { row: RowState; layout: number }
): void {
  if (Math.abs(target) < 0.5 && row.dy === 0 && !row.cancel) return
  row.cancel?.()
  if (Math.abs(target) < 0.5) {
    row.cancel = null
    row.dy = 0
    row.el.style.transform = ''
    return
  }
  const constrain = (value: number): { value: number; bounce?: number } | null => {
    if (value <= 0 || !geom || !below) return null
    const limit = below.layout + below.row.dy - CONTACT_PX - geom.layout - geom.height
    if (value > limit) return { value: limit, bounce: BOUNCE }
    return null
  }
  const write = (value: number): void => {
    const limited = constrain(value)
    const next = limited ? limited.value : value
    row.dy = next
    row.el.style.transform = Math.abs(next) < 0.05 ? '' : `translateY(${next}px)`
  }
  row.dy = target
  row.el.style.transform = `translateY(${target}px)`
  if (mode === 'tween') {
    const tokens = getMotionTokens()
    row.cancel = tween({
      from: target,
      to: 0,
      durationMs: effectiveMs('list', tokens.list.duration, tokens),
      delayMs,
      ease: ENTER_EASE,
      onFrame: write,
      onRest: () => {
        row.cancel = null
        row.dy = 0
        row.el.style.transform = ''
      },
    })
    return
  }
  row.cancel = spring(0, CIRRUS_THREAD, {
    from: target,
    delay: delayMs / 1000,
    onFrame: (v) => {
      write(v)
    },
    onRest: () => {
      row.cancel = null
      row.dy = 0
      row.el.style.transform = ''
    },
  })
}

export function bindThreadContainer(el: HTMLElement | null): void {
  bindResize()
  // null 只在卸载/内联回调重挂时出现：保持现有容器，等新 el 再重绑（避免中途把 container 打空）
  if (!el) return
  container = el
  for (const row of rows.values()) clearRow(row)
  layoutTop.clear()
}

export function registerThreadRow(key: string, el: HTMLElement, opts?: { enter?: (delayMs: number) => void }): void {
  keyByEl.set(el, key)
  rows.set(key, { el, dy: 0, cancel: null, enter: opts?.enter ?? null })
}

export function unregisterThreadRow(key: string): void {
  const row = rows.get(key)
  if (row) {
    row.cancel?.()
    rows.delete(key)
    layoutTop.delete(key)
  }
}

// 删除填隙的级联起点：被删行的上一行 key（无则 null）。下一次 run 消费一次。
export function notifyRemoval(prevKey: string | null): void {
  cascadeFrom = prevKey
}

// 用户主动展开/折叠等一次性布局跳变：清掉在途弹簧与旧快照，下一次 run 直接按新布局放置。
export function skipNextThreadFlip(): void {
  for (const row of rows.values()) clearRow(row)
  layoutTop.clear()
  cascadeFrom = undefined
  placeNext = true
}

// 高频触发（行级 ResizeObserver / 流式增长）的 rAF 合并入口：同帧多次只跑一次
let flipQueued = false
export function scheduleThreadFlip(): void {
  if (flipQueued) return
  flipQueued = true
  requestAnimationFrame(() => {
    flipQueued = false
    runThreadFlip()
  })
}

function snapshot(): void {
  layoutTop.clear()
  if (!container) return
  const cr = container.getBoundingClientRect()
  const scrollTop = container.scrollTop
  for (const [key, row] of rows) {
    layoutTop.set(key, row.el.getBoundingClientRect().top - cr.top + scrollTop)
  }
}

export function runThreadFlip(): void {
  if (!container || rows.size === 0) {
    cascadeFrom = undefined
    return
  }
  if (holdCount > 0) {
    for (const row of rows.values()) clearRow(row)
    snapshot()
    cascadeFrom = undefined
    placeNext = false
    return
  }
  const cascade = cascadeFrom
  cascadeFrom = undefined

  if (placeNext) {
    placeNext = false
    suppressEntrances = false
    snapshot()
    return
  }

  if (prefersReducedMotion()) {
    const suppress = suppressEntrances
    suppressEntrances = false
    const toEnter: RowState[] = []
    for (const [key, row] of rows) {
      if (!layoutTop.has(key) && !suppress && row.enter) toEnter.push(row)
    }
    for (const row of rows.values()) clearRow(row)
    for (const row of toEnter) row.enter?.(0)
    snapshot()
    return
  }

  const tokens = getMotionTokens()
  const stagger = effectiveMs('list', tokens.list.stagger, tokens)

  const cr = container.getBoundingClientRect()
  const scrollTop = container.scrollTop
  const viewTop = scrollTop - 160
  const viewBottom = scrollTop + container.clientHeight + 160

  const entries: Array<{ key: string; row: RowState; layout: number; height: number; old: number | undefined }> = []
  const byEl = new Map<Element, { row: RowState; layout: number }>()
  let freshCount = 0

  for (const [key, row] of rows) {
    const rect = row.el.getBoundingClientRect()
    const layout = rect.top - cr.top + scrollTop - row.dy
    const old = layoutTop.get(key)
    if (old === undefined) freshCount++
    entries.push({ key, row, layout, height: rect.height, old })
    byEl.set(row.el, { row, layout })
  }

  const suppress = suppressEntrances
  suppressEntrances = false
  const massPlace = suppress || freshCount > 8

  const delays = new Map<string, number>()
  if (cascade) {
    const aboveKeys: string[] = []
    for (const item of entries) {
      aboveKeys.push(item.key)
      if (item.key === cascade) break
    }
    for (let i = aboveKeys.length - 1, k = 0; i >= 0; i--, k++) {
      delays.set(aboveKeys[i] ?? '', CASCADE_FIRST_MS + staggerDelayMs(k, stagger))
    }
  }

  let freshIndex = 0
  for (const item of entries) {
    const { key, row, layout, height, old } = item
    layoutTop.set(key, layout)
    const inView = layout + height >= viewTop && layout <= viewBottom
    if (old === undefined) {
      if (inView && !massPlace && row.enter) row.enter(staggerDelayMs(freshIndex, stagger))
      freshIndex += 1
      if (row.dy !== 0 || row.cancel) applyTarget(row, 0, 0, 'spring')
      continue
    }
    if (!inView) {
      if (row.dy !== 0 || row.cancel) clearRow(row)
      continue
    }
    const target = old + row.dy - layout
    const belowEl = row.el.nextElementSibling
    const below = belowEl ? byEl.get(belowEl) : undefined
    const cascadeDelay = delays.get(key)
    if (cascadeDelay !== undefined) {
      applyTarget(row, target, cascadeDelay, 'tween', { layout, height }, below)
    } else if (freshCount > 0 && !massPlace) {
      applyTarget(row, target, 0, 'tween', { layout, height }, below)
    } else {
      applyTarget(row, target, 0, 'spring', { layout, height }, below)
    }
  }
  for (const key of [...layoutTop.keys()]) if (!rows.has(key)) layoutTop.delete(key)
}

// 视口尺寸变化让快照失真：全部就位并重建快照，下一次 run 从干净状态开始
let resizeBound = false
function bindResize(): void {
  if (resizeBound) return
  resizeBound = true
  window.addEventListener('resize', () => {
    for (const row of rows.values()) clearRow(row)
    layoutTop.clear()
  })
}
