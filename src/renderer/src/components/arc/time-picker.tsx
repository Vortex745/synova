// Adapted from uiarc.dev/components/time-picker (lucide-react icons + portal menu to avoid modal clipping).
import { Check, ChevronDown, Clock } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion, type Variants } from 'motion/react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { arcMotionTokensV2 as motionTokens } from './motion-tokens'
import styles from './time-picker.module.css'

export interface TimePickerProps {
  label: string
  hideLabel?: boolean
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  description?: string
  placeholder?: string
  minuteStep?: 1 | 5 | 10 | 15 | 30
  format?: '12h' | '24h'
  disabled?: boolean
  className?: string
  'data-test'?: string
}

const pad = (value: number) => String(value).padStart(2, '0')
const toMinutes = (value: string) => {
  const [h = Number.NaN, m = Number.NaN] = value.split(':').map(Number)
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : 0
}
const enter = motionTokens.ease.enter
const standard = motionTokens.ease.standard
const valueFade: Variants = {
  enter: { opacity: 0 },
  center: { opacity: 1, transition: { duration: motionTokens.duration.fast, ease: enter } },
  exit: { opacity: 0, transition: { duration: motionTokens.duration.exit, ease: standard } },
}

const MENU_MAX_HEIGHT = 240
const MENU_GAP = 6

