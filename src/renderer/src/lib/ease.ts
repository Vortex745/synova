export const EASE_OUT = [0.16, 1, 0.3, 1] as const
/** Accelerating curve for things that fall (a dropped ball, a toppled block). Not for UI entrances. */
export const EASE_IN = [0.55, 0, 1, 0.45] as const
export const EASE_IN_OUT = [0.77, 0, 0.175, 1] as const
export const EASE_DRAWER = [0.32, 0.72, 0, 1] as const

/** Fast-in, slow-out entrance curve shared by every non-bouncy entrance. */
export const EASE_ENTER = [0.22, 1, 0.36, 1] as const
/** Shorter exit curve, no bounce. */
export const EASE_EXIT = [0.4, 0, 1, 1] as const
/** Content receding behind an overlay: scale and blur together, no bounce. */
export const EASE_RECEDE = [0.2, 0.9, 0.1, 1] as const
/** CSS `ease` and `ease-out` as tuples for Motion transitions. */
export const EASE_STANDARD = [0.25, 0.1, 0.25, 1] as const
export const EASE_SOFT_OUT = [0, 0, 0.58, 1] as const

/** CSS string form of EASE_OUT for inline style transitions. */
export const EASE_OUT_CSS = 'cubic-bezier(0.16, 1, 0.3, 1)'
export const EASE_ENTER_CSS = 'cubic-bezier(0.22, 1, 0.36, 1)'
export const EASE_EXIT_CSS = 'cubic-bezier(0.4, 0, 1, 1)'
export const EASE_RECEDE_CSS = 'cubic-bezier(0.2, 0.9, 0.1, 1)'

/** Press feedback on buttons and other tappable surfaces. */
export const SPRING_PRESS = {
  type: 'spring',
  stiffness: 500,
  damping: 30,
  mass: 0.6,
} as const

/** Content swaps - label/icon slots trading places inside a control. */
export const SPRING_SWAP = {
  type: 'spring',
  stiffness: 460,
  damping: 30,
  mass: 0.55,
} as const

/** Overlay panel entrances - modals and sheets summoned by pointer. */
export const SPRING_PANEL = {
  type: 'spring',
  stiffness: 420,
  damping: 40,
  mass: 0.5,
} as const

/** Shared-layout glides - pills, indicators and panels morphing between positions. */
export const SPRING_LAYOUT = {
  type: 'spring',
  stiffness: 360,
  damping: 32,
  mass: 0.6,
} as const

/** Cursor-follow physics for decorative mouse tracking (magnetic, tilt, dock). */
export const SPRING_MOUSE = {
  stiffness: 200,
  damping: 15,
  mass: 0.3,
} as const

/** Dragged handles and fills (sliders) - critically damped `useSpring` config,
 * so the value follows the pointer butterily and never rebounds off an end. */
export const SPRING_GLIDE = {
  stiffness: 700,
  damping: 50,
  mass: 0.5,
} as const

/** Shared-surface morphs: a trigger growing into its panel and back on one
 * weighted spring, so opening and closing travel the same path. */
export const SPRING_MORPH = {
  type: 'spring',
  duration: 0.5,
  bounce: 0.22,
} as const
