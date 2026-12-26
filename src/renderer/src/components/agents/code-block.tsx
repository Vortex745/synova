"use client";
// beui.dev/components/agents/code-block

import { Check, Copy, FileCode2, LoaderCircle } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import {
  type AgentCodeLanguage,
  AgentCodeLine,
  useAgentCodeTokens,
} from "@/components/agents/agent-code";
import { IconSwap } from "@/components/agents/icon-swap";
import { ActionSwapRollText } from "@/components/motion/action-swap";
import { Tooltip } from "@/components/motion/tooltip";
import { TruncatedText } from "@/components/motion/truncated-text";
import { textOfNode } from "@/lib/budoux";
import { SPRING_PRESS } from "@/lib/ease";
import { useCopy } from "@/lib/hooks/use-copy";
import { useEdgeFade } from "@/lib/hooks/use-edge-fade";
import { useMessages } from "@/lib/i18n";
import { RegisteredSpan } from "@/components/chat/stream-text";
import { splitGraphemes, type StreamConfig } from "@/lib/stream-text";
import { cn } from "@/lib/utils";

export const codeBlockMessages = {
  writing: "Writing",
  ready: "Ready",
  copy: "Copy code",
  copied: "Copied",
};

export type CodeBlockMessages = typeof codeBlockMessages;

export type CodeBlockStatus = "streaming" | "complete";

export interface CodeBlockStream {
  streamId: string;
  blockIndex: number;
  sourceBase: number;
  config: StreamConfig;
}

/** One identity for the default, so the highlighted-line Set stays memoized. */
const NO_LINES: number[] = [];

export interface CodeBlockProps {
  /** The source code to show. May grow while `status` is "streaming". */
  code: string;
  /** Language for syntax highlighting, also shown in the header. Default: "typescript" */
  language?: AgentCodeLanguage;
  /** File name shown in the header. */
  filename?: ReactNode;
  /** "streaming" shows Writing and follows new lines, "complete" shows Ready. Default: "complete" */
  status?: CodeBlockStatus;
  /** Shows a line number gutter. Default: true */
  showLineNumbers?: boolean;
  /** 1-based line numbers to tint. */
  highlightLines?: number[];
  /** Height in px before the code scrolls. Default: 280 */
  maxHeight?: number;
  /** Wraps long lines instead of scrolling sideways. Default: false */
  wrap?: boolean;
  /** Shows the copy button. Default: true */
  copyable?: boolean;
  /** Runs in place of the clipboard write when copy is pressed. Shows the copy button. */
  onCopy?: () => void | Promise<void>;
  /** 流式节拍上下文：每个代码字符注册进同一节拍器，用 Decode 逐字显示。 */
  stream?: CodeBlockStream;
  /** Classes merged onto the root element. */
  className?: string;
  /** Override any built-in string. */
  labels?: Partial<CodeBlockMessages>;
}

