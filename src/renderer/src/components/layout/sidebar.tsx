import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Clock,
  LayoutDashboard,
  MessageCircle,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
} from 'lucide-react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { IconSwap } from '@/components/agents/icon-swap'
import { Button } from '@/components/motion/button/base'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import { toast, updateToast } from '@/components/motion/toast'
import { useTheme } from '@/components/theme-provider'
import { SynovaLogo } from '@/components/layout/logo'
import { skipNextThreadFlip } from '@/lib/chat-flip'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { effectiveMs, staggerDelayMs, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { useEdgeFade } from '@/lib/hooks/use-edge-fade'
import { useAttachmentStore } from '@/stores/attachment-store'
import { useAutomationsStore } from '@/stores/automations-store'
import { useChatStore } from '@/stores/chat-store'
import { useKnowledgeUploadStore } from '@/stores/knowledge-upload-store'
import { cn } from '@/lib/utils'
import { keepPairs } from '@/lib/typography'
import { SIDEBAR_ICON_BUTTON, SIDEBAR_ROW, SIDEBAR_ROW_CURRENT, SIDEBAR_ROW_IDLE } from './row'
import type { ChatSessionSummary } from '../../../../shared/protocol.ts'

// 相对时间弱化展示：列表读本地 jsonl 头，打开时现算，不引时间库。
// 超过 7 天按日期格式缩短（同年 12/10，跨年 2025/12/10），不再显示越来越长的“N 天前”。
function relativeTime(iso: string): string {
  const date = new Date(iso)
  const minutes = Math.floor((Date.now() - date.getTime()) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return keepPairs(`${minutes} 分钟前`)
  if (minutes < 1440) return keepPairs(`${Math.floor(minutes / 60)} 小时前`)
  if (minutes < 1440 * 7) return keepPairs(`${Math.floor(minutes / 1440)} 天前`)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return new Intl.DateTimeFormat(
    'zh-CN',
    sameYear ? { month: 'numeric', day: 'numeric' } : { year: 'numeric', month: 'numeric', day: 'numeric' }
  ).format(date)
}

// 左侧栏：品牌、新会话、历史会话（可搜索）、设置入口。
// 桌面是地面层（无边框、无底色），手机是页面下方的全屏菜单；同一份 DOM 由断点切换形态。
// 会话列表每次结构变化后刷新：标题来自首条消息，发送后要能看到更新。
export function Sidebar({
  inert,
  onNavigate,
  onOpenSettings,
  activeView = 'chat',
  onSelectView,
  unreadAutomationsCount,
}: {
  inert?: boolean
  onNavigate?: () => void
  onOpenSettings?: () => void
  activeView?: 'chat' | 'automations'
  onSelectView?: (view: 'chat' | 'automations') => void
  unreadAutomationsCount?: number
}) {
  const refsCount = useChatStore((s) => s.timelineRefs.length)
  const automationsSessionsVersion = useAutomationsStore((s) => s.sessionsVersion)
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([])
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const newSessionRef = useRef<HTMLButtonElement | null>(null)
  const sessionListRef = useRef<HTMLDivElement | null>(null)
  const deletingIdsRef = useRef(new Set<string>())
  const [listNonce, setListNonce] = useState(0)
  useMotionReplay('list', () => setListNonce((value) => value + 1))
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const listDuration = effectiveMs('list', tokens.list.duration, tokens)
  const listOpacity = effectiveMs('list', 140, tokens)
  const listExit = effectiveMs('list', 140, tokens)
  const listStagger = effectiveMs('list', tokens.list.stagger, tokens)
  const listOffset = tokens.list.offset

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus({ preventScroll: true })
  }, [searchOpen])

  const refresh = useCallback(() => {
    window.api
      .listChatSessions()
      .then((r) => setSessions(r.sessions))
      .catch(() => {})
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh, refsCount, activeView, automationsSessionsVersion])

  useEffect(() => {
    return window.api.onChatSessionsChanged((event) => {
      refresh()
      if (event?.switchToSessionId) {
        onSelectView?.('chat')
        void useChatStore
          .getState()
          .switchSession(event.switchToSessionId)
          .then(() => refresh())
      }
    })
  }, [refresh, onSelectView])

  const visible = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return sessions
    return sessions.filter((session) => session.title.toLowerCase().includes(keyword))
  }, [sessions, query])
  const scrollFade = useEdgeFade<HTMLDivElement>('y', [visible.length, searchOpen])

  const createSession = () => {
    onSelectView?.('chat')
    void useChatStore
      .getState()
      .startNewSession()
      .then(() => refresh())
    onNavigate?.()
  }

  const openSession = (id: string) => {
    onSelectView?.('chat')
    void useChatStore
      .getState()
      .switchSession(id)
      .then(() => refresh())
    onNavigate?.()
  }

  const undoDeleteSession = useCallback(
    (id: string, toastId: number) => {
      void window.api
        .undoDeleteChatSession(id)
        .then((res) => {
          refresh()
          if (res.restored) {
            updateToast(toastId, '已恢复会话', {
              kind: 'status',
              tone: 'success',
              durationMs: 1500,
              sheen: true,
            })
          } else {
            updateToast(toastId, '撤销已过期，无法恢复会话', {
              kind: 'status',
              tone: 'error',
              durationMs: 4000,
              sheen: false,
            })
          }
        })
        .catch(() => {
          refresh()
          updateToast(toastId, '恢复会话失败', {
            kind: 'status',
            tone: 'error',
            durationMs: 4000,
            sheen: false,
          })
        })
    },
    [refresh]
  )

  const deleteSession = useCallback(
    function performDelete(session: ChatSessionSummary, visibleIndex: number) {
      if (deletingIdsRef.current.has(session.id)) return
      deletingIdsRef.current.add(session.id)

      // 删除前先确定落点焦点（优先下一条，其次上一条，最后回「新会话」），防止行卸载后焦点掉回 document.body
      const nextTargetId = visible[visibleIndex + 1]?.id ?? visible[visibleIndex - 1]?.id ?? null
      if (nextTargetId) {
        const nextBtn = sessionListRef.current?.querySelector<HTMLButtonElement>(
          `[data-test="session-item"][data-session-id="${CSS.escape(nextTargetId)}"]`
        )
        nextBtn?.focus({ preventScroll: true })
      } else {
        newSessionRef.current?.focus({ preventScroll: true })
      }

      setSessions((prev) => prev.filter((item) => item.id !== session.id))

      void window.api
        .deleteChatSession(session.id)
        .then((res) => {
          deletingIdsRef.current.delete(session.id)
          if (res.deleted) {
            useKnowledgeUploadStore.getState().clearSession(session.id)
            useAttachmentStore.getState().clearSession(session.id)
          }
          refresh()
          if (res.deleted) {
            if (res.undoMs > 0) {
              let toastId = 0
              toastId = toast('已删除会话', {
                kind: 'action',
                durationMs: res.undoMs,
                action: {
                  label: '撤销',
                  testId: 'session-delete-undo',
                  closeOnClick: false,
                  onClick: () => undoDeleteSession(session.id, toastId),
                },
              })
            } else {
              toast('已删除会话', { kind: 'status' })
            }
          }
        })
        .catch((err: unknown) => {
          deletingIdsRef.current.delete(session.id)
          refresh()
          const raw = err instanceof Error ? err.message : ''
          const reason = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim()
          toast(reason ? `删除会话失败：${reason}` : '删除会话失败', {
            kind: 'action',
            tone: 'error',
            durationMs: 5000,
            action: {
              label: '重试',
              testId: 'session-delete-retry',
              onClick: () => performDelete(session, visibleIndex),
            },
          })
        })
    },
    [visible, refresh, undoDeleteSession]
  )

  return (
    <nav
      id="app-sidebar"
      aria-label="侧边栏"
      className="shell-sidebar flex flex-col p-4"
      data-test="sidebar"
      inert={inert}
    >
      <div
        className="titlebar mb-3 flex h-8 shrink-0 items-center gap-[9px] pr-10 max-md:hidden"
        data-test="sidebar-header"
      >
        <SynovaLogo className="h-6 w-auto shrink-0 text-foreground" />
        <span lang="en" className="min-w-0 flex-1 truncate font-display text-base font-semibold tracking-tight">
          Synova
        </span>
      </div>

      <div
        ref={scrollFade.ref}
        className="sidebar-scroll flex min-h-0 flex-1 flex-col overflow-y-auto"
        style={scrollFade.style}
      >
        <div className="flex shrink-0 flex-col" data-no-drag>
          <button
            ref={newSessionRef}
            type="button"
            className={cn(SIDEBAR_ROW, 'text-foreground hover:bg-shell-page/60')}
            aria-label="新会话"
            data-test="new-session"
            onClick={createSession}
          >
            <Plus className="size-[18px] shrink-0" />
            <span className="min-w-0 flex-1 truncate">新会话</span>
          </button>
        </div>

        <div className="flex shrink-0 flex-col" data-no-drag>
          <button
            type="button"
            className={cn(SIDEBAR_ROW, activeView === 'automations' ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_IDLE)}
            aria-label="自动化"
            aria-current={activeView === 'automations' ? 'page' : undefined}
            data-test="nav-automations"
            onClick={() => {
              onSelectView?.('automations')
              onNavigate?.()
            }}
          >
            <Clock className="size-[18px] shrink-0" />
            <span className="min-w-0 flex-1 truncate">自动化</span>
            {(unreadAutomationsCount ?? 0) > 0 && (
              <span
                data-test="automations-unread-badge"
                className="shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-[11px] leading-none font-medium text-primary-foreground tabular-nums"
              >
                {unreadAutomationsCount! > 99 ? '99+' : unreadAutomationsCount}
              </span>
            )}
          </button>
        </div>

        <div className="flex h-9 shrink-0 items-center justify-between max-md:h-11" data-no-drag>
          <span id="sessions-group-title" className="pl-[9px] text-xs font-medium text-shell-hint">
            会话
          </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className={SIDEBAR_ICON_BUTTON}
                aria-label={searchOpen ? '收起搜索' : '搜索会话'}
                data-test="session-search"
                onClick={() => {
                  setSearchOpen((open) => !open)
                  if (searchOpen) setQuery('')
                }}
              >
                <Search className="size-[18px]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{searchOpen ? '收起搜索' : '搜索会话'}</TooltipContent>
          </Tooltip>
        </div>

        <AgentDisclosure open={searchOpen} className="shrink-0">
          <div className="pb-2" data-no-drag>
            <input
              ref={searchInputRef}
              value={query}
              placeholder="搜索会话"
              title="搜索会话"
              aria-label="搜索会话"
              onChange={(event) => setQuery(event.target.value)}
              className="h-9 w-full rounded-xl bg-shell-page px-3 text-sm text-foreground outline-none placeholder:text-shell-hint focus-visible:ring-2 focus-visible:ring-foreground/50 focus-visible:ring-inset max-md:h-11"
            />
          </div>
        </AgentDisclosure>

        <div
          ref={sessionListRef}
          className="flex flex-col"
          role="group"
          aria-labelledby="sessions-group-title"
          data-test="session-list"
        >
          {visible.length === 0 && (
            <p className="px-[9px] py-2 text-xs text-shell-hint">{query ? '没有匹配的会话' : '暂无会话'}</p>
          )}
          <AnimatePresence initial={false}>
            {visible.map((session, index) => {
              const current = session.current && activeView !== 'automations'
              const delay = reduce ? 0 : staggerDelayMs(index, listStagger) / 1000
              return (
                <motion.div
                  key={`${session.id}-${listNonce}`}
                  layout="position"
                  className="overflow-hidden"
                  initial={reduce ? { opacity: 0 } : { opacity: 0, y: listOffset, height: 0 }}
                  animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, height: 'auto' }}
                  exit={
                    reduce
                      ? { opacity: 0, transition: { duration: listExit / 1000, ease: EASE_EXIT } }
                      : {
                          opacity: 0,
                          height: 0,
                          transition: {
                            opacity: { duration: listExit / 1000, ease: EASE_EXIT },
                            height: {
                              duration: listDuration / 1000,
                              ease: EASE_ENTER,
                              delay: listExit / 1000,
                            },
                          },
                        }
                  }
                  transition={
                    reduce
                      ? { duration: listOpacity / 1000, ease: 'easeOut', delay }
                      : {
                          opacity: { duration: listOpacity / 1000, ease: 'easeOut', delay },
                          y: { duration: listDuration / 1000, ease: EASE_ENTER, delay },
                          height: { duration: listDuration / 1000, ease: EASE_ENTER, delay },
                          layout: { duration: listDuration / 1000, ease: EASE_ENTER },
                        }
                  }
                >
                  <div
                    className={cn(
                      'group relative flex items-center rounded-xl transition-colors',
                      current ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_IDLE
                    )}
                    data-test="session-row"
                    data-session-id={session.id}
                  >
                    <button
                      type="button"
                      onClick={() => openSession(session.id)}
                      className="flex h-9 min-w-0 flex-1 items-center gap-[9px] rounded-xl pr-3 pl-[9px] text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-foreground/50 focus-visible:ring-inset max-md:h-11 max-md:pr-2"
                      data-test="session-item"
                      data-session-id={session.id}
                      aria-current={current ? 'page' : undefined}
                    >
                      {session.channel === 'wechat' ? (
                        <MessageCircle
                          aria-label="微信会话"
                          data-test="session-im-badge-wechat"
                          className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                        />
                      ) : session.channel === 'qq' ? (
                        <MessageSquare
                          aria-label="QQ 会话"
                          data-test="session-im-badge-qq"
                          className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
                        />
                      ) : null}
                      <TruncatedText className="min-w-0 flex-1" tooltipText={session.title || '（空会话）'}>
                        {session.title || '（空会话）'}
                      </TruncatedText>
                      <time
                        dateTime={session.modified}
                        className="shrink-0 text-[11px] font-normal whitespace-nowrap text-shell-hint tabular-nums transition-opacity duration-150 md:group-hover:opacity-0 md:group-has-[:focus-visible]:opacity-0"
                      >
                        {relativeTime(session.modified)}
                      </time>
                    </button>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          size="icon"
                          variant="ghost"
                          className={cn(
                            'size-7 shrink-0 rounded-lg text-shell-hint hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-foreground/50',
                            'md:pointer-events-none md:absolute md:top-1/2 md:right-1 md:-translate-y-1/2 md:opacity-0 md:transition-opacity md:duration-150',
                            'md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-has-[:focus-visible]:pointer-events-auto md:group-has-[:focus-visible]:opacity-100',
                            'max-md:mr-1 max-md:size-9'
                          )}
                          aria-label={`删除会话：${session.title || '（空会话）'}`}
                          data-test="session-delete"
                          onClick={() => deleteSession(session, index)}
                        >
                          <Trash2 className="size-3.5 max-md:size-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="right">删除会话</TooltipContent>
                    </Tooltip>
                  </div>
                </motion.div>
              )
            })}
          </AnimatePresence>
        </div>
      </div>

      <div className="mt-2 flex shrink-0 items-center gap-1" data-no-drag>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            className={cn(SIDEBAR_ROW, SIDEBAR_ROW_IDLE)}
            aria-label="打开设置"
            aria-haspopup="dialog"
            data-test="settings-button"
            onClick={() => {
              onOpenSettings?.()
              onNavigate?.()
            }}
          >
            <Settings className="size-[18px] shrink-0" />
            <span className="min-w-0 flex-1 truncate">设置</span>
          </button>
        </div>
        <UiBlocksToggle />
        <ThemeToggle />
      </div>
    </nav>
  )
}

