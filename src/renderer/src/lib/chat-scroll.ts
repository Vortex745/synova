// 聊天钉底滚动（模块级单例）：pinned 判定（距底 <48px）只在用户滚动时读 DOM；
// notifyContentGrew 在 pinned 时经 rAF 写 scrollTop——渲染路径只写不读，无强制布局。
// MessageScroller 负责阅读器语义与回到底部按钮，这里兜住流式/异步高亮造成的尾随增长。
// 自己写 scrollTop 会触发 scroll 事件；programmatic 期间忽略，避免增长与事件交错时误判成用户上滚。
let el: HTMLElement | null = null
let pinned = true
let programmatic = false
let frame: number | null = null

const PINNED_GAP_PX = 48

function handleScroll(): void {
  if (!el || programmatic) return
  pinned = el.scrollHeight - el.scrollTop - el.clientHeight < PINNED_GAP_PX
}

export function registerScrollElement(next: HTMLElement | null): void {
  el?.removeEventListener('scroll', handleScroll)
  el = next
  el?.addEventListener('scroll', handleScroll)
  pinned = true
  programmatic = false
}

export function notifyContentGrew(): void {
  if (!el || !pinned || frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    if (!el || !pinned) return
    programmatic = true
    el.scrollTop = el.scrollHeight
    requestAnimationFrame(() => {
      programmatic = false
    })
  })
}
