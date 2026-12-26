import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useRef, type ReactNode } from 'react'
import { EASE_ENTER, EASE_EXIT, EASE_SOFT_OUT } from '@/lib/ease'
import { effectiveMs, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { cn } from '@/lib/utils'

// Page and view changes (preset 2j): the outgoing view fades out over 120ms
// and moves 8px away from the direction of travel; the incoming one comes 8px
// from that direction over 240ms on the fast-in curve, opacity in 160ms.
// Its content starts a beat later so the container leads.

export type ViewAxis = 'x' | 'y'

export function ViewTransition({
  viewKey,
  axis = 'x',
  direction = 1,
  className,
  children,
}: {
  viewKey: string
  axis?: ViewAxis
  direction?: number
  className?: string
  children: ReactNode
}) {
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const duration = effectiveMs('page', tokens.page.duration, tokens)
  const opacityMs = effectiveMs('page', 160, tokens)
  const exitMs = effectiveMs('page', 120, tokens)
  const contentDelay = effectiveMs('page', tokens.page.stagger, tokens)
  const offset = tokens.page.offset

  useMotionReplay('page', () => {
    const element = surfaceRef.current
    if (!element) return
    if (reduce) {
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: opacityMs, easing: 'ease-out' })
      return
    }
    const from = axis === 'x' ? `translateX(${direction * offset}px)` : `translateY(${direction * offset}px)`
    element.animate([{ transform: from }, { transform: 'none' }], {
      duration,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    })
    element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: opacityMs, easing: 'ease-out' })
  })

  const variants = reduce
    ? {
        initial: { opacity: 0 },
        animate: { opacity: 1, transition: { duration: opacityMs / 1000, ease: EASE_SOFT_OUT } },
        exit: { opacity: 0, transition: { duration: exitMs / 1000, ease: EASE_EXIT } },
      }
    : {
        initial: (dir: number) => ({
          opacity: 0,
          x: axis === 'x' ? dir * offset : 0,
          y: axis === 'y' ? dir * offset : 0,
        }),
        animate: {
          opacity: 1,
          x: 0,
          y: 0,
          transition: {
            opacity: { duration: opacityMs / 1000, ease: EASE_SOFT_OUT },
            x: { duration: duration / 1000, ease: EASE_ENTER },
            y: { duration: duration / 1000, ease: EASE_ENTER },
          },
        },
        exit: (dir: number) => ({
          opacity: 0,
          x: axis === 'x' ? -dir * offset : 0,
          y: axis === 'y' ? -dir * offset : 0,
          transition: { duration: exitMs / 1000, ease: EASE_EXIT },
        }),
      }

  return (
    <AnimatePresence mode="wait" custom={direction}>
      <motion.div
        key={viewKey}
        ref={surfaceRef}
        custom={direction}
        variants={variants}
        initial="initial"
        animate="animate"
        exit="exit"
        className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}
      >
        <motion.div
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{
            duration: opacityMs / 1000,
            delay: reduce ? 0 : contentDelay / 1000,
            ease: EASE_SOFT_OUT,
          }}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {children}
        </motion.div>
      </motion.div>
    </AnimatePresence>
  )
}
