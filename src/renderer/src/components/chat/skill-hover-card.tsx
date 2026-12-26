import { LoaderCircle, Puzzle } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Markdown } from '@/components/chat/markdown'
import { originFor, Portal, towardOffset, useFloating } from '@/components/motion/overlay'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { useEdgeFade } from '@/lib/hooks/use-edge-fade'
import { effectiveMs, useMotionTokens } from '@/lib/motion-tokens'
import { PresenceGate } from '@/lib/presence-gate'
import type { SkillCardView, SkillDetailView } from '../../../../shared/protocol.ts'

const OPEN_DELAY_MS = 150
const CLOSE_DELAY_MS = 200

interface HoveredChip {
  id: string
  name: string
}

export interface SkillHoverCardProps {
  containerRef: RefObject<HTMLElement | null>
  skills: SkillCardView[]
  loadDetailCached: (id: string) => Promise<SkillDetailView>
  closeSignal: number
}

export function SkillHoverCard({ containerRef, skills, loadDetailCached, closeSignal }: SkillHoverCardProps) {
  const chipElRef = useRef<HTMLElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeRef = useRef<HoveredChip | null>(null)
  const requestIdRef = useRef(0)

  const [open, setOpen] = useState(false)
  const [openedAtCloseSignal, setOpenedAtCloseSignal] = useState(closeSignal)
  const [hovered, setHovered] = useState<HoveredChip | null>(null)
  const [detailState, setDetailState] = useState<{
    id: string
    detail?: SkillDetailView
    error?: string
  } | null>(null)

  const visible = open && closeSignal === openedAtCloseSignal
  const visibleRef = useRef(visible)
  const floating = useFloating(visible, chipElRef, panelRef, { side: 'top', align: 'start', sideOffset: 8 })
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
  }, [])

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    clearOpenTimer()
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      activeRef.current = null
      chipElRef.current = null
      setOpen(false)
    }, CLOSE_DELAY_MS)
  }, [clearOpenTimer, clearCloseTimer])

  const closeSignalRef = useRef(closeSignal)
  useEffect(() => {
    visibleRef.current = visible
  }, [visible])

  useEffect(() => {
    closeSignalRef.current = closeSignal
    clearOpenTimer()
    clearCloseTimer()
    activeRef.current = null
    chipElRef.current = null
  }, [closeSignal, clearOpenTimer, clearCloseTimer])

  useEffect(
    () => () => {
      clearOpenTimer()
      clearCloseTimer()
    },
    [clearOpenTimer, clearCloseTimer]
  )

  const showChip = useCallback(
    (chip: HTMLElement, immediate: boolean) => {
      const id = chip.dataset.skillId
      const name = chip.dataset.skillName
      if (!id || !name) return
      clearCloseTimer()
      const sameChip = chipElRef.current === chip && activeRef.current?.id === id
      if (sameChip && visibleRef.current) return

      const apply = () => {
        chipElRef.current = chip
        activeRef.current = { id, name }
        setOpenedAtCloseSignal(closeSignalRef.current)
        setHovered({ id, name })
        setOpen(true)
      }

      clearOpenTimer()
      if (immediate) {
        apply()
        return
      }
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null
        if (!chip.isConnected) return
        apply()
      }, OPEN_DELAY_MS)
    },
    [clearCloseTimer, clearOpenTimer]
  )

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const chipFrom = (target: EventTarget | null): HTMLElement | null => {
      if (!(target instanceof Node)) return null
      const el = target instanceof HTMLElement ? target : target.parentElement
      const chip = el?.closest<HTMLElement>('[data-skill-chip="true"]') ?? null
      return chip && container.contains(chip) ? chip : null
    }

    const insideNode = (parent: HTMLElement | null, target: EventTarget | null): boolean =>
      Boolean(parent && target instanceof Node && parent.contains(target))

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const chip = chipFrom(event.target)
      if (!chip) return
      if (insideNode(chip, event.relatedTarget)) return
      showChip(chip, false)
    }

    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const chip = chipFrom(event.target)
      if (!chip) return
      if (insideNode(chip, event.relatedTarget) || insideNode(panelRef.current, event.relatedTarget)) return
      scheduleClose()
    }

    const onFocusIn = (event: FocusEvent) => {
      const chip = chipFrom(event.target)
      if (!chip) return
      let focusVisible = true
      try {
        focusVisible = chip.matches(':focus-visible')
      } catch {
        focusVisible = true
      }
      if (!focusVisible) return
      showChip(chip, true)
    }

    const onFocusOut = (event: FocusEvent) => {
      const chip = chipFrom(event.target)
      if (!chip) return
      if (insideNode(chip, event.relatedTarget) || insideNode(panelRef.current, event.relatedTarget)) return
      scheduleClose()
    }

    container.addEventListener('pointerover', onPointerOver)
    container.addEventListener('pointerout', onPointerOut)
    container.addEventListener('focusin', onFocusIn)
    container.addEventListener('focusout', onFocusOut)
    return () => {
      container.removeEventListener('pointerover', onPointerOver)
      container.removeEventListener('pointerout', onPointerOut)
      container.removeEventListener('focusin', onFocusIn)
      container.removeEventListener('focusout', onFocusOut)
    }
  }, [containerRef, showChip, scheduleClose])

  const matchedSkill = hovered
    ? (skills.find((item) => item.id === hovered.id) ?? skills.find((item) => item.name === hovered.name))
    : undefined
  const detailSkillId = matchedSkill?.id ?? hovered?.id ?? null
  const currentDetailState = detailState?.id === detailSkillId ? detailState : null
  const detail = currentDetailState?.detail ?? null
  const detailError = currentDetailState?.error ?? null
  const detailLoading = visible && Boolean(detailSkillId) && currentDetailState === null
  const fade = useEdgeFade<HTMLDivElement>('y', [visible, detail?.id, detail?.content.length])

  useEffect(() => {
    if (!visible || !detailSkillId) return
    const reqId = (requestIdRef.current += 1)
    let alive = true
    loadDetailCached(detailSkillId)
      .then((loaded) => {
        if (!alive || requestIdRef.current !== reqId) return
        setDetailState({ id: detailSkillId, detail: loaded })
      })
      .catch(() => {
        if (!alive || requestIdRef.current !== reqId) return
        setDetailState({ id: detailSkillId, error: '暂无法读取技能正文，文件可能已被移除。' })
      })
    return () => {
      alive = false
    }
  }, [visible, detailSkillId, loadDetailCached])

  const displayName = matchedSkill?.name ?? hovered?.name ?? ''
  const displayDescription = matchedSkill?.description ?? '该技能信息暂不可用。'

  const enterMs = effectiveMs('tooltip', tokens.tooltip.duration, tokens)
  const opacityMs = effectiveMs('tooltip', 100, tokens)
  const exitMs = effectiveMs('tooltip', 120, tokens)
  const offset = towardOffset(floating.placement, tokens.tooltip.offset)
  const origin = originFor(floating.placement)

  return (
    <Portal>
      <AnimatePresence>
        {visible && hovered ? (
          <PresenceGate key="skill-hover-card">
            {({ gate, isPresent }) => (
              <motion.div
                {...gate}
                ref={panelRef}
                role="dialog"
                aria-label={`${displayName} 技能详情`}
                data-test="skill-hover-card"
                data-state={isPresent ? 'open' : 'closed'}
                style={{ ...gate.style, ...floating.style, transformOrigin: origin }}
                onPointerEnter={clearCloseTimer}
                onPointerLeave={(event) => {
                  if (event.pointerType === 'touch') return
                  scheduleClose()
                }}
                initial={reduce ? { opacity: 0 } : { opacity: 0, x: offset.x, y: offset.y, scale: 0.97 }}
                animate={reduce ? { opacity: 1 } : { opacity: 1, x: 0, y: 0, scale: 1 }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: exitMs / 1000, ease: 'easeIn' } }
                    : {
                        opacity: 0,
                        x: offset.x * 0.5,
                        y: offset.y * 0.5,
                        scale: 0.98,
                        transition: { duration: exitMs / 1000, ease: EASE_EXIT },
                      }
                }
                transition={{
                  x: { duration: enterMs / 1000, ease: EASE_ENTER },
                  y: { duration: enterMs / 1000, ease: EASE_ENTER },
                  scale: { duration: enterMs / 1000, ease: EASE_ENTER },
                  opacity: { duration: opacityMs / 1000, ease: 'easeOut' },
                }}
                className="fixed z-50 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-border-strong bg-popover/95 p-3 shadow-xl backdrop-blur-xl outline-none"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Puzzle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--skill-chip-fg)]" />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{displayName}</span>
                </div>

                <p className="mt-1.5 text-xs wrap-anywhere text-muted-foreground">{displayDescription}</p>

                <div className="my-2.5 h-px bg-border" aria-hidden="true" />

                {detailLoading ? (
                  <div className="flex items-center justify-center py-4 text-muted-foreground">
                    <LoaderCircle className="size-4 animate-spin" aria-label="加载中" />
                  </div>
                ) : detailError ? (
                  <p className="text-xs wrap-anywhere text-muted-foreground">{detailError}</p>
                ) : detail ? (
                  <div ref={fade.ref} style={fade.style} className="scrollbar-hide max-h-60 overflow-y-auto">
                    <Markdown content={detail.content} dense />
                  </div>
                ) : null}
              </motion.div>
            )}
          </PresenceGate>
        ) : null}
      </AnimatePresence>
    </Portal>
  )
}
