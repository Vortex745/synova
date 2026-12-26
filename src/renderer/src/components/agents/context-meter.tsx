"use client";
// beui.dev/components/agents/context-meter

import { LoaderCircle, Shrink, TriangleAlert } from "lucide-react";
import {
  AnimatePresence,
  animate,
  motion,
  type MotionValue,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type Transition,
  type Variants,
} from "motion/react";
import { type ComponentProps, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { originFor, Portal, useFloating } from "@/components/motion/overlay";
import { Tooltip } from "@/components/motion/tooltip";
import { TruncatedText } from "@/components/motion/truncated-text";
import { EASE_ENTER, EASE_OUT } from "@/lib/ease";
import { useDismiss, type DismissReason } from "@/lib/hooks/use-dismiss";
import { useMessages } from "@/lib/i18n";
import {
  effectiveMs,
  panelSpringSpec,
  useMotionReplay,
  useMotionTokens,
} from "@/lib/motion-tokens";
import { PresenceGate } from "@/lib/presence-gate";
import { cn } from "@/lib/utils";

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const contextMeterMessages = {
  trigger: "Context window: {percent}% used, {used} of {limit} tokens",
  collapse: "Hide context breakdown",
  tokens: "/ {limit} tokens",
  free: "Free",
  warning: "Nearing the limit. Compact to free up space.",
  danger: "Almost full. Older messages may be dropped.",
  compact: "Compact",
  compacting: "Compacting",
  warningReached: "Context window {percent}% full",
};

export type ContextMeterMessages = typeof contextMeterMessages;

export interface ContextSegment {
  /** Stable id for the segment, used as its React key. */
  key: string;
  /** Name shown in the breakdown, e.g. "System prompt" or "Messages". */
  label: string;
  /** Tokens this segment takes up. */
  tokens: number;
}

export interface ContextMeterProps
  extends Omit<ComponentProps<"div">, "children" | "onChange"> {
  /** What fills the context window, in display order. The meter shows their sum. */
  segments: ContextSegment[];
  /** Size of the context window in tokens. */
  limit: number;
  /** Share of the window (0 to 1) where the meter turns to the warning color. Default: 0.8 */
  warnAt?: number;
  /** Share of the window (0 to 1) where the meter turns to the danger color. Default: 0.95 */
  dangerAt?: number;
  /** Shows a Compact button in the panel and calls this when it is pressed. Shrink the segments yourself. */
  onCompact?: () => void;
  /** Shows the Compact button as busy and disables it while your compaction runs. Default: false */
  compacting?: boolean;
  /** Formats a token count for display. Default: compact notation, e.g. 42.1k */
  formatTokens?: (tokens: number) => string;
  /** Which side of the icon the breakdown panel opens on. Default: "top" */
  side?: "top" | "bottom";
  /** Which edge of the icon the panel aligns to before viewport shifting. Default: "end" */
  align?: "start" | "end";
  /** Override any built-in string, e.g. for translation. */
  labels?: Partial<ContextMeterMessages>;
}

type Level = "normal" | "warning" | "danger";

// With reduced motion: no spring at all.
const INSTANT = { duration: 0 } as const;
// The ring and bar spring to new values with a slight settle. The bar's
// track clips at 100%, so an overshoot near full never draws past the end.
const FILL = { type: "spring", duration: 0.55, bounce: 0.18 } as const;
// On open the bar's segments spring out from zero one after another,
// starting once the panel has mostly grown.
const BAR_DELAY = 0.12;
const BAR_STAGGER = 0.05;
const PANEL_RADIUS = 16;

// Ring geometry, in px: a 16px icon with a 2px stroke.
const RING = 16;
const STROKE = 2;
const R = (RING - STROKE) / 2;

// Segment shades, darkest first: one hue, so the meter matches any theme.
const SHADES = ["bg-primary", "bg-primary/65", "bg-primary/40", "bg-primary/25"];

const LEVEL_TEXT: Record<Level, string> = {
  normal: "text-primary",
  warning: "text-warning",
  danger: "text-destructive",
};

function listVariants(staggerMs: number, delayMs: number): Variants {
  return {
    hidden: {},
    show: { transition: { staggerChildren: staggerMs / 1000, delayChildren: delayMs / 1000 } },
  };
}
function itemVariants(offset: number, durationMs: number, opacityMs: number): Variants {
  return {
    hidden: { opacity: 0, y: offset },
    show: {
      opacity: 1,
      y: 0,
      transition: {
        opacity: { duration: opacityMs / 1000, ease: "easeOut" },
        y: { duration: durationMs / 1000, ease: EASE_ENTER },
      },
    },
  };
}

const compactFormat = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function defaultFormat(tokens: number) {
  return compactFormat.format(tokens).toLowerCase();
}

function shade(index: number) {
  return SHADES[Math.min(index, SHADES.length - 1)];
}

function Ring({ progress, level }: { progress: MotionValue<number>; level: Level }) {
  // A round cap draws a dot at 0, so the arc hides until there is something to show.
  const arcOpacity = useTransform(progress, (value) => (value > 0.001 ? 1 : 0));
  return (
    <svg
      width={RING}
      height={RING}
      viewBox={`0 0 ${RING} ${RING}`}
      aria-hidden="true"
      className={cn("shrink-0 -rotate-90 transition-colors duration-200", LEVEL_TEXT[level])}
    >
      <circle
        cx={RING / 2}
        cy={RING / 2}
        r={R}
        fill="none"
        stroke="currentColor"
        strokeWidth={STROKE}
        className="opacity-20"
      />
      <motion.circle
        cx={RING / 2}
        cy={RING / 2}
        r={R}
        fill="none"
        stroke="currentColor"
        strokeWidth={STROKE}
        strokeLinecap="round"
        style={{ pathLength: progress, opacity: arcOpacity }}
      />
    </svg>
  );
}

interface MeterBarProps {
  segments: ContextSegment[];
  /** Where each segment ends along the bar, 0 to 1. */
  ends: number[];
  fill: Transition;
  /** Spring each segment out from zero, one after another, as the bar mounts. */
  springIn: boolean;
}

/**
 * Each segment is a full-width layer scaled to where it ends, earlier ones on
 * top, and the gaps between them ride on translateX, so the bar animates on
 * transform alone. It mounts with each open, so the staggered spring out from
 * zero plays once per open and later changes spring without a delay.
 */
function MeterBar({ segments, ends, fill, springIn }: MeterBarProps) {
  const [entered, setEntered] = useState(!springIn);
  const delay = (index: number) => (entered ? 0 : BAR_DELAY + index * BAR_STAGGER);
  const last = segments.length - 1;
  return (
    <div aria-hidden="true" className="relative h-2 overflow-hidden rounded-full bg-muted">
      {segments
        .map((segment, index) => ({ segment, index }))
        .reverse()
        .map(({ segment, index }) => (
          <motion.div
            key={segment.key}
            className={cn("absolute inset-0 origin-left", shade(index))}
            initial={springIn ? { scaleX: 0 } : false}
            animate={{ scaleX: ends[index] }}
            transition={{ ...fill, delay: delay(index) }}
            onAnimationComplete={index === last ? () => setEntered(true) : undefined}
          />
        ))}
      {/* Separators mark boundaries between segments only. Drawing one after
          the last segment cuts a white notch into a tiny fill (or 100% full). */}
      {segments.slice(0, -1).map((segment, index) => (
        <motion.div
          key={segment.key}
          className="absolute inset-0"
          initial={springIn ? { x: "0%" } : false}
          animate={{ x: `${ends[index] * 100}%` }}
          transition={{ ...fill, delay: delay(index) }}
        >
          <span className="absolute inset-y-0 -left-px w-0.5 bg-background" />
        </motion.div>
      ))}
    </div>
  );
}

/**
 * A ring icon that shows how much of a model's context window a chat uses.
 * Hovering, keyboard-focusing, or pressing it opens a breakdown with the exact
 * percent, token counts, and an optional Compact action. The panel portals to
 * the body and uses floating-ui flip/shift so its numbers never clip off-screen.
 * The app owns the counting: pass the segments in and shrink them on compact.
 */
export function ContextMeter({
  segments,
  limit,
  warnAt = 0.8,
  dangerAt = 0.95,
  onCompact,
  compacting = false,
  formatTokens = defaultFormat,
  side = "top",
  align = "end",
  labels,
  className,
  ...props
}: ContextMeterProps) {
  const t = useMessages("contextMeter", contextMeterMessages, labels);
  const reduce = useReducedMotion() ?? false;
  const tokens = useMotionTokens();
  const panelId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [contentNonce, setContentNonce] = useState(0);
  useMotionReplay("panel", () => setContentNonce((value) => value + 1));
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether the current open was pinned by a press, so pointer leave keeps it open.
  const pinnedRef = useRef(false);
  const focusOpenedRef = useRef(false);
  const suppressFocusOpenRef = useRef(false);
  const openMs = effectiveMs("panel", tokens.panel.duration, tokens);
  const exitMs = effectiveMs("panel", 120, tokens);
  const openSpec = panelSpringSpec(tokens.panel.damping, openMs);
  const openSpring = { type: "spring", stiffness: openSpec.stiffness, damping: openSpec.damping, mass: 1 } as const;
  const contentDelay = effectiveMs("list", tokens.list.stagger, tokens);
  const contentStagger = effectiveMs("list", tokens.list.stagger, tokens);
  const contentDuration = effectiveMs("list", tokens.list.duration, tokens);
  const contentOpacity = effectiveMs("list", 140, tokens);
  const LIST = useMemo(() => listVariants(contentStagger, contentDelay), [contentStagger, contentDelay]);
  const ITEM = useMemo(
    () => itemVariants(tokens.list.offset, contentDuration, contentOpacity),
    [tokens.list.offset, contentDuration, contentOpacity]
  );

  const clearTimer = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  useEffect(() => clearTimer, [clearTimer]);

  const close = useCallback(
    (focusTrigger: boolean) => {
      clearTimer();
      pinnedRef.current = false;
      focusOpenedRef.current = false;
      setOpen(false);
      if (focusTrigger) {
        // focus() fires focus synchronously while this render's `open` closure is still true.
        suppressFocusOpenRef.current = true;
        triggerRef.current?.focus();
        suppressFocusOpenRef.current = false;
      }
    },
    [clearTimer],
  );

  const scheduleClose = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!pinnedRef.current && !panelRef.current?.contains(document.activeElement)) setOpen(false);
    }, 200);
  }, [clearTimer]);

  useDismiss(open, (reason: DismissReason) => close(reason === "escape"), panelRef, {
    focusOutside: true,
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  // Keyboard open moves focus into the panel so Tab reaches Compact and Escape returns to the icon.
  useEffect(() => {
    if (!open || !focusOpenedRef.current) return;
    focusOpenedRef.current = false;
    panelRef.current?.focus({ preventScroll: true });
  }, [open]);

  const used = segments.reduce((sum, segment) => sum + Math.max(0, segment.tokens), 0);
  const share = limit > 0 ? Math.min(1, used / limit) : 0;
  const percent = Math.round(share * 100);
  // From the rounded percent, so the color always agrees with the number shown.
  const level: Level = percent >= dangerAt * 100 ? "danger" : percent >= warnAt * 100 ? "warning" : "normal";
  const usedText = formatTokens(used);
  const limitText = formatTokens(limit);

  // The ring's arc follows the share on one tween; reduced motion jumps.
  const progress = useMotionValue(share);
  useEffect(() => {
    if (reduce) {
      progress.set(share);
      return;
    }
    const controls = animate(progress, share, FILL);
    return () => controls.stop();
  }, [share, reduce, progress]);

  // Announce crossing into warning or danger, not every change in between.
  const [announcement, setAnnouncement] = useState("");
  const lastLevel = useRef(level);
  useEffect(() => {
    if (level === lastLevel.current) return;
    const rising = level !== "normal" && (lastLevel.current === "normal" || level === "danger");
    lastLevel.current = level;
    setAnnouncement(rising ? t("warningReached", { percent }) : "");
  }, [level, percent, t]);

  // Where each segment ends along the bar, 0 to 1.
  let running = 0;
  const ends = segments.map((segment) => {
    running += Math.max(0, segment.tokens);
    return limit > 0 ? Math.min(1, running / limit) : 0;
  });

  const fill = reduce ? INSTANT : FILL;
  const floating = useFloating(open, triggerRef, panelRef, { side, align, sideOffset: 6 });

  return (
    <div className={cn("inline-flex shrink-0", className)} {...props}>
      <motion.button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={t("trigger", { percent, used: usedText, limit: limitText })}
        onClick={() => {
          clearTimer();
          if (open && pinnedRef.current) {
            close(false);
            return;
          }
          pinnedRef.current = true;
          setOpen(true);
        }}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          clearTimer();
          if (!open) {
            timerRef.current = setTimeout(() => {
              timerRef.current = null;
              setOpen(true);
            }, 150);
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "touch") return;
          scheduleClose();
        }}
        onFocus={(event) => {
          if (suppressFocusOpenRef.current) return;
          clearTimer();
          if (!event.currentTarget.matches(":focus-visible")) return;
          pinnedRef.current = false;
          if (open) {
            panelRef.current?.focus({ preventScroll: true });
            return;
          }
          focusOpenedRef.current = true;
          setOpen(true);
        }}
        onBlur={() => {
          focusOpenedRef.current = false;
        }}
        style={{ borderRadius: 16 }}
        className="flex size-8 shrink-0 items-center justify-center text-foreground outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Ring progress={progress} level={level} />
      </motion.button>

      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>

      <Portal>
        <AnimatePresence initial={false}>
          {open ? (
            <PresenceGate key="context-meter-panel">
              {({ gate }) => (
                <motion.div
                  {...gate}
                  ref={panelRef}
                  id={panelId}
                  data-test="context-meter-panel"
                  tabIndex={-1}
                  aria-label={t("trigger", { percent, used: usedText, limit: limitText })}
                  onPointerEnter={() => clearTimer()}
                  onPointerLeave={(event) => {
                    if (event.pointerType === "touch") return;
                    scheduleClose();
                  }}
                  style={{
                    ...gate.style,
                    ...floating.style,
                    borderRadius: PANEL_RADIUS,
                    transformOrigin: originFor(floating.placement),
                  }}
                  initial={reduce ? { opacity: 0 } : { opacity: 0, scale: tokens.panel.scale, y: 4 }}
                  animate={reduce ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
                  exit={
                    reduce
                      ? { opacity: 0, transition: { duration: 0 } }
                      : { opacity: 0, scale: 0.98, transition: { duration: exitMs / 1000, ease: EASE_OUT } }
                  }
                  transition={reduce ? INSTANT : openSpring}
                  className="fixed z-50 w-72 max-w-[calc(100vw-2rem)] overflow-hidden border border-border bg-background text-foreground shadow-lg outline-none"
                >
                  <motion.div
                    key={`meter-content-${contentNonce}`}
                    initial={reduce ? false : "hidden"}
                    animate="show"
                    variants={LIST}
                    className="px-3 pt-3 pb-3"
                  >
                    <motion.div variants={ITEM} className="flex items-center gap-2">
                      <p className="flex min-w-0 flex-1 items-baseline gap-1.5 tabular-nums">
                        <AnimatedNumber
                          value={used}
                          format={(tokens) => formatTokens(Math.round(tokens))}
                          duration={reduce ? 0 : 0.6}
                          startOnView={false}
                          className="text-xl font-semibold tracking-tight"
                        />
                        <span className="text-xs text-muted-foreground">
                          {t("tokens", { limit: limitText })}
                        </span>
                      </p>
                      <span className="min-w-[4.5ch] shrink-0 whitespace-nowrap text-right text-xs font-medium tabular-nums">{percent}%</span>
                      {onCompact && (
                        <Tooltip content={compacting ? t("compacting") : t("compact")} side="top">
                          <button
                            type="button"
                            disabled={compacting}
                            aria-busy={compacting}
                            aria-label={compacting ? t("compacting") : t("compact")}
                            onClick={onCompact}
                            className={cn(
                              "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none",
                              level !== "normal" && LEVEL_TEXT[level],
                            )}
                          >
                            {compacting ? (
                              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                            ) : (
                              <Shrink aria-hidden="true" className="size-4" />
                            )}
                          </button>
                        </Tooltip>
                      )}
                    </motion.div>

                    <motion.div variants={ITEM} className="mt-2">
                      <MeterBar segments={segments} ends={ends} fill={fill} springIn={!reduce} />
                    </motion.div>

                    <ul className="mt-3 space-y-1.5 text-xs">
                      {segments.map((segment, index) => {
                        const tokens = Math.max(0, segment.tokens);
                        return (
                          <motion.li key={segment.key} variants={ITEM} className="flex items-center gap-2">
                            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", shade(index))} />
                            <TruncatedText className="min-w-0 flex-1" tooltipText={segment.label}>
                              {segment.label}
                            </TruncatedText>
                            <span className="shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">
                              {formatTokens(tokens)}
                            </span>
                            <span className="min-w-[4.5ch] shrink-0 whitespace-nowrap text-right text-muted-foreground tabular-nums">
                              {limit > 0 ? Math.round((tokens / limit) * 100) : 0}%
                            </span>
                          </motion.li>
                        );
                      })}
                      <motion.li variants={ITEM} className="flex items-center gap-2 text-muted-foreground">
                        <span aria-hidden="true" className="size-2 shrink-0 rounded-full border border-border" />
                        <TruncatedText className="min-w-0 flex-1" tooltipText={t("free")}>
                          {t("free")}
                        </TruncatedText>
                        <span className="shrink-0 whitespace-nowrap tabular-nums">
                          {formatTokens(Math.max(0, limit - used))}
                        </span>
                        <span className="min-w-[4.5ch] shrink-0 whitespace-nowrap text-right tabular-nums">{100 - percent}%</span>
                      </motion.li>
                    </ul>

                    {level !== "normal" && (
                      <motion.p variants={ITEM} className={cn("mt-3 flex items-start gap-1.5 text-xs", LEVEL_TEXT[level])}>
                        <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
                        {level === "danger" ? t("danger") : t("warning")}
                      </motion.p>
                    )}
                  </motion.div>
                </motion.div>
              )}
            </PresenceGate>
          ) : null}
        </AnimatePresence>
      </Portal>
    </div>
  );
}