export function TimePicker({
  label,
  hideLabel = false,
  value,
  defaultValue = '09:00',
  onChange,
  description,
  placeholder = '选择时间',
  minuteStep = 5,
  format = '24h',
  disabled = false,
  className,
  'data-test': dataTest,
}: TimePickerProps) {
  const id = useId()
  const labelId = `${id}-label`
  const valueId = `${id}-value`
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const pointerMove = useRef(false)
  const centerOnOpen = useRef(false)
  const [internal, setInternal] = useState(defaultValue)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number; flipUp: boolean } | null>(null)
  const selected = value ?? internal
  const reduce = useReducedMotion()

  const options = useMemo(() => {
    const list: string[] = []
    for (let minutes = 0; minutes < 1440; minutes += minuteStep) {
      const hour = Math.floor(minutes / 60)
      const minute = minutes % 60
      list.push(`${pad(hour)}:${pad(minute)}`)
    }
    if (/^\d{2}:\d{2}$/.test(selected) && !list.includes(selected)) {
      list.push(selected)
      list.sort()
    }
    return list
  }, [minuteStep, selected])

  const display = (raw: string) => {
    const minutes = toMinutes(raw)
    const hour = Math.floor(minutes / 60)
    const minute = minutes % 60
    return format === '24h'
      ? `${pad(hour)}:${pad(minute)}`
      : `${hour % 12 || 12}:${pad(minute)} ${hour < 12 ? 'AM' : 'PM'}`
  }

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom - 12
    const flipUp = spaceBelow < Math.min(MENU_MAX_HEIGHT, 200) && rect.top > spaceBelow
    const width = Math.max(rect.width, 132)
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)
    const top = flipUp ? Math.max(8, rect.top - MENU_GAP) : rect.bottom + MENU_GAP
    setMenuPos({ top, left, width, flipUp })
  }, [])

  useEffect(() => {
    if (!open) return undefined
    const close = (event: PointerEvent) => {
      const target = event.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onResizeOrScroll = () => updateMenuPosition()
    document.addEventListener('pointerdown', close)
    window.addEventListener('resize', onResizeOrScroll)
    window.addEventListener('scroll', onResizeOrScroll, true)
    return () => {
      document.removeEventListener('pointerdown', close)
      window.removeEventListener('resize', onResizeOrScroll)
      window.removeEventListener('scroll', onResizeOrScroll, true)
    }
  }, [open, updateMenuPosition])

  useLayoutEffect(() => {
    if (!open) return
    updateMenuPosition()
  }, [open, updateMenuPosition])

  useLayoutEffect(() => {
    if (!open || activeIndex < 0 || pointerMove.current || !menuPos) return
    const option = optionRefs.current[activeIndex]
    const menu = menuRef.current
    if (!option || !menu) return
    const top = option.offsetTop
    const bottom = top + option.offsetHeight
    if (centerOnOpen.current) {
      centerOnOpen.current = false
      menu.scrollTop = top - (menu.clientHeight - option.offsetHeight) / 2
    } else if (top < menu.scrollTop) {
      menu.scrollTop = top
    } else if (bottom > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = bottom - menu.clientHeight
    }
  }, [activeIndex, open, menuPos])

  const choose = (next: string) => {
    if (value === undefined) setInternal(next)
    onChange?.(next)
    setOpen(false)
  }

  const openMenu = () => {
    const selectedIndex = options.indexOf(selected)
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
    pointerMove.current = false
    centerOnOpen.current = true
    updateMenuPosition()
    setOpen(true)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    pointerMove.current = false
    if (open && (event.key === 'Home' || event.key === 'End')) {
      event.preventDefault()
      setActiveIndex(event.key === 'Home' ? 0 : options.length - 1)
      return
    }
    if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (open && activeIndex >= 0) choose(options[activeIndex]!)
      else openMenu()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        openMenu()
        return
      }
      setActiveIndex((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
    }
  }

  const menu = (
    <AnimatePresence initial={false}>
      {open && menuPos ? (
        <motion.div
          ref={menuRef}
          id={`${id}-listbox`}
          className={styles.menu}
          role="listbox"
          aria-label={`${label}选项`}
          style={{
            top: menuPos.flipUp ? undefined : menuPos.top,
            bottom: menuPos.flipUp ? window.innerHeight - menuPos.top : undefined,
            left: menuPos.left,
            width: menuPos.width,
            transformOrigin: menuPos.flipUp ? 'bottom center' : 'top center',
          }}
          initial={reduce ? { opacity: 0 } : { opacity: 0, y: menuPos.flipUp ? 6 : -6, scale: 0.97 }}
          animate={{
            opacity: 1,
            y: 0,
            scale: 1,
            transition: reduce
              ? { duration: 0 }
              : { ...motionTokens.spring.snappy, opacity: { duration: motionTokens.duration.fast, ease: enter } },
          }}
          exit={{
            opacity: 0,
            ...(reduce ? {} : { y: menuPos.flipUp ? 4 : -4, scale: 0.98 }),
            transition: { duration: reduce ? 0 : motionTokens.duration.instant, ease: standard },
          }}
        >
          {options.map((option, index) => (
            <button
              ref={(node) => {
                optionRefs.current[index] = node
              }}
              id={`${id}-option-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              aria-selected={option === selected}
              data-active={activeIndex === index || undefined}
              className={styles.option}
              key={option}
              onPointerMove={(event) => {
                if (event.pointerType !== 'touch' && activeIndex !== index) {
                  pointerMove.current = true
                  setActiveIndex(index)
                }
              }}
              onClick={() => choose(option)}
            >
              <span>{display(option)}</span>
              {option === selected ? <Check className={styles.checkIcon} aria-hidden="true" /> : null}
            </button>
          ))}
        </motion.div>
      ) : null}
    </AnimatePresence>
  )

  return (
    <div ref={rootRef} className={cn(styles.field, className)}>
      <span id={labelId} className={hideLabel ? styles.srOnly : styles.label}>
        {label}
      </span>
      <div className={styles.anchor}>
        <button
          ref={triggerRef}
          type="button"
          data-test={dataTest}
          className={styles.trigger}
          disabled={disabled}
          aria-labelledby={`${labelId} ${valueId}`}
          role="combobox"
          aria-activedescendant={open ? `${id}-option-${activeIndex}` : undefined}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={`${id}-listbox`}
          onClick={() => (open ? setOpen(false) : openMenu())}
          onKeyDown={onKeyDown}
        >
          <Clock className={styles.leadingIcon} aria-hidden="true" />
          <span id={valueId} className={styles.srOnly}>
            {selected ? display(selected) : placeholder}
          </span>
          <span className={styles.valueText} aria-hidden="true">
            <AnimatePresence initial={false}>
              <motion.span
                key={selected || 'placeholder'}
                className={selected ? styles.value : styles.placeholder}
                variants={reduce ? undefined : valueFade}
                initial="enter"
                animate="center"
                exit="exit"
              >
                {selected ? display(selected) : placeholder}
              </motion.span>
            </AnimatePresence>
          </span>
          <ChevronDown className={styles.chevron} aria-hidden="true" />
        </button>
      </div>
      {description ? <span className={styles.description}>{description}</span> : null}
      {typeof document !== 'undefined' ? createPortal(menu, document.body) : menu}
    </div>
  )
}
