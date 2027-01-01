import { DelegationChip } from '@/components/chat/subagent-detail'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Copy, Menu, Minus, PanelLeftClose, PanelLeftOpen, Square, X } from 'lucide-react'
import { IconSwap } from '@/components/agents/icon-swap'
import { SynovaLogo } from '@/components/layout/logo'
import { Sidebar } from '@/components/layout/sidebar'
import { Button } from '@/components/motion/button/base'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { SettingsWindow } from '@/components/settings/settings-window'
import { useFocusTrap } from '@/lib/hooks/use-focus-trap'
import { MOBILE_BREAKPOINT, resolveShellLayout } from '@/lib/shell-layout'

const FOLD_STORAGE_KEY = 'sidebar:folded'
const FOLD_SHORTCUT = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘B' : 'Ctrl+B'

function readFolded(): boolean {
  try {
    return localStorage.getItem(FOLD_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function WindowControls() {
  const isWindows = Boolean(window.api?.isWindows)
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!isWindows) return undefined
    void window.api
      ?.controlWindow?.('state')
      .then((res) => setMaximized(res.maximized))
      .catch(() => {})
    return window.api?.onWindowState?.((state) => setMaximized(state.maximized))
  }, [isWindows])

  if (!isWindows) return null

  const btnBase =
    'inline-flex size-8 items-center justify-center rounded-xl text-muted-foreground transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring'

  return (
    <div className="flex shrink-0 items-center gap-0.5" data-no-drag data-test="window-controls">
      <button
        type="button"
        aria-label="最小化"
        data-test="win-minimize"
        onClick={() => void window.api?.controlWindow?.('minimize')}
        className={`${btnBase} hover:bg-foreground/[0.06] hover:text-foreground`}
      >
        <Minus className="size-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={maximized ? '还原窗口' : '最大化'}
        data-test="win-maximize"
        onClick={() =>
          void window.api
            ?.controlWindow?.('toggle-maximize')
            .then((res) => setMaximized(res.maximized))
            .catch(() => {})
        }
        className={`${btnBase} hover:bg-foreground/[0.06] hover:text-foreground`}
      >
        {maximized ? <Copy className="size-3" aria-hidden="true" /> : <Square className="size-3" aria-hidden="true" />}
      </button>
      <button
        type="button"
        aria-label="关闭窗口"
        data-test="win-close"
        onClick={() => void window.api?.controlWindow?.('close')}
        className={`${btnBase} hover:bg-destructive hover:text-white`}
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

// 共享外壳：Inset 布局（侧边栏地面 + 页面卡片）、折叠、手机全屏菜单与设置窗口。
// 所有页面只作为 children 放进页面卡片，不各自处理折叠/断点。
export function AppShell({
  children,
  activeView,
  onSelectView,
  unreadAutomationsCount,
}: {
  children: ReactNode
  activeView?: 'chat' | 'automations'
  onSelectView?: (view: 'chat' | 'automations') => void
  unreadAutomationsCount?: number
}) {
  const [width, setWidth] = useState(() => window.innerWidth)
  const [userFolded, setUserFolded] = useState(readFolded)
  const [menuOpen, setMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const menuOpenRef = useRef(false)
  const historyPushedRef = useRef(false)
  const restoreMenuFocusRef = useRef(false)
  const [ready, setReady] = useState(false)
  const pageCardRef = useRef<HTMLElement | null>(null)
  const menuPanelRef = useRef<HTMLDivElement | null>(null)
  const menuButtonRef = useRef<HTMLButtonElement | null>(null)
  // 长期记忆已移入设置窗口，外壳不再开启第二栏
  const layout = resolveShellLayout({ width, userFolded, paneOpen: false })

  const setMenu = useCallback((open: boolean) => {
    menuOpenRef.current = open
    setMenuOpen(open)
  }, [])

  useEffect(() => {
    const onResize = () => {
      const nextWidth = window.innerWidth
      setWidth(nextWidth)
      // 回到桌面宽度时收起手机菜单并清掉历史标记
      if (nextWidth >= MOBILE_BREAKPOINT && menuOpenRef.current) {
        setMenu(false)
        if (historyPushedRef.current) {
          historyPushedRef.current = false
          history.back()
        }
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [setMenu])

  // 首帧按已存状态绘制，两帧后才启用过渡，避免加载时闪动或动画
  useEffect(() => {
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setReady(true))
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [])

  // 减少动效时不做位移：用 150ms 淡入替代
  const fadePage = useCallback(() => {
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    pageCardRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'linear' })
  }, [])

  const toggleFold = useCallback(() => {
    fadePage()
    setUserFolded((prev) => {
      const next = !prev
      try {
        localStorage.setItem(FOLD_STORAGE_KEY, next ? '1' : '0')
      } catch {
        // 存储不可用时仍允许本次会话折叠
      }
      return next
    })
  }, [fadePage])

  const closeMenu = useCallback(() => {
    restoreMenuFocusRef.current = true
    setMenu(false)
    if (historyPushedRef.current) {
      historyPushedRef.current = false
      history.back()
    }
    fadePage()
  }, [fadePage, setMenu])

  const openMenu = useCallback(() => {
    if (!historyPushedRef.current) {
      try {
        history.pushState({ ...history.state, shellMenu: true }, '')
        historyPushedRef.current = true
      } catch {
        // file:// 等场景不允许 pushState 时菜单仍可打开，只是返回键不再优先关菜单
      }
    }
    setMenu(true)
  }, [setMenu])

  // 系统返回（手机返回手势/浏览器后退）先关菜单
  useEffect(() => {
    const onPopState = () => {
      historyPushedRef.current = false
      if (!menuOpenRef.current) return
      restoreMenuFocusRef.current = true
      setMenu(false)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [setMenu])

  // 关闭菜单后把焦点还给菜单按钮（在焦点陷阱清理之后执行）
  useEffect(() => {
    if (menuOpen || !restoreMenuFocusRef.current) return
    restoreMenuFocusRef.current = false
    menuButtonRef.current?.focus({ preventScroll: true })
  }, [menuOpen])

  useFocusTrap(menuOpen && layout.mobile, menuPanelRef, { onEscape: closeMenu })

  // Ctrl/Cmd+B 折叠（桌面）或开合菜单（手机）；产品里没有富文本加粗占用此键
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'b') return
      event.preventDefault()
      if (layout.mobile) {
        if (menuOpen) closeMenu()
        else openMenu()
      } else {
        toggleFold()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [layout.mobile, menuOpen, closeMenu, openMenu, toggleFold])

  return (
    <div
      className="app-ui app-shell flex h-svh w-full overflow-hidden"
      data-test="app"
      data-folded={layout.folded ? 'true' : 'false'}
      data-pane={layout.paneDocked ? 'true' : 'false'}
      data-pane-overlay="false"
      data-menu-open={menuOpen ? 'true' : 'false'}
      data-ready={ready ? 'true' : 'false'}
    >
      <div ref={menuPanelRef} className="contents">
        <Sidebar
          inert={layout.mobile ? !menuOpen : layout.folded}
          onNavigate={layout.mobile ? closeMenu : undefined}
          onOpenSettings={() => setSettingsOpen(true)}
          activeView={activeView}
          onSelectView={onSelectView}
          unreadAutomationsCount={unreadAutomationsCount}
        />
        <div className="shell-topbar" data-test="mobile-topbar">
          <div className="flex min-w-0 items-center gap-[9px]">
            <SynovaLogo className="h-6 w-auto shrink-0 text-foreground" />
            <span lang="en" className="truncate font-display text-base font-semibold tracking-tight">
              Synova
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1" data-no-drag>
            <Button
              ref={menuButtonRef}
              size="icon"
              variant="ghost"
              className="size-9 shrink-0 rounded-xl text-shell-row hover:bg-shell-ground hover:text-foreground focus-visible:ring-2 focus-visible:ring-foreground/50 focus-visible:ring-inset"
              aria-label={menuOpen ? '关闭菜单' : '打开菜单'}
              aria-expanded={menuOpen}
              aria-controls="app-sidebar"
              data-test="mobile-menu"
              onClick={menuOpen ? closeMenu : openMenu}
            >
              <IconSwap id={menuOpen ? 'close' : 'menu'}>
                {menuOpen ? <X className="size-[18px]" /> : <Menu className="size-[18px]" />}
              </IconSwap>
            </Button>
            {layout.mobile ? <WindowControls /> : null}
          </div>
        </div>
      </div>

      <div className="shell-page" inert={layout.mobile && menuOpen} data-test="page-frame">
        <main ref={pageCardRef} className="shell-card shell-page-card flex h-full min-h-0 w-full min-w-0 flex-col">
          <header
            className="titlebar shell-page-header flex h-12 shrink-0 items-center justify-end px-2 max-md:px-0"
            data-test="header"
          >
            <DelegationChip />
            {!layout.mobile ? <WindowControls /> : null}
          </header>
          {children}
        </main>
      </div>

      <SettingsWindow open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="shell-fold size-8 rounded-xl text-shell-row hover:bg-shell-page/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-foreground/50 focus-visible:ring-inset"
            aria-label={layout.folded ? '展开侧边栏' : '折叠侧边栏'}
            aria-expanded={!layout.folded}
            aria-controls="app-sidebar"
            data-test="sidebar-fold"
            onClick={toggleFold}
          >
            {layout.folded ? <PanelLeftOpen className="size-[18px]" /> : <PanelLeftClose className="size-[18px]" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {layout.folded ? '展开侧边栏' : '折叠侧边栏'} · {FOLD_SHORTCUT}
        </TooltipContent>
      </Tooltip>
    </div>
  )
}
