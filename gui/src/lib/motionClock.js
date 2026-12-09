/**
 * Deterministic Motion Clock for Canvas 2D & JS-driven animations (Stage 4: Voice Dial).
 *
 * Default mode uses a single shared requestAnimationFrame loop throttled to <= 30 fps.
 * Under `?clock=manual` or `window.__SENTINEL_CLOCK__` (pre-set to `true` / `{ manual: true }`),
 * rAF is completely disabled and callers step deterministically via `clock.advance(ms)`
 * or `clock.seek(ms)` using fixed `dt` increments.
 */

export const DEFAULT_MAX_FPS = 30;
export const DEFAULT_STEP_MS = 1000 / DEFAULT_MAX_FPS;
const MAX_AUTO_DT_SEC = 0.1;
const EPS = 1e-6;

export function isManualClockQuery(
  search = typeof window !== "undefined" ? window.location?.search || "" : "",
) {
  if (!search) return false;
  try {
    return new URLSearchParams(search).get("clock") === "manual";
  } catch {
    return false;
  }
}

export function detectManualClock(
  win = typeof window !== "undefined" ? window : null,
) {
  if (!win) return false;
  if (isManualClockQuery(win.location?.search || "")) {
    return true;
  }
  const existing = win.__SENTINEL_CLOCK__;
  if (existing === true) return true;
  if (existing && typeof existing === "object" && existing.manual === true) {
    return true;
  }
  return false;
}

export function createMotionClock({
  manual = false,
  maxFps = DEFAULT_MAX_FPS,
  defaultStepMs = DEFAULT_STEP_MS,
  now = () =>
    typeof performance !== "undefined" ? performance.now() : Date.now(),
  raf = (cb) =>
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(cb)
      : null,
  cancelRaf = (id) => {
    if (typeof cancelAnimationFrame === "function" && id !== null) {
      cancelAnimationFrame(id);
    }
  },
} = {}) {
  const frameIntervalMs = maxFps > 0 ? 1000 / maxFps : 0;
  const subscribers = new Map(); // onTick -> { onTick, onReset }

  let isManualMode = Boolean(manual);
  let isPausedState = false;
  let rafId = null;
  let lastTickNow = 0;
  let lastDrawNow = 0;
  let currentMs = 0;

  function stopRaf() {
    if (rafId !== null) {
      cancelRaf(rafId);
      rafId = null;
    }
  }

  function isHiddenDocument() {
    return typeof document !== "undefined" && Boolean(document.hidden);
  }

  function notifyTick(dtMs, nowMs, manualFlag) {
    const dtSec = dtMs / 1000;
    const payload = { nowMs, dtSec, dtMs, manual: manualFlag };
    for (const entry of [...subscribers.values()]) {
      entry.onTick(payload);
    }
  }

  function frame(frameNow) {
    if (
      isManualMode ||
      isPausedState ||
      subscribers.size === 0 ||
      isHiddenDocument()
    ) {
      rafId = null;
      return;
    }

    rafId = raf(frame);

    if (
      frameIntervalMs > 0 &&
      lastDrawNow > 0 &&
      frameNow - lastDrawNow < frameIntervalMs - 1
    ) {
      return;
    }

    const rawDtSec =
      lastTickNow > 0 ? Math.max(0, (frameNow - lastTickNow) / 1000) : 0;
    const dtSec = Math.min(rawDtSec, MAX_AUTO_DT_SEC);
    lastTickNow = frameNow;
    lastDrawNow = frameNow;
    currentMs += dtSec * 1000;

    notifyTick(dtSec * 1000, currentMs, false);
  }

  function maybeStartRaf() {
    if (
      isManualMode ||
      isPausedState ||
      subscribers.size === 0 ||
      rafId !== null ||
      isHiddenDocument()
    ) {
      return;
    }
    lastTickNow = now();
    lastDrawNow = 0;
    rafId = raf(frame);
  }

  const clock = {
    get manual() {
      return isManualMode;
    },

    subscribe(onTick, { onReset = null } = {}) {
      if (typeof onTick !== "function") {
        return () => {};
      }
      subscribers.set(onTick, { onTick, onReset });
      maybeStartRaf();
      return () => {
        subscribers.delete(onTick);
        if (subscribers.size === 0) {
          stopRaf();
        }
      };
    },

    setManual(nextManual) {
      const next = Boolean(nextManual);
      if (isManualMode === next) {
        if (next) stopRaf();
        return;
      }
      isManualMode = next;
      if (isManualMode) {
        stopRaf();
      } else {
        maybeStartRaf();
      }
    },

    pause() {
      isPausedState = true;
      stopRaf();
    },

    resume() {
      isPausedState = false;
      maybeStartRaf();
    },

    advance(ms, stepMs = defaultStepMs) {
      const targetDelta = Number(ms);
      const step =
        Number.isFinite(Number(stepMs)) && Number(stepMs) > 0
          ? Number(stepMs)
          : defaultStepMs;

      isManualMode = true;
      stopRaf();

      if (!Number.isFinite(targetDelta) || targetDelta <= 0) {
        notifyTick(0, currentMs, true);
        return currentMs;
      }

      let remaining = targetDelta;
      while (remaining > EPS) {
        const dt = remaining > step + EPS ? step : remaining;
        currentMs += dt;
        remaining -= dt;
        notifyTick(dt, currentMs, true);
      }
      return currentMs;
    },

    seek(targetMs, stepMs = defaultStepMs) {
      const target = Math.max(0, Number.isFinite(Number(targetMs)) ? Number(targetMs) : 0);
      isManualMode = true;
      stopRaf();

      if (target < currentMs - EPS) {
        currentMs = 0;
        for (const entry of [...subscribers.values()]) {
          entry.onReset?.();
        }
        return clock.advance(target, stepMs);
      }
      return clock.advance(target - currentMs, stepMs);
    },

    reset() {
      currentMs = 0;
      for (const entry of [...subscribers.values()]) {
        entry.onReset?.();
      }
      notifyTick(0, 0, isManualMode);
      return 0;
    },

    now() {
      if (isManualMode || isPausedState) {
        return currentMs;
      }
      return now();
    },

    getTimeMs() {
      return currentMs;
    },

    isManual() {
      return isManualMode;
    },

    isPaused() {
      return isPausedState;
    },

    isRafActive() {
      return rafId !== null;
    },

    getSubscriberCount() {
      return subscribers.size;
    },

    dispose() {
      stopRaf();
      subscribers.clear();
    },
  };

  return clock;
}

export const sharedMotionClock = createMotionClock({
  manual: detectManualClock(),
});

let visibilityListenerAttached = false;

export function installMotionClock(
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
) {
  if (!win) return sharedMotionClock;

  if (detectManualClock(win)) {
    sharedMotionClock.setManual(true);
  }

  if (doc && !visibilityListenerAttached && typeof doc.addEventListener === "function") {
    visibilityListenerAttached = true;
    doc.addEventListener("visibilitychange", () => {
      if (doc.hidden) {
        sharedMotionClock.pause();
      } else {
        sharedMotionClock.resume();
      }
    });
  }

  win.__SENTINEL_CLOCK__ = sharedMotionClock;
  return sharedMotionClock;
}
