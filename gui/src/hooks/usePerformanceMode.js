import { useCallback, useEffect, useRef, useState } from "react";
import { useLocalStorage } from "./useLocalStorage.js";

const PERF_STORAGE_KEY = "sentinel-perf";
const PERF_VALUES = ["auto", "full", "lite"];

const INITIAL_DELAY_MS = 2000;
const VISIBILITY_COOLDOWN_MS = 1000;
const SAMPLE_FRAMES = 30;
const MEDIAN_THRESHOLD_MS = 28;
const LONG_FRAME_MS = 50;
const LONG_FRAME_RATIO = 0.3;
const CONSECUTIVE_SLOW_LIMIT = 2;
const FOLLOWUP_DELAY_MS = 1000;
const RESIZE_DEBOUNCE_MS = 350;
const INTERACTION_DELAY_MS = 300;
const MIN_SAMPLE_GAP_MS = 2000;

function isPerfMode(value) {
  return PERF_VALUES.includes(value);
}

function hasLiteQuery() {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("lite") === "1";
  } catch {
    return false;
  }
}

function isDocumentHidden() {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

function computeMedian(sorted) {
  const len = sorted.length;
  if (len === 0) return 0;
  const mid = len >> 1;
  return len % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function isWindowSlow(deltas) {
  if (deltas.length === 0) return false;
  const sorted = deltas.slice().sort((a, b) => a - b);
  const median = computeMedian(sorted);
  let longCount = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i] > LONG_FRAME_MS) {
      longCount += 1;
    }
  }
  const longRatio = longCount / sorted.length;
  return median > MEDIAN_THRESHOLD_MS || longRatio > LONG_FRAME_RATIO;
}

export function usePerformanceMode() {
  const [perfMode, setStoredPerfMode] = useLocalStorage(
    PERF_STORAGE_KEY,
    "auto",
    isPerfMode,
  );
  const [liteQuery] = useState(hasLiteQuery);
  const [autoLite, setAutoLite] = useState(false);
  const [isPaused, setIsPaused] = useState(isDocumentHidden);

  const visibleSinceRef = useRef(
    typeof performance !== "undefined" ? performance.now() : 0,
  );
  const scheduleSampleRef = useRef(null);

  const setPerfMode = useCallback(
    (next) => {
      const normalized = isPerfMode(next) ? next : "auto";
      setStoredPerfMode(normalized);
      setAutoLite(false);
    },
    [setStoredPerfMode],
  );

  // Sync document.visibilitychange -> isPaused & cooldown timestamp
  useEffect(() => {
    if (typeof document === "undefined") return undefined;

    function handleVisibilityChange() {
      const hidden = Boolean(document.hidden);
      setIsPaused(hidden);
      if (!hidden && typeof performance !== "undefined") {
        visibleSinceRef.current = performance.now();
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const isLite =
    perfMode === "lite" || (perfMode === "auto" && (autoLite || liteQuery));

  // Sampled frame-time detection (auto mode ONLY; zero continuous background rAF)
  useEffect(() => {
    scheduleSampleRef.current = null;

    if (perfMode !== "auto" || autoLite || liteQuery) return undefined;
    if (
      typeof window === "undefined" ||
      typeof document === "undefined" ||
      typeof requestAnimationFrame !== "function"
    ) {
      return undefined;
    }

    let cancelled = false;
    let rafId = null;
    let sampleTimerId = null;
    let resizeTimerId = null;
    let consecutiveSlow = 0;
    let initialCompleted = false;
    let lastSampleEnd = 0;
    const mountedAt = performance.now();

    function cancelPendingSample() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (sampleTimerId !== null) {
        clearTimeout(sampleTimerId);
        sampleTimerId = null;
      }
    }

    function cancelAll() {
      cancelPendingSample();
      if (resizeTimerId !== null) {
        clearTimeout(resizeTimerId);
        resizeTimerId = null;
      }
    }

    function getCooldownRemaining() {
      const elapsed = performance.now() - visibleSinceRef.current;
      return elapsed < VISIBILITY_COOLDOWN_MS
        ? VISIBILITY_COOLDOWN_MS - elapsed
        : 0;
    }

    function startWindow() {
      if (cancelled || document.hidden || rafId !== null) return;

      const cooldown = getCooldownRemaining();
      if (cooldown > 0) {
        scheduleWindow(cooldown);
        return;
      }

      let prevTs = null;
      const deltas = [];

      function tick(ts) {
        if (cancelled || document.hidden) {
          rafId = null;
          return;
        }

        if (getCooldownRemaining() > 0) {
          rafId = null;
          scheduleWindow(getCooldownRemaining());
          return;
        }

        if (prevTs !== null) {
          deltas.push(ts - prevTs);
        }
        prevTs = ts;

        if (deltas.length < SAMPLE_FRAMES) {
          rafId = requestAnimationFrame(tick);
          return;
        }

        rafId = null;
        initialCompleted = true;
        lastSampleEnd = performance.now();

        if (isWindowSlow(deltas)) {
          consecutiveSlow += 1;
          if (consecutiveSlow >= CONSECUTIVE_SLOW_LIMIT) {
            setAutoLite(true);
            return;
          }
          scheduleWindow(FOLLOWUP_DELAY_MS);
        } else {
          consecutiveSlow = 0;
        }
      }

      rafId = requestAnimationFrame(tick);
    }

    function scheduleWindow(delayMs) {
      if (cancelled || document.hidden) return;
      if (rafId !== null || sampleTimerId !== null) return;

      const waitMs = Math.max(delayMs, getCooldownRemaining());
      sampleTimerId = setTimeout(() => {
        sampleTimerId = null;
        startWindow();
      }, waitMs);
    }

    function requestInteractionSample(delayMs = INTERACTION_DELAY_MS) {
      if (cancelled || document.hidden) return;
      if (!initialCompleted) return;
      if (performance.now() - lastSampleEnd < MIN_SAMPLE_GAP_MS) return;
      scheduleWindow(delayMs);
    }

    function handleVisibilityChange() {
      if (document.hidden) {
        consecutiveSlow = 0;
        cancelAll();
        return;
      }

      visibleSinceRef.current = performance.now();
      if (!initialCompleted) {
        const elapsedSinceMount = performance.now() - mountedAt;
        const remainingInitial = Math.max(0, INITIAL_DELAY_MS - elapsedSinceMount);
        scheduleWindow(Math.max(remainingInitial, VISIBILITY_COOLDOWN_MS));
      }
    }

    function handleResize() {
      if (cancelled || document.hidden || !initialCompleted) return;
      if (resizeTimerId !== null) {
        clearTimeout(resizeTimerId);
      }
      resizeTimerId = setTimeout(() => {
        resizeTimerId = null;
        requestInteractionSample(0);
      }, RESIZE_DEBOUNCE_MS);
    }

    scheduleSampleRef.current = () => {
      requestInteractionSample(INTERACTION_DELAY_MS);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("resize", handleResize, { passive: true });

    if (!document.hidden) {
      scheduleWindow(INITIAL_DELAY_MS);
    }

    return () => {
      cancelled = true;
      scheduleSampleRef.current = null;
      cancelAll();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("resize", handleResize);
    };
  }, [perfMode, autoLite, liteQuery]);

  const triggerSample = useCallback(() => {
    scheduleSampleRef.current?.();
  }, []);

  return {
    perfMode,
    setPerfMode,
    isLite,
    autoLite,
    isPaused,
    triggerSample,
  };
}
