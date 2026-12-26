"use client";
// beui.dev/components/motion/morphing-modal

import {
  AnimatePresence,
  motion,
  useReducedMotion,
} from "motion/react";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { EASE_ENTER, EASE_EXIT } from "@/lib/ease";
import { focusablesIn } from "@/lib/focusable";
import { useFocusTrap } from "@/lib/hooks/use-focus-trap";
import { useMessages } from "@/lib/i18n";
import {
  effectiveMs,
  panelSpringSpec,
  springEase,
  useMotionReplay,
  useMotionTokens,
} from "@/lib/motion-tokens";
import { PresenceGate } from "@/lib/presence-gate";
import { useRecede } from "@/lib/recede";
import { useScrollLock } from "@/lib/scroll-lock";
import { cn } from "@/lib/utils";

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const morphingModalMessages = {
  close: "Close modal",
};

export type MorphingModalMessages = typeof morphingModalMessages;

export interface MorphingModalProps {
  /** Which view is currently shown. `null` closes the modal. */
  viewId: string | null;
  /** Called on Escape or a backdrop press. Set `viewId` to null to close. */
  onClose: () => void;
  children: ReactNode;
  /** "bottom" anchors to the viewport bottom (mobile-like). "center" centers vertically. */
  placement?: "bottom" | "center";
  /**
   * Accessible name for the dialog. Without it, the dialog is named by the
   * first heading in the current view.
   */
  ariaLabel?: string;
  /** Classes merged onto the dialog panel. */
  className?: string;
  /** Whether content behind the modal scales and blurs back. Default: true */
  recede?: boolean;
  /** Override any built-in string. */
  labels?: Partial<MorphingModalMessages>;
}

