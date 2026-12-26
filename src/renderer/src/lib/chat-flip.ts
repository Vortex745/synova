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

function contentTop(el: HTMLElement): number {
  if (!container) return 0
  const cr = container.getBoundingClientRect()
  return el.getBoundingClientRect().top - cr.top + container.scrollTop
}

function clearRow(row: RowState): void {
  row.cancel?.()
  row.cancel = null
  row.dy = 0
  row.el.style.transform = ''
}

function applyTarget(row: RowState, target: number, delayMs: number, mode: 'spring' | 'tween'): void {
  row.cancel?.()
  if (Math.abs(target) < 0.5) {
    row.cancel = null
    row.dy = 0
    row.el.style.transform = ''
    return
  }
  const constrain = (value: number): { value: number; bounce?: number } | null => {
    if (value <= 0) return null
    const belowEl = row.el.nextElementSibling
    if (!(belowEl instanceof HTMLElement)) return null
    const belowKey = keyByEl.get(belowEl)
    const below = belowKey ? rows.get(belowKey) : undefined
    if (!below) return null
    // myLayout = contentTop(row.el) - row.dy（剥掉当前 transform）；下方视觉顶 = contentTop(below.el)
    const limit = contentTop(below.el) - CONTACT_PX - (contentTop(row.el) - row.dy) - row.el.offsetHeight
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
  for (const [key, row] of rows) layoutTop.set(key, contentTop(row.el))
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

  // 主动折叠/展开：弹簧已清零，只重建布局快照，不补偿位移
  if (placeNext) {
    placeNext = false
    suppressEntrances = false
    snapshot()
    return
  }

  if (prefersReducedMotion()) {
    // 第 7 节：线程一次性放置；新行只保留淡入，不位移不错落
    const suppress = suppressEntrances
    suppressEntrances = false
    for (const [key, row] of rows) {
      if (!layoutTop.has(key) && !suppress && row.enter) row.enter(0)
    }
    for (const row of rows.values()) clearRow(row)
    snapshot()
    return
  }

  const tokens = getMotionTokens()
  const stagger = effectiveMs('list', tokens.list.stagger, tokens)

  // 新行检测：缓存里没有的 key
  let freshCount = 0
  for (const key of rows.keys()) if (!layoutTop.has(key)) freshCount++
  const suppress = suppressEntrances
  suppressEntrances = false
  const massPlace = suppress || freshCount > 8 // 历史整载/超大批次：一次性放置，不动画

  // 级联延迟：从级联起点行（含）往上按列表错落，超过 8 行后一起移动
  const delays = new Map<string, number>()
  if (cascade) {
    const aboveKeys: string[] = []
    for (const key of rows.keys()) {
      aboveKeys.push(key)
      if (key === cascade) break
    }
    for (let i = aboveKeys.length - 1, k = 0; i >= 0; i--, k++) {
      delays.set(aboveKeys[i] ?? '', CASCADE_FIRST_MS + staggerDelayMs(k, stagger))
    }
  }

  let freshIndex = 0
  for (const [key, row] of rows) {
    const newLayout = contentTop(row.el) - row.dy // 剥掉当前 transform 得新布局位
    const old = layoutTop.get(key)
    layoutTop.set(key, newLayout)
    if (old === undefined) {
      // 新行：位移入场由行内包装负责，8px 升起 + 淡入，30ms 错落，最多 8 项
      if (!massPlace && row.enter) row.enter(staggerDelayMs(freshIndex, stagger))
      freshIndex += 1
      applyTarget(row, 0, 0, 'spring')
      continue
    }
    const target = old + row.dy - newLayout
    const cascadeDelay = delays.get(key)
    if (cascadeDelay !== undefined) {
      applyTarget(row, target, cascadeDelay, 'tween')
    } else if (freshCount > 0 && !massPlace) {
      // 邻行让位：与入场同一条列表曲线、同一时长
      applyTarget(row, target, 0, 'tween')
    } else {
      applyTarget(row, target, 0, 'spring')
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
