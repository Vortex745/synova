import { autoUpdate, computePosition, flip, offset as offsetMiddleware, shift, type Placement } from '@floating-ui/dom'
import { Puzzle } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { menuStart, originFor, Portal } from '@/components/motion/overlay'
import { EASE_EXIT } from '@/lib/ease'
import { useEdgeFade } from '@/lib/hooks/use-edge-fade'
import { effectiveMs, menuEase, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { PresenceGate } from '@/lib/presence-gate'
import { cn } from '@/lib/utils'
import type { SkillCardView } from '../../../../shared/protocol.ts'
import { slashItemElementId } from './skill-slash'

export interface SkillSlashMenuProps {
  open: boolean
  anchorRect: DOMRect | null
  skills: SkillCardView[]
  hasAnySkills: boolean
  activeIndex: number
  menuId: string
  menuRef: React.RefObject<HTMLDivElement | null>
  onActiveIndexChange: (index: number) => void
  onSelect: (skill: SkillCardView) => void
}

interface MenuFloatingState {
  style?: { position: 'fixed'; left: number; top: number }
  placement: Placement | null
}

export function SkillSlashMenu({
  open,
  anchorRect,
  skills,
  hasAnySkills,
  activeIndex,
  menuId,
  menuRef,
  onActiveIndexChange,
  onSelect,
}: SkillSlashMenuProps) {
  const [floating, setFloating] = useState<MenuFloatingState>({ style: undefined, placement: null })
  const anchorRectRef = useRef<DOMRect | null>(null)
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const [nonce, setNonce] = useState(0)
  useMotionReplay('menu', () => setNonce((value) => value + 1))

  const fade = useEdgeFade<HTMLDivElement>('y', [open, skills.length])

  useEffect(() => {
    anchorRectRef.current = anchorRect
    const panel = menuRef.current
    if (!open || !anchorRect || !panel) return

    const virtualAnchor = {
      getBoundingClientRect: () => anchorRectRef.current ?? anchorRect,
    }
    let alive = true
    const update = (): void => {
      void computePosition(virtualAnchor, panel, {
        strategy: 'fixed',
        placement: 'top-start',
        middleware: [offsetMiddleware(6), flip({ padding: 8 }), shift({ padding: 8 })],
      }).then(({ x, y, placement }) => {
        if (!alive) return
        setFloating({
          style: { position: 'fixed', left: x, top: y },
          placement,
        })
      })
    }
    update()
    const stop = autoUpdate(virtualAnchor, panel, update)
    return () => {
      alive = false
      stop()
    }
  }, [open, anchorRect, skills.length, menuRef])

  useEffect(() => {
    if (!open) return
    const activeSkill = skills[activeIndex]
    if (!activeSkill) return
    const el = document.getElementById(slashItemElementId(menuId, activeSkill.name))
    el?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, skills, menuId])

  const enterMs = effectiveMs('menu', tokens.menu.duration, tokens)
  const opacityMs = effectiveMs('menu', 170, tokens)
  const exitMs = effectiveMs('menu', 150, tokens)
  const start = menuStart(floating.placement, tokens.menu.offset, tokens.menu.squash, 0.96)
  const origin = originFor(floating.placement)
  const enterEase = menuEase('menu', tokens)
  const emptyText = hasAnySkills ? '未找到匹配技能' : '暂无可用技能'

  return (
    <Portal>
      <AnimatePresence>
        {open ? (
          <PresenceGate key="skill-slash-menu">
            {({ gate, isPresent }) => (
              <motion.div
                key={`skill-slash-menu-${nonce}`}
                {...gate}
                ref={menuRef}
                id={menuId}
                role="listbox"
                aria-label="技能列表"
                data-test="skill-slash-menu"
                data-state={isPresent ? 'open' : 'closed'}
                style={{ ...gate.style, ...floating.style, transformOrigin: origin }}
                initial={reduce ? { opacity: 0 } : { opacity: 0, ...start }}
                animate={reduce ? { opacity: 1 } : { opacity: 1, x: 0, y: 0, scaleX: 1, scaleY: 1 }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: exitMs / 1000, ease: 'easeIn' } }
                    : {
                        opacity: 0,
                        x: start.x * 0.5,
                        y: start.y * 0.5,
                        scaleX: 0.98,
                        scaleY: 0.95,
                        transition: { duration: exitMs / 1000, ease: EASE_EXIT },
                      }
                }
                transition={{
                  x: { duration: enterMs / 1000, ease: enterEase },
                  y: { duration: enterMs / 1000, ease: enterEase },
                  scaleX: { duration: enterMs / 1000, ease: enterEase },
                  scaleY: { duration: enterMs / 1000, ease: enterEase },
                  opacity: { duration: opacityMs / 1000, ease: 'easeOut' },
                }}
                className="fixed z-50 w-80 max-w-[calc(100vw-1rem)] rounded-xl border border-border-strong bg-card p-1 shadow-lg outline-none"
              >
                <div ref={fade.ref} style={fade.style} className="scrollbar-hide max-h-64 overflow-y-auto">
                  {skills.length === 0 ? (
                    <div className="px-2.5 py-2 text-xs text-muted-foreground">{emptyText}</div>
                  ) : (
                    skills.map((skill, index) => {
                      const active = index === activeIndex
                      return (
                        <div
                          key={skill.id}
                          id={slashItemElementId(menuId, skill.name)}
                          role="option"
                          aria-selected={active}
                          data-test={`skill-slash-item-${skill.name}`}
                          onMouseEnter={() => onActiveIndexChange(index)}
                          onMouseDown={(event) => {
                            event.preventDefault()
                            onSelect(skill)
                          }}
                          className={cn(
                            'flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors select-none',
                            active ? 'bg-foreground/8 text-foreground' : 'text-foreground hover:bg-foreground/5'
                          )}
                        >
                          <Puzzle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--skill-chip-fg)]" />
                          <span className="max-w-36 shrink-0 truncate text-xs font-medium text-foreground">
                            {skill.name}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                            {skill.description}
                          </span>
                        </div>
                      )
                    })
                  )}
                </div>
              </motion.div>
            )}
          </PresenceGate>
        ) : null}
      </AnimatePresence>
    </Portal>
  )
}