// 智能界面开关：关闭后模型不再收到 UI 块说明，已有消息的旧 UI 块隐藏为正文
function UiBlocksToggle() {
  const enabled = useChatStore((s) => s.uiBlocksEnabled)
  const changeUiBlocksEnabled = useChatStore((s) => s.changeUiBlocksEnabled)
  const label = enabled ? '关闭智能界面' : '开启智能界面'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className={cn(SIDEBAR_ICON_BUTTON, enabled ? 'text-foreground' : 'text-muted-foreground opacity-50')}
          aria-label={label}
          aria-pressed={enabled}
          data-test="ui-blocks-toggle"
          onClick={() => {
            // 开关会改变消息行高，属于用户主动的布局跳变：跳过线程 FLIP 弹簧，避免时间线抖动
            skipNextThreadFlip()
            changeUiBlocksEnabled(!enabled)
            toast(enabled ? '智能界面已关闭' : '智能界面已开启')
          }}
        >
          <LayoutDashboard className="size-[18px]" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  )
}

// 黑白主题切换：点击即切到反色主题并落盘（不走 system 跟随）。
function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme()
  const nextTheme = resolvedTheme === 'dark' ? 'light' : 'dark'
  const label = nextTheme === 'dark' ? '切换到深色主题' : '切换到浅色主题'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className={SIDEBAR_ICON_BUTTON}
          aria-label={label}
          data-test="theme-toggle"
          onClick={() => setTheme(nextTheme)}
        >
          <IconSwap id={resolvedTheme}>
            {resolvedTheme === 'dark' ? <Sun className="size-[18px]" /> : <Moon className="size-[18px]" />}
          </IconSwap>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  )
}
