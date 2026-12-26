"use client";
// beui.dev/components/agents/agent-activity

import { ChevronDown } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ThinkingShimmer } from "@/components/agents/loading-states/thinking-shimmer";
import { TruncatedText } from "@/components/motion/truncated-text";
import { textOfNode } from "@/lib/budoux";
import { EASE_ENTER, EASE_EXIT, SPRING_LAYOUT } from "@/lib/ease";
import { useStatusOpen } from "@/lib/hooks/use-status-open";
import { effectiveMs, staggerDelayMs, useMotionTokens } from "@/lib/motion-tokens";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { ActivityRow } from "./activity-row";
import {
  type AgentActivityTranslate,
  agentActivityMessages,
} from "./messages";
import type {
  AgentActivityContentType,
  AgentActivityItem,
  AgentActivityProps,
} from "./types";

export {
  type AgentActivityMessages,
  agentActivityMessages,
} from "./messages";
export type {
  AgentActivityContentType,
  AgentActivityItem,
  AgentActivityProps,
  AgentActivitySearch,
  AgentActivityStatus,
  AgentActivityStep,
  AgentActivityText,
  AgentActivityTool,
  AgentActivityTrace,
  AgentSearchResult,
  AgentStepStatus,
  AgentTraceKind,
} from "./types";

function formatDuration(duration: number, t: AgentActivityTranslate) {
  const seconds = Math.max(0, Math.round(duration));
  if (seconds < 60) return t("seconds", { seconds });

  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0
    ? t("minutes", { minutes })
    : t("minutesSeconds", { minutes, seconds: remainder });
}

function getContentType(items: AgentActivityItem[]): AgentActivityContentType {
  const first = items[0]?.type;
  return first && items.every((item) => item.type === first) ? first : "mixed";
}

function getActiveLabel(
  type: AgentActivityContentType,
  t: AgentActivityTranslate,
) {
  if (type === "search") return t("searching");
  if (type === "tool") return t("runningTools");
  if (type === "trace") return t("workingTrace");
  if (type === "mixed") return t("workingMixed");
  return t("thinking");
}

function getSummary(
  type: AgentActivityContentType,
  items: AgentActivityItem[],
  duration: number,
  t: AgentActivityTranslate,
): ReactNode {
  const count = items.length;
  if (type === "step" || type === "text") {
    // Raw template, split around the placeholder so the duration keeps its tabular figures.
    const [before, after = ""] = t("thoughtFor").split("{duration}");
    return (
      <>
        {before}
        <span className="tabular-nums">{formatDuration(duration, t)}</span>
        {after}
      </>
    );
  }
  if (type === "search") return t("searched");
  if (type === "tool") {
    return t(count === 1 ? "ranToolsOne" : "ranToolsOther", { count });
  }
  if (type === "trace") {
    const messages = items.filter(
      (item) =>
        item.type === "trace" &&
        (item.kind === "thinking" || item.kind === "message"),
    ).length;
    const tools = count - messages;
    return t("traceSummary", {
      toolCalls: t(tools === 1 ? "toolCallsOne" : "toolCallsOther", {
        count: tools,
      }),
      messages: t(messages === 1 ? "messagesOne" : "messagesOther", {
        count: messages,
      }),
    });
  }
  return t(count === 1 ? "completedStepsOne" : "completedStepsOther", {
    count,
  });
}

