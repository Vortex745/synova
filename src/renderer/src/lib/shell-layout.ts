// 外壳几何的唯一计算源：断点、自动折叠、第二栏停靠与覆盖。
export const SIDEBAR_WIDTH = 240
export const CARD_GAP = 8
export const PAGE_MIN_WIDTH = 560
export const PANE_WIDTH = 320
export const MOBILE_BREAKPOINT = 768

export interface ShellLayoutInput {
  width: number
  userFolded: boolean
  paneOpen: boolean
}

export interface ShellLayout {
  mobile: boolean
  folded: boolean
  autoFolded: boolean
  paneDocked: boolean
  paneOverlay: boolean
}

export function resolveShellLayout({ width, userFolded, paneOpen }: ShellLayoutInput): ShellLayout {
  const mobile = width < MOBILE_BREAKPOINT
  // 折叠后页面左右各留 CARD_GAP，第二栏停靠时再占 PANE_WIDTH + CARD_GAP
  const paneDocked = !mobile && paneOpen && width - (PAGE_MIN_WIDTH + PANE_WIDTH + CARD_GAP * 3) >= 0
  // 侧边栏保持打开时页面会得到的宽度：240 侧边栏 + 左右各 8 + 第二栏（若停靠）
  const pageWidthIfOpen = width - (SIDEBAR_WIDTH + CARD_GAP * 2) - (paneDocked ? PANE_WIDTH + CARD_GAP : 0)
  const autoFolded = !mobile && pageWidthIfOpen < PAGE_MIN_WIDTH
  return {
    mobile,
    folded: !mobile && (userFolded || autoFolded),
    autoFolded,
    paneDocked,
    paneOverlay: paneOpen && !paneDocked,
  }
}
