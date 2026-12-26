"use client";
// beui.dev/components/agents/todo-list

import { ChevronDown, ListTodo } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ActionSwapRollText } from "@/components/motion/action-swap";
import { TruncatedText } from "@/components/motion/truncated-text";
import { budouxNodes, hasHan, textOfNode } from "@/lib/budoux";
import {
  EASE_ENTER,
  EASE_EXIT,
  EASE_OUT,
  SPRING_LAYOUT,
  SPRING_SWAP,
} from "@/lib/ease";
import { useStatusOpen } from "@/lib/hooks/use-status-open";
import { useEdgeFade } from "@/lib/hooks/use-edge-fade";
import { effectiveMs, staggerDelayMs, useMotionReplay, useMotionTokens } from "@/lib/motion-tokens";
import { formatNumber, useLocale, useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type TodoItemStatus =
  | "pending"
  | "in-progress"
  | "completed"
  | "cancelled";

export interface TodoItem {
  /** Unique key for the row. */
  id: string;
  /** Task text; struck through when completed. */
  title: ReactNode;
  /** Task state; sets the icon and text tone. Default: "pending" */
  status?: TodoItemStatus;
  /** Ring fill from 0 to 100 while in progress; unset spins a partial ring. */
  progress?: number;
  /** Muted text at the end of the row, such as a time or count. */
  detail?: ReactNode;
  /** Optional interactive action kept visible at all viewport widths (e.g. resume button). */
  action?: ReactNode;
}

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const todoListMessages = {
  title: "To-dos",
  label: "Agent task list",
  progress: "{completed} of {total} tasks completed",
  empty: "No tasks yet",
  pending: "Pending",
  inProgress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

export type TodoListMessages = typeof todoListMessages;

const STATUS_MESSAGE = {
  pending: "pending",
  "in-progress": "inProgress",
  completed: "completed",
  cancelled: "cancelled",
} as const satisfies Record<TodoItemStatus, keyof TodoListMessages>;

export interface TodoListProps {
  /** The tasks, each with a status. */
  items: TodoItem[];
  /** Header text. Default: "To-dos" */
  title?: ReactNode;
  /** Whether the list is expanded, for controlled use. */
  open?: boolean;
  /** Whether the list starts expanded when uncontrolled. Default: true */
  defaultOpen?: boolean;
  /** Called with the new state when the list expands or collapses. */
  onOpenChange?: (open: boolean) => void;
  /** Collapses the list once every task is completed. Default: true */
  collapseOnComplete?: boolean;
  /** Height in px before the task list scrolls. Default: 248 */
  maxHeight?: number;
  /** Override any built-in string. `{completed}` and `{total}` fill `progress`. */
  labels?: Partial<TodoListMessages>;
  /** Classes merged onto the root element. */
  className?: string;
}

function TodoHeaderIcon({ complete }: { complete: boolean }) {
  const reduce = useReducedMotion() ?? false;

  return (
    <span
      aria-hidden="true"
      className="relative grid size-6 shrink-0 place-items-center"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {complete ? (
          <motion.svg
            key="complete"
            viewBox="0 0 24 24"
            initial={reduce ? { opacity: 1 } : { opacity: 0, scale: 0.72 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="absolute size-5.5 overflow-visible text-emerald-500"
          >
            <circle cx="12" cy="12" r="9" fill="currentColor" />
            <motion.path
              d="M7.5 12.25 10.5 15.25 16.75 8.75"
              fill="none"
              stroke="white"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={reduce ? { pathLength: 1 } : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }
              }
            />
          </motion.svg>
        ) : (
          <motion.span
            key="todo"
            initial={reduce ? { opacity: 1 } : { opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="absolute grid place-items-center text-muted-foreground"
          >
            <ListTodo className="size-4" />
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function TodoStatusIcon({
  status,
  progress,
}: {
  status: TodoItemStatus;
  progress?: number;
}) {
  const reduce = useReducedMotion() ?? false;
  const normalizedProgress =
    progress === undefined ? 0.68 : Math.min(100, Math.max(0, progress)) / 100;

  return (
    <motion.svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      initial={false}
      className={cn(
        "mx-0.5 size-5 shrink-0 overflow-visible text-muted-foreground",
        status === "in-progress" && "text-foreground",
        status === "cancelled" && "text-rose-600 dark:text-rose-400",
      )}
    >
      <motion.circle
        cx="12"
        cy="12"
        r="9"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={status === "pending" ? "2 3" : undefined}
        strokeLinecap="round"
        initial={false}
        animate={{ fillOpacity: status === "completed" ? 0.06 : 0 }}
        transition={reduce ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT }}
        className={cn(status === "in-progress" && "opacity-20")}
      />
      <motion.circle
        cx="12"
        cy="12"
        r="9"
        pathLength="1"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        initial={false}
        animate={{
          pathLength: status === "in-progress" ? normalizedProgress : 0,
          opacity: status === "in-progress" ? 1 : 0,
          rotate:
            status === "in-progress" && progress === undefined && !reduce
              ? 360
              : -90,
        }}
        transition={
          status === "in-progress" && progress === undefined && !reduce
            ? { rotate: { duration: 1.1, repeat: Infinity, ease: "linear" } }
            : reduce
              ? { duration: 0 }
              : SPRING_LAYOUT
        }
        style={{ transformOrigin: "12px 12px" }}
      />
      <motion.path
        d="M7.5 12.25 10.5 15.25 16.75 8.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={false}
        animate={{
          pathLength: status === "completed" ? 1 : 0,
          opacity: status === "completed" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }}
      />
      <motion.path
        d="M8.5 8.5 15.5 15.5M15.5 8.5 8.5 15.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        initial={false}
        animate={{
          pathLength: status === "cancelled" ? 1 : 0,
          opacity: status === "cancelled" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT }}
      />
    </motion.svg>
  );
}

export function TodoList({
  items,
  title,
  open,
  defaultOpen = true,
  onOpenChange,
  collapseOnComplete = true,
  maxHeight = 248,
  labels,
  className,
}: TodoListProps) {
  const reduce = useReducedMotion() ?? false;
  const t = useMessages("todoList", todoListMessages, labels);
  const tokens = useMotionTokens();
  const [listNonce, setListNonce] = useState(0);
  useMotionReplay("list", () => setListNonce((value) => value + 1));
  const listDuration = effectiveMs("list", tokens.list.duration, tokens);
  const listOpacity = effectiveMs("list", 140, tokens);
  const listExit = effectiveMs("list", 140, tokens);
  const listStagger = effectiveMs("list", tokens.list.stagger, tokens);
  const listOffset = tokens.list.offset;
  const expandMs = effectiveMs("accordion", tokens.accordion.duration, tokens);
  const collapseMs = effectiveMs("accordion", 200, tokens);
  const { locale } = useLocale();
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const contentId = `${baseId}-content`;
  const viewportRef = useRef<HTMLDivElement>(null);
  const completed = items.filter((item) => item.status === "completed").length;
  const allComplete = items.length > 0 && completed === items.length;
  const titleContent = title ?? t("title");
  const titleText = textOfNode(titleContent);
  const zhTitle = hasHan(titleText);
  const itemCount = items.length;
  // Reopens when finished work gets a new item; folds once everything is
  // done, if asked to, including a list that mounts already complete.
  const [currentOpen, setOpen] = useStatusOpen({
    status: allComplete,
    initialStatus: false,
    open,
    defaultOpen,
    onOpenChange,
    decide: (wasComplete, isComplete) => {
      if (wasComplete && !isComplete) return true;
      if (!wasComplete && isComplete && collapseOnComplete) return false;
      return undefined;
    },
  });
  const fade = useEdgeFade<HTMLDivElement>("y", [items.length, currentOpen]);
  const setViewport = useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node;
      fade.ref.current = node;
    },
    [fade.ref],
  );

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || itemCount === 0) return;

    const frame = requestAnimationFrame(() => {
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({
          top: viewport.scrollHeight,
          behavior: reduce ? "auto" : "smooth",
        });
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [itemCount, reduce]);

  return (
    <div
      role="region"
      aria-label={t("label")}
      className={cn("@container w-full rounded-2xl border border-border bg-background", className)}
    >
      <button
        id={triggerId}
        type="button"
        aria-expanded={currentOpen}
        aria-controls={contentId}
        onClick={() => setOpen(!currentOpen)}
        className="group flex h-11 w-full items-center gap-2.5 rounded-2xl px-3.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <TodoHeaderIcon complete={allComplete} />
        <TruncatedText
          as="h3"
          className="min-w-0 flex-1 text-sm font-medium text-foreground/90"
          tooltipText={titleText}
          lang={zhTitle ? "zh-CN" : "en"}
          data-budoux={zhTitle ? "" : undefined}
        >
          {zhTitle ? budouxNodes(titleContent) : titleContent}
        </TruncatedText>
        <span
          className={cn(
            "shrink-0 text-xs font-medium tabular-nums text-muted-foreground",
            allComplete && "text-emerald-600 dark:text-emerald-400",
          )}
        >
          <span className="sr-only">
            {t("progress", { completed, total: items.length })}
          </span>
          <span aria-hidden="true" className="inline-flex min-w-[4ch] justify-end">
            <ActionSwapRollText value={String(completed)}>
              {formatNumber(completed, locale)}
            </ActionSwapRollText>
            <span>/</span>
            <span>{formatNumber(items.length, locale)}</span>
          </span>
        </span>
        <motion.span
          aria-hidden="true"
          animate={{ rotate: currentOpen ? 180 : 0 }}
          transition={
            reduce
              ? { duration: 0 }
              : {
                  duration: (currentOpen ? expandMs : collapseMs) / 1000,
                  ease: currentOpen ? EASE_ENTER : EASE_EXIT,
                }
          }
          className="text-muted-foreground/50 transition-colors group-hover:text-muted-foreground"
        >
          <ChevronDown className="size-3.5" />
        </motion.span>
      </button>

      {/* The list grows and folds with its real height so the content below
          moves on the same curve; items stagger in 30ms apart, capped at 8. */}
      <AgentDisclosure
        open={currentOpen}
        id={contentId}
        role="region"
        aria-labelledby={triggerId}
        className="w-full"
      >
        <div
          ref={setViewport}
          className="scrollbar-hide overflow-y-auto px-2 pb-2"
          style={{ maxHeight, ...fade.style }}
        >
          {items.length ? (
            <ol aria-live="polite" className="space-y-0">
            <AnimatePresence initial={false}>
              {items.map((item, index) => {
                const status = item.status ?? "pending";
                const delay = reduce ? 0 : staggerDelayMs(index, listStagger) / 1000;
                return (
                  <motion.li
                    layout="position"
                    key={`${item.id}-${listNonce}`}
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
                    className="flex min-h-9 items-center gap-2.5 rounded-xl px-1.5 py-1"
                  >
                    <TodoStatusIcon status={status} progress={item.progress} />
                    <span className="sr-only">{t(STATUS_MESSAGE[status])}: </span>
                    <TruncatedText
                      className={cn(
                        "min-w-0 flex-1 text-sm leading-5",
                        status === "pending" && "text-muted-foreground/65",
                        status === "in-progress" && "text-foreground",
                        status === "completed" && "text-muted-foreground/60",
                        status === "cancelled" && "text-muted-foreground/55",
                      )}
                      tooltipText={textOfNode(item.title)}
                    >
                      <span className="relative inline-block max-w-full">
                        {item.title}
                        <motion.span
                          aria-hidden="true"
                          initial={false}
                          animate={{
                            scaleX: status === "completed" ? 1 : 0,
                            opacity: status === "completed" ? 1 : 0,
                          }}
                          transition={
                            reduce
                              ? { duration: 0 }
                              : { duration: 0.28, ease: EASE_OUT, delay: 0.06 }
                          }
                          className="absolute inset-x-0 top-1/2 h-px origin-left bg-current rtl:origin-right"
                        />
                      </span>
                    </TruncatedText>
                    {item.detail ? (
                      <span className="shrink-0 whitespace-nowrap text-sm text-muted-foreground/55 tabular-nums @max-[380px]:sr-only">
                        {item.detail}
                      </span>
                    ) : null}
                    {item.action ? <span className="shrink-0">{item.action}</span> : null}
                  </motion.li>
                );
              })}
            </AnimatePresence>
            </ol>
          ) : (
            <p className="px-1.5 py-2 text-sm text-muted-foreground">
              {t("empty")}
            </p>
          )}
        </div>
      </AgentDisclosure>
    </div>
  );
}