export function MorphingModal({
  viewId,
  onClose,
  children,
  placement = "bottom",
  ariaLabel,
  className,
  recede = true,
  labels,
}: MorphingModalProps) {
  const t = useMessages("morphingModal", morphingModalMessages, labels);
  const open = viewId !== null;
  const reduce = useReducedMotion() ?? false;
  const tokens = useMotionTokens();
  const panelRef = useRef<HTMLDivElement>(null);
  const uid = useId();
  const [headingId, setHeadingId] = useState<string>();
  const [nonce, setNonce] = useState(0);
  useMotionReplay("panel", () => setNonce((value) => value + 1));
  useRecede(open && recede);

  // Focus moves into the panel on open, Tab stays inside it, Escape closes,
  // and focus returns to the opener on close.
  useFocusTrap(open, panelRef, { onEscape: onClose });

  // The current view, not the one still fading out under it.
  const currentView = () =>
    Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>("[data-view]") ?? [],
    ).find((element) => element.dataset.view === viewId);

  // Name the dialog by the current view's first heading unless a label is set.
  useLayoutEffect(() => {
    if (!viewId || ariaLabel) return;
    const heading = currentView()?.querySelector<HTMLElement>(
      "h1, h2, h3, h4, h5, h6",
    );
    if (heading && !heading.id) heading.id = `${uid}-${viewId}-title`;
    setHeadingId(heading?.id);
  });

  // The focused control leaves with the old view, so a view change hands focus
  // to the first control of the new one.
  const shownView = useRef(viewId);
  useEffect(() => {
    const previous = shownView.current;
    shownView.current = viewId;
    if (!viewId || !previous || previous === viewId) return;
    const panel = panelRef.current;
    const active = document.activeElement;
    if (!panel || (active && active !== document.body && !panel.contains(active)))
      return;
    const view = currentView();
    (focusablesIn(view ?? null)[0] ?? panel).focus({ preventScroll: true });
  });
  // Panel preset 2c: origin centre, 8px down, start scale 0.94, damping ratio
  // from the tokens sampled into a spring; opacity finishes in about half.
  const panelDuration = effectiveMs("panel", tokens.panel.duration, tokens);
  const panelSpec = panelSpringSpec(tokens.panel.damping, panelDuration);
  const panelEase = springEase(panelSpec);
  const panelOpacity = effectiveMs("panel", 80, tokens);
  const panelExit = effectiveMs("panel", 150, tokens);
  const enterY = reduce ? 0 : placement === "bottom" ? 24 : 8;
  const enterScale = reduce ? 1 : placement === "bottom" ? 1 : tokens.panel.scale;
  // Content inside the panel starts 20-30ms later, sliding 6-10px into place.
  const contentDelay = effectiveMs("page", tokens.page.stagger, tokens);
  const contentDuration = effectiveMs("page", tokens.page.duration, tokens);
  const contentOpacity = effectiveMs("page", 160, tokens);
  const contentExit = effectiveMs("page", 120, tokens);
  const contentOffset = tokens.page.offset;

  useScrollLock(open);

  // Mounted only while open, and while open the chrome is two fixed siblings
  // rather than one wrapper: the backdrop spans the viewport edges but carries
  // the scrim colour, and the layer positioning the panel sits inset off every
  // edge (`inset-4`, with the bottom placement's `pb-4` on top of it). Both hang
  // off `PresenceGate`, so interaction releases in the same commit that starts
  // the exit rather than when it ends - `open` is already false for those
  // frames.
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <PresenceGate key="backdrop">
          {({ gate }) => (
            <motion.button
              type="button"
              aria-label={t("close")}
              // Outside the panel, so the focus trap never lands on it; it is
              // a pointer target, and Escape closes from the keyboard.
              tabIndex={-1}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              // The scrim clears faster than it settles, like the panel.
              exit={{ opacity: 0, transition: { duration: panelExit / 1000, ease: EASE_EXIT } }}
              transition={{ duration: panelOpacity / 1000, ease: "easeOut" }}
              {...gate}
              onClick={onClose}
              className="pointer-events-auto fixed inset-0 z-[80] bg-background/5 [backdrop-filter:blur(10px)_saturate(140%)] [-webkit-backdrop-filter:blur(10px)_saturate(140%)]"
            />
          )}
        </PresenceGate>
      ) : null}

      {open ? (
        <PresenceGate key="panel-layer">
          {({ isPresent, gate }) => (
            // The layer itself never takes pointer events, so it carries
            // `inert` alone rather than the gate's pointer-events value.
            <div
              inert={!isPresent}
              className={cn(
                "pointer-events-none fixed inset-4 z-[80] flex justify-center",
                placement === "bottom" ? "items-end pb-4" : "items-center",
              )}
            >
              <motion.div
                key={`panel-${nonce}`}
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label={ariaLabel}
                aria-labelledby={ariaLabel ? undefined : headingId}
                tabIndex={-1}
                layout
                initial={reduce ? { opacity: 0 } : { opacity: 0, y: enterY, scale: enterScale }}
                animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: panelExit / 1000, ease: EASE_EXIT } }
                    : {
                        opacity: 0,
                        y: enterY * 0.5,
                        scale: 0.98,
                        transition: { duration: panelExit / 1000, ease: EASE_EXIT },
                      }
                }
                transition={
                  reduce
                    ? { duration: panelOpacity / 1000, ease: "easeOut" }
                    : {
                        opacity: { duration: panelOpacity / 1000, ease: "easeOut" },
                        y: { duration: panelDuration / 1000, ease: panelEase },
                        scale: { duration: panelDuration / 1000, ease: panelEase },
                        layout: { duration: panelDuration / 1000, ease: panelEase },
                      }
                }
                {...gate}
                style={{ ...gate.style, transformOrigin: "center" }}
                className={cn(
                  "pointer-events-auto relative flex max-h-[calc(100dvh-3rem)] w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl outline-none",
                  className,
                )}
              >
                <motion.div layout="position" className="min-h-0 overflow-y-auto overscroll-contain p-5">
                  <AnimatePresence mode="popLayout" initial={false}>
                    {/* The motion element is the direct child so popLayout can
                        take its ref and lift the outgoing view out of flow;
                        otherwise both views stack for the exit and the panel
                        briefly grows to their combined height. */}
                    <motion.div
                      key={viewId}
                      data-view={viewId}
                      initial={
                        reduce
                          ? { opacity: 0 }
                          : { opacity: 0, y: contentOffset }
                      }
                      animate={
                        reduce
                          ? {
                              opacity: 1,
                              transition: {
                                duration: contentOpacity / 1000,
                                ease: "easeOut",
                              },
                            }
                          : {
                              opacity: 1,
                              y: 0,
                              transition: {
                                y: {
                                  duration: contentDuration / 1000,
                                  ease: EASE_ENTER,
                                  delay: contentDelay / 1000,
                                },
                                opacity: {
                                  duration: contentOpacity / 1000,
                                  ease: "easeOut",
                                  delay: contentDelay / 1000,
                                },
                              },
                            }
                      }
                      exit={
                        reduce
                          ? {
                              opacity: 0,
                              transition: {
                                duration: contentExit / 1000,
                                ease: EASE_EXIT,
                              },
                            }
                          : {
                              opacity: 0,
                              y: -contentOffset,
                              transition: {
                                duration: contentExit / 1000,
                                ease: EASE_EXIT,
                              },
                            }
                      }
                    >
                      <PresenceGate>
                        {({ isPresent: viewPresent }) => (
                          // The outgoing view stays for its exit; inert keeps
                          // the trap and assistive technology on the incoming one.
                          <div inert={!viewPresent}>{children}</div>
                        )}
                      </PresenceGate>
                    </motion.div>
                  </AnimatePresence>
                </motion.div>
              </motion.div>
            </div>
          )}
        </PresenceGate>
      ) : null}
    </AnimatePresence>
  );
}
