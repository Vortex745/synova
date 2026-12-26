import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  Brain,
  Cpu,
  LoaderCircle,
  MessageSquare,
  Plug,
  Puzzle,
  SlidersHorizontal,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { SIDEBAR_ROW, SIDEBAR_ROW_CURRENT, SIDEBAR_ROW_IDLE } from '@/components/layout/row'
import { MemoryCard } from '@/components/memory/memory-card'
import { GeneralPanel } from '@/components/settings/general-panel'
import { ImPanel } from '@/components/settings/im-panel'
import { McpPanel } from '@/components/settings/mcp-panel'
import { ModelsPanel } from '@/components/settings/models-panel'
import { PersonalizationPanel } from '@/components/settings/personalization-panel'
import { SkillsPanel } from '@/components/settings/skills-panel'
import { Button } from '@/components/motion/button/base'
import { EASE_EXIT } from '@/lib/ease'
import { useFocusTrap } from '@/lib/hooks/use-focus-trap'
import { effectiveMs, panelSpringSpec, springEase, useMotionTokens } from '@/lib/motion-tokens'
import { PresenceGate } from '@/lib/presence-gate'
import { useRecede } from '@/lib/recede'
import { useScrollLock } from '@/lib/scroll-lock'
import { cn } from '@/lib/utils'
import { useMemoryStore } from '@/stores/memory-store'

export type SettingsTab = 'memory' | 'general' | 'models' | 'personalization' | 'im' | 'mcp' | 'skills'

interface SettingsNavItem {
  id: SettingsTab
  label: string
  icon: LucideIcon
}

const SETTINGS_NAV: SettingsNavItem[] = [
  { id: 'memory', label: '长期记忆', icon: Brain },
  { id: 'general', label: '通用', icon: SlidersHorizontal },
  { id: 'models', label: '模型', icon: Cpu },
  { id: 'personalization', label: '个性化', icon: Sparkles },
  { id: 'im', label: 'IM 入口', icon: MessageSquare },
  { id: 'mcp', label: 'MCP', icon: Plug },
  { id: 'skills', label: 'Skills', icon: Puzzle },
]

