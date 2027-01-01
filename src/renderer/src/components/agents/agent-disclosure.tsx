"use client";

import { motion, type HTMLMotionProps, useReducedMotion } from "motion/react";
import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";
import { holdThreadFlip } from "@/lib/chat-flip";
import { EASE_ENTER, EASE_EXIT } from "@/lib/ease";
import { effectiveMs, useMotionTokens } from "@/lib/motion-tokens";
import { cn } from "@/lib/utils";

export interface AgentDisclosureProps
  extends Omit<HTMLMotionProps<"div">, "animate" | "initial"> {
  open: boolean;
  openHeight?: CSSProperties["height"];
}

/**
 * Shared reveal for collapsible agent content (preset 2g): the height grows
 * from 0 to its content over 280ms on the fast-in curve so everything below
 * moves with it on the same curve and time; the content fades in and slides
 * 6px down starting 40ms in. Collapsing takes 200ms on ease-in with the
 * content fading out first. Reduced motion changes layout at once and only
 * fades the content.
 */
export function AgentDisclosure({
  open,
  openHeight = "auto",
  className,
  style,
  children,
  ...props
}: AgentDisclosureProps) {
  const reduce = useReducedMotion() ?? false;
  const tokens = useMotionTokens();
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const prevOpenRef = useRef(open);
  const [measured, setMeasured] = useState(0);

  const expandMs = effectiveMs("accordion", tokens.accordion.duration, tokens);
  const collapseMs = effectiveMs("accordion", 200, tokens);
  const contentDelay = effectiveMs("accordion", tokens.accordion.stagger, tokens);
  const contentOpacity = Math.min(160, expandMs * 0.55);
  const fadeOut = Math.min(90, collapseMs * 0.5);
  const offset = tokens.accordion.offset;

  useLayoutEffect(() => {
    if (!open) return;
    const node = contentRef.current;
    if (!node) return;
    const measure = () => setMeasured(node.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open]);

  // Pause thread FLIP while a toggle glides so rows below follow the layout
  // change instead of being pulled back by a compensating transform. Mount is
  // skipped: a newly mounted row's own height entrance must not hold the thread.
  useLayoutEffect(() => {
    const previous = prevOpenRef.current;
    prevOpenRef.current = open;
    if (previous === open) return;
    if (reduce || !rootRef.current?.closest(".chat-thread")) return;
    const release = holdThreadFlip();
    const duration = (open ? expandMs : collapseMs) + 50;
    const timer = window.setTimeout(release, duration);
    return () => {
      window.clearTimeout(timer);
      release();
    };
  }, [open, reduce, expandMs, collapseMs]);

  const targetHeight = typeof openHeight === "number" ? openHeight : measured;

  return (
    <motion.div
      {...props}
      ref={rootRef}
      aria-hidden={!open}
      inert={!open}
      initial={{ height: 0 }}
      animate={{ height: open ? targetHeight : 0 }}
      transition={
        reduce
          ? { duration: 0 }
          : open
            ? { height: { duration: expandMs / 1000, ease: EASE_ENTER } }
            : { height: { duration: collapseMs / 1000, ease: EASE_EXIT } }
      }
      className={cn("overflow-hidden", className)}
      style={{
        ...style,
        pointerEvents: open ? undefined : "none",
        transformOrigin: "top",
      }}
    >
      <motion.div
        ref={contentRef}
        initial={reduce ? { opacity: 0 } : { opacity: 0, y: -offset }}
        animate={
          reduce
            ? { opacity: open ? 1 : 0 }
            : { opacity: open ? 1 : 0, y: open ? 0 : -offset * 0.5 }
        }
        transition={
          reduce
            ? { duration: open ? 120 / 1000 : fadeOut / 1000, ease: "easeOut" }
            : open
              ? {
                  opacity: {
                    duration: contentOpacity / 1000,
                    ease: "easeOut",
                    delay: contentDelay / 1000,
                  },
                  y: {
                    duration: expandMs / 1000,
                    ease: EASE_ENTER,
                    delay: contentDelay / 1000,
                  },
                }
              : {
                  opacity: { duration: fadeOut / 1000, ease: EASE_EXIT },
                  y: { duration: fadeOut / 1000, ease: EASE_EXIT },
                }
        }
      >
        {children}
      </motion.div>
    </motion.div>
  );
}
