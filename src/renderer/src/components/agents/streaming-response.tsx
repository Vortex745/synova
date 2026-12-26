"use client";
// beui.dev/components/agents/streaming-response

import {
  Check,
  Copy,
  RotateCcw,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useState } from "react";
import { IconSwap as ActionIcon } from "@/components/agents/icon-swap";
import { Tooltip } from "@/components/motion/tooltip";
import { EASE_ENTER, EASE_EXIT, SPRING_PRESS } from "@/lib/ease";
import { effectiveMs, useMotionTokens } from "@/lib/motion-tokens";
import { useCopy } from "@/lib/hooks/use-copy";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type StreamingResponseStatus = "streaming" | "complete" | "error";
export type StreamingResponseFeedback = "up" | "down" | null;

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const streamingResponseMessages = {
  copy: "Copy response",
  copied: "Copied",
  retry: "Retry response",
  helpful: "Helpful",
  notHelpful: "Not helpful",
  source: "{count} source",
  sources: "{count} sources",
};

export type StreamingResponseMessages = typeof streamingResponseMessages;

export interface StreamingResponseProps {
  /** Rendered response content. Pass plain text or the output of a Markdown renderer. */
  children: ReactNode;
  /** Stream state; actions appear once it leaves "streaming". Default: "streaming" */
  status?: StreamingResponseStatus;
  /** Plain-text value copied by the built-in copy action. */
  copyText?: string;
  /** Overrides the built-in clipboard action. */
  onCopy?: () => void | Promise<void>;
  /** Called when the retry action is pressed. The action shows only when set. */
  onRetry?: () => void;
  /** The thumbs up or down rating, for controlled use. */
  feedback?: StreamingResponseFeedback;
  /** The initial rating when uncontrolled. Default: null */
  defaultFeedback?: StreamingResponseFeedback;
  /** Called with the new rating, or `null` when it is toggled off. */
  onFeedbackChange?: (feedback: StreamingResponseFeedback) => void;
  /** Set false when a surrounding conversation log announces streamed text. */
  announce?: boolean;
  /** Hides the built-in completion actions without changing response status. */
  showActions?: boolean;
  /** Reserve the action-row height while streaming so completion does not jump content. */
  reserveActions?: boolean;
  /** Optional custom controls appended to the completion action row (e.g. pause checkpoint actions). */
  extraActions?: ReactNode;
  /** Override any built-in string. `{count}` fills `source` (one) and `sources` (many). */
  labels?: Partial<StreamingResponseMessages>;
  /** Classes merged onto the root element. */
  className?: string;
  /** Classes merged onto the wrapper around the response content. */
  contentClassName?: string;
  /** Classes merged onto the row of completion actions. */
  actionsClassName?: string;
}