export function CodeBlock({
  code,
  language = "typescript",
  filename,
  status = "complete",
  showLineNumbers = true,
  highlightLines = NO_LINES,
  maxHeight = 280,
  wrap = false,
  copyable = true,
  onCopy,
  stream,
  className,
  labels,
}: CodeBlockProps) {
  const t = useMessages("codeBlock", codeBlockMessages, labels);
  const reduce = useReducedMotion() ?? false;
  const viewportRef = useRef<HTMLDivElement>(null);
  const fade = useEdgeFade<HTMLDivElement>("x", [code.length, status]);
  const setViewport = useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node;
      fade.ref.current = node;
    },
    [fade.ref],
  );
  const { copied, copy: handleCopy } = useCopy({ text: code, onCopy });
  const streaming = status === "streaming";
  const tokens = useAgentCodeTokens(code, language);
  const highlighted = useMemo(
    () => new Set(highlightLines),
    [highlightLines],
  );
  let offset = 0;
  const lines = code.split("\n").map((content) => {
    const line = { content, offset };
    offset += content.length + 1;
    return line;
  });

  const renderStreamText = stream && streaming
    ? (value: string, sourceStart: number) => {
        if (!value) return null;
        return splitGraphemes(value).map((part) => {
          const off = sourceStart + part.index;
          return (
            <RegisteredSpan
              key={off}
              streamId={stream.streamId}
              unitKey={`${stream.blockIndex}:c:${off}`}
              off={off}
              end={off}
              config={stream.config}
              host={null}
            >
              {part.value}
            </RegisteredSpan>
          );
        });
      }
    : undefined;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !streaming) return;

    const frame = requestAnimationFrame(() => {
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      viewport.scrollTop = viewport.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  });

  return (
    <div
      data-state={status}
      aria-busy={streaming}
      className={cn(
        "@container w-full overflow-hidden rounded-2xl bg-muted/80 text-sm",
        className,
      )}
    >
      <div className="flex h-10 min-w-0 items-center gap-2.5 px-3">
        <FileCode2
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground/70"
        />
        {filename ? (
          <TruncatedText
            mode="middle"
            className="min-w-0 flex-1 font-mono text-xs text-foreground/80"
            tooltipText={textOfNode(filename)}
          >
            {typeof filename === "string" ? filename : textOfNode(filename)}
          </TruncatedText>
        ) : null}
        <span
          lang="en"
          className="shrink-0 whitespace-nowrap text-[11px] font-medium uppercase tracking-wide text-muted-foreground/55 @max-[380px]:hidden"
        >
          {language}
        </span>
        <span
          aria-label={streaming ? t("writing") : t("ready")}
          className={cn(
            "ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] font-medium",
            streaming
              ? "text-blue-600 dark:text-blue-400"
              : "text-emerald-600 dark:text-emerald-400",
          )}
        >
          <IconSwap id={streaming ? "writing" : "ready"}>
            {streaming ? (
              <LoaderCircle className={cn("size-3", !reduce && "animate-spin")} />
            ) : (
              <Check className="size-3" />
            )}
          </IconSwap>
          <span className="@max-[380px]:sr-only">
            <ActionSwapRollText value={status}>
              {streaming ? t("writing") : t("ready")}
            </ActionSwapRollText>
          </span>
        </span>
        {copyable || onCopy ? (
          <Tooltip content={copied ? t("copied") : t("copy")} side="top">
            <motion.button
              type="button"
              aria-label={copied ? t("copied") : t("copy")}
              onClick={handleCopy}
              whileTap={reduce ? undefined : { scale: 0.95 }}
              transition={SPRING_PRESS}
              className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-background/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <IconSwap id={copied ? "copied" : "copy"}>
                {copied ? (
                  <Check className="size-3.5" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </IconSwap>
            </motion.button>
          </Tooltip>
        ) : null}
      </div>

      <div
        ref={setViewport}
        className="scrollbar-hide overflow-auto border-t border-foreground/[0.06] py-2"
        style={{ maxHeight, ...fade.style }}
      >
        <pre lang="en" className="m-0 min-w-max font-mono text-xs leading-5 text-foreground/85">
          <code lang="en">
            {lines.map((line, index) => {
              const lineNumber = index + 1;
              return (
                <span
                  key={line.offset}
                  className={cn(
                    "grid min-h-5",
                    showLineNumbers
                      ? "grid-cols-[2.75rem_minmax(0,1fr)]"
                      : "grid-cols-1",
                    // Tint plus a 2px edge, like changed lines in File Diff:
                    // a tint alone melts into the panel.
                    highlighted.has(lineNumber) &&
                      "bg-blue-500/10 shadow-[inset_2px_0_0_var(--color-blue-500)]",
                  )}
                >
                  {showLineNumbers ? (
                    <span className="select-none pr-3 text-right tabular-nums text-muted-foreground/35">
                      {lineNumber}
                    </span>
                  ) : null}
                  <AgentCodeLine
                    code={line.content}
                    tokens={tokens?.[index]}
                    className={cn(
                      "pr-4",
                      showLineNumbers ? "pl-1" : "pl-4",
                      wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre",
                    )}
                    renderText={
                      renderStreamText && stream
                        ? (value, startOffset) =>
                            renderStreamText(value, stream.sourceBase + line.offset + startOffset)
                        : undefined
                    }
                  />
                </span>
              );
            })}
          </code>
        </pre>
      </div>
    </div>
  );
}
