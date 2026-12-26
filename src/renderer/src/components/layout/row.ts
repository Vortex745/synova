// 侧边栏行与图标按钮共用的网格类：36px 行（手机 44px）、18px 图标、9px 间距、12px 圆角。
export const SIDEBAR_ROW =
  'flex h-9 max-md:h-11 w-full items-center gap-[9px] rounded-xl pl-[9px] pr-3 text-left text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-foreground/50 focus-visible:ring-inset'

export const SIDEBAR_ROW_IDLE = 'text-shell-row hover:bg-shell-page/60 hover:text-foreground'

export const SIDEBAR_ROW_CURRENT = 'bg-shell-page text-foreground'

export const SIDEBAR_ICON_BUTTON =
  'size-9 max-md:size-11 shrink-0 rounded-xl text-shell-row hover:bg-shell-page/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-foreground/50 focus-visible:ring-inset'
