// 时间线气泡效果：长按压抬与删除幽灵淡出。
// 行级位移由 chat-flip 负责，入场由行内包装负责，互不干扰。
// 只动 transform/opacity；按压 120-160ms，幽灵淡出 120ms 后再合拢空隙。
import { CIRRUS_SNAPPY, prefersReducedMotion, spring, type SpringCancel } from './chat-spring'
import { EASE_EXIT_CSS } from './ease'
import { effectiveMs, getMotionTokens } from './motion-tokens'

// ---- 长按压抬（第 6 节）：快速弹簧，同元素重复调用从当前值续跑
const pressState = new WeakMap<HTMLElement, { value: number; cancel: SpringCancel | null }>()

export function pressBubble(el: HTMLElement, target: number): void {
  const st = pressState.get(el) ?? { value: 1, cancel: null }
  pressState.set(el, st)
  st.cancel?.()
  if (prefersReducedMotion()) {
    st.value = 1
    return
  }
  st.cancel = spring(target, CIRRUS_SNAPPY, {
    from: st.value,
    onFrame: (v) => {
      st.value = v
      el.style.transform = Math.abs(v - 1) < 0.002 ? '' : `scale(${v.toFixed(4)})`
    },
    onRest: () => {
      st.cancel = null
    },
  })
}

// ---- 删除幽灵：先淡出；行已移出布局，视觉由克隆接管，上方行随后合拢空隙
export function playGhostMelt(bubble: HTMLElement): void {
  const rect = bubble.getBoundingClientRect()
  const ghost = bubble.cloneNode(true) as HTMLElement
  ghost.removeAttribute('data-gpos')
  ghost.style.cssText = [
    'position:fixed',
    `left:${rect.left}px`,
    `top:${rect.top}px`,
    `width:${rect.width}px`,
    `height:${rect.height}px`,
    'margin:0',
    'z-index:60',
    'pointer-events:none',
    'transform-origin:center',
  ].join(';')
  document.body.appendChild(ghost)
  const tokens = getMotionTokens()
  const anim = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: prefersReducedMotion() ? 100 : effectiveMs('list', 120, tokens),
    easing: EASE_EXIT_CSS,
    fill: 'forwards',
  })
  anim.finished.then(() => ghost.remove()).catch(() => ghost.remove())
}
