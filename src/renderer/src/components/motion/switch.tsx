"use client";
// beui.dev/components/motion/switch

import { animate, motion, MotionConfig, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// Heavy, deliberate thumb - high mass keeps the travel weighty without wobble.
const THUMB_SPRING = { type: "spring", stiffness: 800, damping: 80, mass: 4 } as const;

export type SwitchSize = "sm" | "md";

const SIZE_CONFIG: Record<
  SwitchSize,
  {
    track: string;
    thumbHeight: string;
    restWidth: number;
    pressWidth: number;
  }
> = {
  sm: {
    track: "h-5 w-9 p-0.5",
    thumbHeight: "h-4",
    restWidth: 16,
    pressWidth: 20,
  },
  md: {
    track: "h-7 w-12 p-1",
    thumbHeight: "h-5",
    restWidth: 20,
    pressWidth: 24,
  },
};

export interface SwitchProps {
  /** Optional explicit element id (useful when paired with an external <label htmlFor>). */
  id?: string;
  /** Whether the switch is on. */
  checked: boolean;
  /** Called with the new state when the switch is toggled. */
  onCheckedChange: (checked: boolean) => void;
  /** Dims the switch and stops it from toggling. */
  disabled?: boolean;
  /** Visible text beside the switch, also its accessible name. */
  label?: string;
  /** Accessible name when there is no visible `label`. */
  ariaLabel?: string;
  /** Standard JSX alias for `ariaLabel`. */
  "aria-label"?: string;
  /** Test selector forwarded to the underlying switch button. */
  "data-test"?: string;
  /** Visual scale. Default "md" matches upstream beUI; "sm" fits compact cards and settings rows. */
  size?: SwitchSize;
  /** Classes merged onto the root element. */
  className?: string;
}

export function Switch({
  id,
  checked,
  onCheckedChange,
  disabled = false,
  label,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  "data-test": dataTest,
  size = "md",
  className,
}: SwitchProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const thumbRef = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const [isPressed, setIsPressed] = useState(false);

  // Disabled shake feedback when pressed.
  useEffect(() => {
    if (!thumbRef.current || reduce) return;
    if (disabled && isPressed) {
      animate(
        thumbRef.current,
        { x: [0, -2, 2, -1, 0] },
        { delay: 0.2, duration: 0.6 },
      );
    }
  }, [disabled, isPressed, reduce]);

  const squish = !disabled && isPressed && !reduce;
  const cfg = SIZE_CONFIG[size];
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel;

  const button = (
    <motion.button
      id={controlId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={resolvedAriaLabel}
      disabled={disabled}
      data-test={dataTest}
      data-state={checked ? "checked" : "unchecked"}
      onClick={() => {
        if (disabled) return;
        onCheckedChange(!checked);
      }}
      onPointerDown={() => setIsPressed(true)}
      onPointerUp={() => setIsPressed(false)}
      onPointerLeave={() => setIsPressed(false)}
      onPointerCancel={() => setIsPressed(false)}
      initial={false}
      className={cn(
        "group peer inline-flex shrink-0 cursor-pointer items-center rounded-full outline-none transition-colors duration-200",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-shell-page",
        "disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none",
        cfg.track,
        checked
          ? "justify-end bg-primary"
          : "justify-start bg-foreground/15 dark:bg-foreground/22",
        !label && className,
      )}
    >
      <motion.div
        ref={thumbRef}
        layout="position"
        aria-hidden="true"
        initial={false}
        animate={{
          width: squish ? cfg.pressWidth : cfg.restWidth,
          scaleY: squish ? 0.94 : 1,
        }}
        transition={
          reduce
            ? { duration: 0 }
            : {
                layout: THUMB_SPRING,
                width: { type: "spring", stiffness: 700, damping: 45 },
                scaleY: { duration: 0.1 },
              }
        }
        className={cn(
          "pointer-events-none block rounded-full shadow-xs",
          cfg.thumbHeight,
          checked
            ? "bg-primary-foreground"
            : "bg-shell-page ring-1 ring-foreground/10 dark:bg-foreground/85 dark:ring-0",
        )}
      />
    </motion.button>
  );

  return (
    <MotionConfig transition={reduce ? { duration: 0 } : THUMB_SPRING}>
      {label ? (
        <span className={cn("inline-flex items-center gap-3", className)}>
          {button}
          <label htmlFor={controlId} className="cursor-pointer text-sm text-foreground">
            {label}
          </label>
        </span>
      ) : (
        button
      )}
    </MotionConfig>
  );
}