export function AgentActivity({
  items,
  contentType: initialContentType,
  status = "working",
  duration = 0,
  open,
  defaultOpen = false,
  onOpenChange,
  collapseOnComplete = true,
  activeLabel,
  summary,
  renderWorkingStatus,
  renderCompletedStatus,
  maxHeight = 208,
  labels,
  className,
  contentClassName,
}: AgentActivityProps) {
  const reduce = useReducedMotion() ?? false;
  const t = useMessages("agentActivity", agentActivityMessages, labels);
  const tokens = useMotionTokens();
  const listDuration = effectiveMs("list", tokens.list.duration, tokens);
  const listOpacity = effectiveMs("list", 140, tokens);
  const listExit = effectiveMs("list", 140, tokens);
  const listStagger = effectiveMs("list", tokens.list.stagger, tokens);
  const listOffset = tokens.list.offset;
  const expandMs = effectiveMs("accordion", tokens.accordion.duration, tokens);
  const collapseMs = effectiveMs("accordion", 200, tokens);
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const contentId = `${baseId}-content`;
  const contentRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [contentHeight, setContentHeight] = useState(0);
  // When the work completes, the panel stays open or folds as asked.
  const [currentOpen, setOpen] = useStatusOpen({
    status,
    open,
    defaultOpen,
    onOpenChange,
    decide: (previous, next) =>
      previous === "working" && next === "complete" ? !collapseOnComplete : undefined,
  });
  const working = status === "working";
  const expanded = working || currentOpen;
  const contentType = items.length
    ? getContentType(items)
    : (initialContentType ?? "mixed");
  const cappedHeight = Math.min(contentHeight, Math.max(0, maxHeight));
  const viewportHeight = cappedHeight;
  const capped = contentHeight > maxHeight;
  const streamOffset = working
    ? Math.min(0, viewportHeight - contentHeight)
    : 0;

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!node) return;

    const measure = () => setContentHeight(node.offsetHeight);
    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const toggle = () => {
    const next = !currentOpen;
    setOpen(next);
    if (next) requestAnimationFrame(() => viewportRef.current?.scrollTo({ top: 0 }));
  };

  const liveLabel = activeLabel ?? getActiveLabel(contentType, t);
  const completedSummary = summary ?? getSummary(contentType, items, duration, t);
  const maskImage = capped
    ? working
      ? "linear-gradient(to bottom, transparent, black 12px)"
      : "linear-gradient(to bottom, transparent, black 12px, black calc(100% - 12px), transparent)"
    : undefined;

  return (
    <div
      data-state={working ? "working" : expanded ? "open" : "closed"}
      data-content={contentType}
      aria-busy={working}
      className={cn("w-full text-sm", className)}
    >
      {working ? (
        <div
          id={triggerId}
          role="status"
          className="flex h-7 min-w-0 items-center text-muted-foreground"
        >
          {renderWorkingStatus
            ? renderWorkingStatus({ label: liveLabel, duration })
            : <ThinkingShimmer>{liveLabel}</ThinkingShimmer>}
        </div>
      ) : (
        <button
          id={triggerId}
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={toggle}
          className="group flex h-7 min-w-0 items-center gap-1.5 rounded-full text-left font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <TruncatedText className="min-w-0 tabular-nums" tooltipText={textOfNode(completedSummary)}>
            {renderCompletedStatus
              ? renderCompletedStatus({ summary: completedSummary, duration })
              : completedSummary}
          </TruncatedText>
          <motion.span
            aria-hidden="true"
            animate={{ rotate: expanded ? 180 : 0 }}
            transition={
              reduce
                ? { duration: 0 }
                : {
                    duration: (expanded ? expandMs : collapseMs) / 1000,
                    ease: expanded ? EASE_ENTER : EASE_EXIT,
                  }
            }
            className="inline-flex shrink-0 text-muted-foreground/70 group-hover:text-foreground"
          >
            <ChevronDown className="size-3.5" />
          </motion.span>
        </button>
      )}

      <AgentDisclosure
        id={contentId}
        role="region"
        aria-labelledby={triggerId}
        open={expanded}
        openHeight={viewportHeight}
      >
        <div
          ref={viewportRef}
          className={cn(
            "scrollbar-hide pr-1",
            capped && expanded && !working ? "overflow-y-auto" : "overflow-y-hidden",
          )}
          style={{ height: viewportHeight, maskImage, WebkitMaskImage: maskImage }}
        >
          <motion.div
            ref={contentRef}
            role="list"
            initial={false}
            animate={{ y: streamOffset }}
            transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
            className={cn("space-y-0.5 py-2", contentClassName)}
          >
            <AnimatePresence mode="popLayout">
              {items.map((item, index) => {
                const delay = reduce ? 0 : staggerDelayMs(index, listStagger) / 1000;
                return (
                  <motion.div
                    layout="position"
                    key={item.id}
                    role="listitem"
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: listOffset }}
                    animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0 }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, y: -listOffset * 0.5 }}
                    transition={
                      reduce
                        ? { duration: listExit / 1000, ease: "easeIn" }
                        : {
                            opacity: {
                              duration: listOpacity / 1000,
                              ease: "easeOut",
                              delay,
                            },
                            y: {
                              duration: listDuration / 1000,
                              ease: EASE_ENTER,
                              delay,
                            },
                            layout: { duration: listDuration / 1000, ease: EASE_ENTER },
                          }
                    }
                  >
                    <ActivityRow item={item} t={t} />
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </motion.div>
        </div>
      </AgentDisclosure>
    </div>
  );
}