function ResponseAction({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  /** Set for toggle actions; exposed as `aria-pressed`. */
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const reduce = useReducedMotion() ?? false;

  return (
    <Tooltip content={label} side="top">
      <motion.button
        type="button"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        whileTap={reduce ? undefined : { scale: 0.95 }}
        transition={SPRING_PRESS}
        className={cn(
          // A foreground tint, not bg-muted: muted is the bubble colour, so a
          // muted hover would vanish inside a soft bubble.
          "grid size-7 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          active && "bg-foreground/[0.06] text-foreground",
        )}
      >
        {children}
      </motion.button>
    </Tooltip>
  );
}

export function StreamingResponse({
  children,
  status = "streaming",
  copyText,
  onCopy,
  onRetry,
  feedback,
  defaultFeedback = null,
  onFeedbackChange,
  announce = true,
  showActions = true,
  reserveActions = false,
  extraActions,
  labels,
  className,
  contentClassName,
  actionsClassName,
}: StreamingResponseProps) {
  const t = useMessages("streamingResponse", streamingResponseMessages, labels);
  const reduce = useReducedMotion() ?? false;
  const tokens = useMotionTokens();
  const listDuration = effectiveMs("list", tokens.list.duration, tokens);
  const listOpacity = effectiveMs("list", 140, tokens);
  const listExit = effectiveMs("list", 140, tokens);
  const contentDelay = effectiveMs("page", tokens.page.stagger, tokens);
  const listOffset = tokens.list.offset;
  const { copied, copy: handleCopy } = useCopy({ text: copyText, onCopy });
  const [internalFeedback, setInternalFeedback] =
    useState<StreamingResponseFeedback>(defaultFeedback);
  const currentFeedback = feedback ?? internalFeedback;
  const streaming = status === "streaming";
  const complete = status === "complete";
  const canCopy = Boolean(copyText || onCopy);
  const shouldShowActions =
    showActions && !streaming && (canCopy || onRetry || Boolean(extraActions) || complete);

  const setFeedback = (next: Exclude<StreamingResponseFeedback, null>) => {
    const value = currentFeedback === next ? null : next;
    if (feedback === undefined) setInternalFeedback(value);
    onFeedbackChange?.(value);
  };

  return (
    <div
      data-state={status}
      aria-busy={streaming}
      className={cn("w-full", className)}
    >
      <div
        aria-live={announce ? "polite" : "off"}
        className={cn(
          "text-sm leading-6 text-foreground/90 [&_a]:font-medium [&_a]:underline [&_a]:underline-offset-4 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.9em] [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-5 [&_p+p]:mt-3 [&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/45 [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5",
          contentClassName,
        )}
      >
        {children}
      </div>

      <div className={cn(reserveActions && "mt-3 min-h-7")}>
        <AnimatePresence initial={false}>
          {shouldShowActions ? (
            <motion.div
              initial={reduce ? { opacity: 0 } : { opacity: 0, y: listOffset }}
              animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0 }}
              exit={
                reduce
                  ? { opacity: 0, transition: { duration: listExit / 1000, ease: EASE_EXIT } }
                  : {
                      opacity: 0,
                      y: -listOffset * 0.5,
                      transition: { duration: listExit / 1000, ease: EASE_EXIT },
                    }
              }
              transition={
                reduce
                  ? { duration: listOpacity / 1000, ease: "easeOut" }
                  : {
                      opacity: { duration: listOpacity / 1000, ease: "easeOut" },
                      y: { duration: listDuration / 1000, ease: EASE_ENTER },
                    }
              }
              className={cn(!reserveActions && "mt-3")}
            >
              <motion.div
                initial={reduce ? false : { opacity: 0, y: 4 }}
                animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0 }}
                transition={{
                  opacity: {
                    duration: listOpacity / 1000,
                    ease: "easeOut",
                    delay: reduce ? 0 : contentDelay / 1000,
                  },
                  y: {
                    duration: listDuration / 1000,
                    ease: EASE_ENTER,
                    delay: reduce ? 0 : contentDelay / 1000,
                  },
                }}
                className={cn("flex items-center gap-0.5", actionsClassName)}
              >
                {canCopy ? (
                  <ResponseAction
                    label={copied ? t("copied") : t("copy")}
                    onClick={handleCopy}
                  >
                    <ActionIcon id={copied ? "copied" : "copy"}>
                      {copied ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                    </ActionIcon>
                  </ResponseAction>
                ) : null}
                {onRetry ? (
                  <ResponseAction label={t("retry")} onClick={onRetry}>
                    <RotateCcw className="size-3.5" />
                  </ResponseAction>
                ) : null}
                {complete ? (
                  <>
                    <ResponseAction
                      label={t("helpful")}
                      active={currentFeedback === "up"}
                      onClick={() => setFeedback("up")}
                    >
                      {/* A chosen rating fills in, so the choice reads at a glance. */}
                      <ActionIcon id={currentFeedback === "up" ? "up-on" : "up"}>
                        <ThumbsUp
                          className={cn("size-3.5", currentFeedback === "up" && "fill-current")}
                        />
                      </ActionIcon>
                    </ResponseAction>
                    <ResponseAction
                      label={t("notHelpful")}
                      active={currentFeedback === "down"}
                      onClick={() => setFeedback("down")}
                    >
                      <ActionIcon id={currentFeedback === "down" ? "down-on" : "down"}>
                        <ThumbsDown
                          className={cn("size-3.5", currentFeedback === "down" && "fill-current")}
                        />
                      </ActionIcon>
                    </ResponseAction>
                  </>
                ) : null}
                {extraActions}
              </motion.div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}