export function SettingsWindow({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [activeTab, setActiveTab] = useState<SettingsTab>('memory')
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})
  const panelRef = useRef<HTMLDivElement | null>(null)
  const titleId = useId()
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const summarizing = useMemoryStore((s) => s.status === 'summarizing')
  const setSettingsVisible = useMemoryStore((s) => s.setSettingsVisible)

  useEffect(() => {
    setSettingsVisible(open)
  }, [open, setSettingsVisible])

  useFocusTrap(open, panelRef, { onEscape: onClose })
  useScrollLock(open)
  useRecede(open)

  const activeItem = SETTINGS_NAV.find((item) => item.id === activeTab) ?? SETTINGS_NAV[0]
  const panelDuration = effectiveMs('panel', tokens.panel.duration, tokens)
  const panelEase = springEase(panelSpringSpec(tokens.panel.damping, panelDuration))
  const panelOpacity = effectiveMs('panel', 80, tokens)
  const panelExit = effectiveMs('panel', 150, tokens)
  const enterY = reduce ? 0 : 8
  const enterScale = reduce ? 1 : tokens.panel.scale

  const onTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = SETTINGS_NAV.findIndex((item) => item.id === activeTab)
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % SETTINGS_NAV.length
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft')
      nextIndex = (currentIndex - 1 + SETTINGS_NAV.length) % SETTINGS_NAV.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = SETTINGS_NAV.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const next = SETTINGS_NAV[nextIndex]
    setActiveTab(next.id)
    tabRefs.current[next.id]?.focus({ preventScroll: true })
  }

  return (
    <AnimatePresence initial={false}>
      {open ? (
        <PresenceGate key="settings-backdrop">
          {({ gate }) => (
            <motion.button
              type="button"
              aria-label="关闭设置"
              tabIndex={-1}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, transition: { duration: panelExit / 1000, ease: EASE_EXIT } }}
              transition={{ duration: panelOpacity / 1000, ease: 'easeOut' }}
              {...gate}
              onClick={onClose}
              className="pointer-events-auto fixed inset-0 z-[80] bg-background/10 [backdrop-filter:blur(10px)_saturate(140%)] [-webkit-backdrop-filter:blur(10px)_saturate(140%)]"
            />
          )}
        </PresenceGate>
      ) : null}

      {open ? (
        <PresenceGate key="settings-panel-layer">
          {({ isPresent, gate }) => (
            <div
              inert={!isPresent}
              className="pointer-events-none fixed inset-0 z-[80] flex items-center justify-center p-6 max-md:p-2.5"
            >
              <motion.div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                tabIndex={-1}
                data-test="settings-window"
                initial={reduce ? { opacity: 0 } : { opacity: 0, y: enterY, scale: enterScale }}
                animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: panelExit / 1000, ease: EASE_EXIT } }
                    : {
                        opacity: 0,
                        y: enterY * 0.5,
                        scale: 0.98,
                        transition: { duration: panelExit / 1000, ease: EASE_EXIT },
                      }
                }
                transition={
                  reduce
                    ? { duration: panelOpacity / 1000, ease: 'easeOut' }
                    : {
                        opacity: { duration: panelOpacity / 1000, ease: 'easeOut' },
                        y: { duration: panelDuration / 1000, ease: panelEase },
                        scale: { duration: panelDuration / 1000, ease: panelEase },
                      }
                }
                {...gate}
                style={{ ...gate.style, transformOrigin: 'center' }}
                className="settings-dialog pointer-events-auto relative flex overflow-hidden shadow-2xl outline-none max-md:flex-col"
              >
                <nav
                  aria-label="设置导航"
                  className="flex w-56 shrink-0 flex-col bg-shell-ground px-3 pt-6 pb-4 max-md:w-full max-md:border-b max-md:border-shell-line max-md:px-2 max-md:pt-2 max-md:pb-2.5"
                >
                  <div className="mb-4 flex h-8 shrink-0 items-center px-2.5 max-md:mb-2 max-md:h-11 max-md:px-2.5">
                    <h2 id={titleId} className="font-display text-base font-semibold tracking-tight text-foreground">
                      设置
                    </h2>
                  </div>
                  <div
                    role="tablist"
                    aria-label="设置分类"
                    onKeyDown={onTabListKeyDown}
                    className="scrollbar-hide flex flex-col gap-1 max-md:w-full max-md:flex-row max-md:justify-start max-md:gap-1 max-md:overflow-x-auto"
                  >
                    {SETTINGS_NAV.map((item) => {
                      const selected = item.id === activeTab
                      const Icon = item.icon
                      return (
                        <button
                          key={item.id}
                          ref={(el) => {
                            tabRefs.current[item.id] = el
                          }}
                          type="button"
                          role="tab"
                          id={`settings-tab-${item.id}`}
                          aria-selected={selected}
                          aria-controls={selected ? `settings-panel-${item.id}` : undefined}
                          tabIndex={selected ? 0 : -1}
                          data-test={`settings-tab-${item.id}`}
                          onClick={() => setActiveTab(item.id)}
                          className={cn(
                            SIDEBAR_ROW,
                            selected ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_IDLE,
                            'max-md:w-auto max-md:shrink-0 max-md:gap-1.5 max-md:px-2'
                          )}
                        >
                          {item.id === 'memory' && summarizing ? (
                            <LoaderCircle className="size-[18px] shrink-0 animate-spin" />
                          ) : (
                            <Icon className="size-[18px] shrink-0" />
                          )}
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </button>
                      )
                    })}
                  </div>
                </nav>

                <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-shell-page">
                  <header className="flex h-20 shrink-0 items-center px-8 max-md:h-14 max-md:px-5">
                    <h3 className="min-w-0 flex-1 truncate font-display text-xl font-semibold tracking-tight text-foreground">
                      {activeItem.label}
                    </h3>
                  </header>
                  <div className="memory-scroll min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto overscroll-contain px-8 pb-8 max-md:px-5 max-md:pb-5">
                    <div
                      role="tabpanel"
                      id={`settings-panel-${activeItem.id}`}
                      aria-labelledby={`settings-tab-${activeItem.id}`}
                      data-test={`settings-panel-${activeItem.id}`}
                      className="h-full"
                    >
                      {activeItem.id === 'memory' ? (
                        <MemoryCard />
                      ) : activeItem.id === 'general' ? (
                        <GeneralPanel />
                      ) : activeItem.id === 'models' ? (
                        <ModelsPanel />
                      ) : activeItem.id === 'personalization' ? (
                        <PersonalizationPanel />
                      ) : activeItem.id === 'im' ? (
                        <ImPanel />
                      ) : activeItem.id === 'mcp' ? (
                        <McpPanel />
                      ) : (
                        <SkillsPanel />
                      )}
                    </div>
                  </div>
                </div>

                <Button
                  size="icon"
                  variant="ghost"
                  className="absolute top-6 right-6 z-10 size-8 rounded-xl text-shell-row hover:bg-card hover:text-foreground max-md:top-2 max-md:right-3 max-md:size-11"
                  aria-label="关闭设置"
                  data-test="settings-close"
                  onClick={onClose}
                >
                  <X className="size-4" />
                </Button>
              </motion.div>
            </div>
          )}
        </PresenceGate>
      ) : null}
    </AnimatePresence>
  )
}
