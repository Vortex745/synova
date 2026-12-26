// 线程动效基元：全局单 rAF 循环的单值弹簧积分器。
// 只驱动 transform/opacity 数值，绝不触发布局属性。
// 时长按 beUI 规范收敛到 300ms 内：线程归位 0.34s，按压 0.16s。
// 新目标从当前位置续跑（中断而非等待）；constrain 支撑删除填隙的触底反弹。

export interface SpringConfig {
  response: number // 自然周期（秒）
  damping: number // 阻尼比，<1 过冲
}

export const CIRRUS_THREAD: SpringConfig = { response: 0.34, damping: 0.9 }
export const CIRRUS_SNAPPY: SpringConfig = { response: 0.16, damping: 0.9 }

export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export interface SpringOptions {
  from?: number
  velocity?: number
  delay?: number // 秒
  onFrame?: (value: number) => void
  onRest?: () => void
  // 每步位置约束：返回 { value, bounce } 时钳位并按 bounce 反接速度（第 6 节「落在下方消息上」）
  constrain?: (value: number) => { value: number; bounce?: number } | null
}

export type SpringCancel = () => void

interface Running {
  x: number
  v: number
  to: number
  k: number
  c: number
  startAt: number
  opts: SpringOptions
}

const running = new Set<Running>()
let rafId: number | null = null
let lastNow = 0

export interface TweenOptions {
  from: number
  to: number
  durationMs: number
  delayMs?: number
  ease: (progress: number) => number
  onFrame?: (value: number) => void
  onRest?: () => void
}

interface TweenRun {
  startAt: number
  durationMs: number
  from: number
  to: number
  ease: (progress: number) => number
  opts: TweenOptions
}

const tweens = new Set<TweenRun>()

function tick(now: number): void {
  const dt = Math.min(0.05, (now - lastNow) / 1000)
  lastNow = now
  for (const s of running) {
    try {
      if (now < s.startAt) continue
      for (let i = 0; i < 2; i++) {
        const h = dt / 2
        s.v += (-s.k * (s.x - s.to) - s.c * s.v) * h
        s.x += s.v * h
      }
      const limited = s.opts.constrain?.(s.x)
      if (limited && limited.value !== s.x) {
        s.x = limited.value
        s.v = limited.bounce ? -s.v * limited.bounce : 0
      }
      s.opts.onFrame?.(s.x)
      if (Math.abs(s.x - s.to) < 0.1 && Math.abs(s.v) < 8) {
        running.delete(s)
        s.opts.onFrame?.(s.to)
        s.opts.onRest?.()
      }
    } catch (error) {
      // 单个弹簧的回调异常不得杀死整条 rAF 链（否则所有动画冻在中途）
      running.delete(s)
      console.error('chat-spring frame error', error)
    }
  }
  for (const t of tweens) {
    try {
      if (now < t.startAt) continue
      const progress = Math.min(1, (now - t.startAt) / t.durationMs)
      const value = t.from + (t.to - t.from) * t.ease(progress)
      t.opts.onFrame?.(value)
      if (progress >= 1) {
        tweens.delete(t)
        t.opts.onFrame?.(t.to)
        t.opts.onRest?.()
      }
    } catch (error) {
      tweens.delete(t)
      console.error('chat-spring tween error', error)
    }
  }
  rafId = running.size + tweens.size > 0 ? requestAnimationFrame(tick) : null
}

export function tween(opts: TweenOptions): SpringCancel {
  if (prefersReducedMotion() || opts.durationMs <= 0) {
    opts.onFrame?.(opts.to)
    opts.onRest?.()
    return () => {}
  }
  const item: TweenRun = {
    startAt: performance.now() + (opts.delayMs ?? 0),
    durationMs: Math.max(1, opts.durationMs),
    from: opts.from,
    to: opts.to,
    ease: opts.ease,
    opts,
  }
  opts.onFrame?.(item.from)
  tweens.add(item)
  if (rafId === null) {
    lastNow = performance.now()
    rafId = requestAnimationFrame(tick)
  }
  return () => {
    tweens.delete(item)
  }
}

export function spring(to: number, cfg: SpringConfig, opts: SpringOptions = {}): SpringCancel {
  if (prefersReducedMotion()) {
    opts.onFrame?.(to)
    opts.onRest?.()
    return () => {}
  }
  const stiffness = ((2 * Math.PI) / cfg.response) ** 2
  const item: Running = {
    x: opts.from ?? 0,
    v: opts.velocity ?? 0,
    to,
    k: stiffness,
    c: 2 * cfg.damping * Math.sqrt(stiffness),
    startAt: performance.now() + (opts.delay ?? 0) * 1000,
    opts,
  }
  opts.onFrame?.(item.x)
  running.add(item)
  if (rafId === null) {
    lastNow = performance.now()
    rafId = requestAnimationFrame(tick)
  }
  return () => {
    running.delete(item)
  }
}
