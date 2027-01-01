// Adapted from uiarc.dev/components/animated-counter (RollingDigit + digitPresence).
import { useEffect, useRef } from 'react'
import {
  animate,
  motion,
  useMotionValue,
  useTransform,
  type MotionValue,
  type Transition,
  type Variants,
} from 'motion/react'
import { arcMotionTokens } from './motion-tokens'
import styles from './rolling-digit.module.css'

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
const reveal = arcMotionTokens.spring.smooth

function Glyph({ position, digit, base }: { position: MotionValue<number>; digit: number; base: number }) {
  const offset = useTransform(position, (current) => ((((digit - current) % base) + base * 1.5) % base) - base / 2)
  const y = useTransform(offset, (current) => `${current}em`)
  const opacity = useTransform(offset, (current) => {
    const distance = Math.abs(current)
    return distance >= 1 ? 0 : 1 - distance * distance
  })
  return (
    <motion.span className={styles.glyph} aria-hidden="true" style={{ y, opacity }}>
      {digit}
    </motion.span>
  )
}

export const digitPresence: Variants = {
  enter: { width: 0, opacity: 0 },
  center: { width: 'auto', opacity: 1, transition: arcMotionTokens.spring.morph },
  exit: { width: 0, opacity: 0, transition: arcMotionTokens.spring.morph },
}

type Wheel = { digit: number; target: number; revealed: boolean }

export interface RollingDigitProps {
  digit: number
  direction: number
  reduced: boolean
  base?: number
  armed?: boolean
  delay?: number
  transition?: Transition
}

function turn(
  position: MotionValue<number>,
  state: Wheel,
  { digit, direction, reduced, base = 10, delay = 0, transition }: RollingDigitProps
) {
  if (state.digit === digit) {
    if (reduced && (position.isAnimating() || position.get() !== state.target)) position.jump(state.target)
    state.revealed = true
    return
  }
  state.target +=
    direction < 0 && state.revealed ? -((state.digit - digit + base) % base) : (digit - state.digit + base) % base
  state.digit = digit
  if (reduced) position.jump(state.target)
  else
    animate(
      position,
      state.target,
      state.revealed ? (transition ?? arcMotionTokens.spring.smooth) : { ...reveal, delay }
    )
  state.revealed = true
}

export function RollingDigit({
  digit,
  direction,
  reduced,
  base = 10,
  armed = false,
  delay = 0,
  transition,
}: RollingDigitProps) {
  const position = useMotionValue(armed ? 0 : digit)
  const wheel = useRef<Wheel>({ digit: armed ? 0 : digit, target: armed ? 0 : digit, revealed: !armed })
  useEffect(() => {
    if (!armed) turn(position, wheel.current, { digit, direction, reduced, base, delay, transition })
  }, [armed, base, delay, digit, direction, position, reduced, transition])
  return (
    <>
      <span className={styles.sizer}>{digit}</span>
      {DIGITS.slice(0, base).map((item) => (
        <Glyph key={item} position={position} digit={item} base={base} />
      ))}
    </>
  )
}
