import { useEffect, useRef, useState } from "react";
import { isLiteMode, prefersReducedMotion } from "../lib/motion.js";

/**
 * Pure helper: computes effective exit duration (0 in lite or reduced-motion).
 */
export function resolveEffectiveExitMs(
  exitMs,
  { isLite = false, reducedMotion = false } = {},
) {
  if (isLite || reducedMotion) return 0;
  const n = Number(exitMs);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Pure helper: initial { mounted, phase } state for useExitPhase.
 */
export function getInitialExitState(isOpen) {
  return isOpen
    ? { mounted: true, phase: "enter" }
    : { mounted: false, phase: "exit" };
}

/**
 * Pure finite-state transition function for symmetric enter/open/exit lifecycle.
 * Phases stay strictly within "enter" | "open" | "exit".
 */
export function transitionExitState(state, event) {
  switch (event?.type) {
    case "OPEN": {
      if (!state.mounted) {
        return { mounted: true, phase: "enter" };
      }
      if (state.phase === "exit") {
        // Rapid re-open during exit phase cancels unmount and restores open state
        return { mounted: true, phase: "open" };
      }
      return state;
    }

    case "ENTER_SETTLED": {
      if (state.mounted && state.phase === "enter") {
        return { mounted: true, phase: "open" };
      }
      return state;
    }

    case "CLOSE": {
      if (!state.mounted) {
        return state;
      }
      const exitMs = Number(event.exitMs) || 0;
      if (exitMs <= 0) {
        return { mounted: false, phase: "exit" };
      }
      if (state.phase === "exit") {
        return state;
      }
      return { mounted: true, phase: "exit" };
    }

    case "EXIT_DONE": {
      if (state.mounted && state.phase === "exit") {
        return { mounted: false, phase: "exit" };
      }
      return state;
    }

    default:
      return state;
  }
}

/**
 * Keeps a component mounted for `exitMs` after `isOpen` turns false so exit
 * animations can complete symmetrically before unmount.
 *
 * Returns `{ mounted, phase }` where `phase` is `"enter" | "open" | "exit"`.
 * In lite mode or `prefers-reduced-motion: reduce`, exitMs collapses to 0.
 * Safe under React StrictMode and rapid open-close-open toggles.
 */
export function useExitPhase(isOpen, exitMs = 200, { isLite } = {}) {
  const [state, setState] = useState(() => getInitialExitState(Boolean(isOpen)));
  const mountedRef = useRef(state.mounted);
  mountedRef.current = state.mounted;

  const effectiveLite = typeof isLite === "boolean" ? isLite : isLiteMode();
  const effectiveExitMs = resolveEffectiveExitMs(exitMs, {
    isLite: effectiveLite,
    reducedMotion: prefersReducedMotion(),
  });

  useEffect(() => {
    let rafId = null;
    let timerId = null;

    if (isOpen) {
      setState((prev) => transitionExitState(prev, { type: "OPEN" }));
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          setState((prev) => transitionExitState(prev, { type: "ENTER_SETTLED" }));
        });
      } else {
        setState((prev) => transitionExitState(prev, { type: "ENTER_SETTLED" }));
      }
    } else if (mountedRef.current) {
      setState((prev) =>
        transitionExitState(prev, { type: "CLOSE", exitMs: effectiveExitMs }),
      );
      if (effectiveExitMs > 0 && typeof window !== "undefined") {
        timerId = window.setTimeout(() => {
          timerId = null;
          setState((prev) => transitionExitState(prev, { type: "EXIT_DONE" }));
        }, effectiveExitMs);
      }
    }

    return () => {
      if (rafId !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafId);
      }
      if (timerId !== null && typeof window !== "undefined") {
        window.clearTimeout(timerId);
      }
    };
  }, [isOpen, effectiveExitMs]);

  const mounted = isOpen
    ? true
    : effectiveExitMs <= 0
      ? false
      : state.mounted;
  const phase = isOpen
    ? state.mounted
      ? state.phase === "exit"
        ? "open"
        : state.phase
      : "enter"
    : "exit";

  return { mounted, phase };
}
