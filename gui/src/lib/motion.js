/**
 * Sentinel Motion Core ("Yön Bulmak" — Finding North)
 *
 * Pure constants & geometry live at the top (DOM-independent and unit-tested).
 * Thin WAAPI / FLIP / debug helpers sit below with strict READ -> COMPUTE -> WRITE
 * ordering, AbortSignal support, and guaranteed cleanup for React StrictMode.
 */

import { sharedMotionClock } from "./motionClock.js";

export {
  computeFlip,
  irisEndRadius,
  isRectUsable,
} from "../components/intro/introTimeline.js";

/** Duration tokens (ms) — kept in sync with src/styles/tokens.css */
export const DUR = Object.freeze({
  tick: 90,
  lock: 240,
  move: 420,
  travel: 650,
  search: 1600,
  // Existing utility durations
  instant: 120,
  fast: 180,
  base: 260,
  ambient: 3200,
});

/** Easing tokens — kept in sync with src/styles/tokens.css */
export const EASE = Object.freeze({
  heading: "cubic-bezier(0.2, 0, 0, 1)",
  search: "cubic-bezier(0.37, 0, 0.63, 1)",
  compass: "cubic-bezier(0.3, 0, 0.12, 1)",
  iris: "cubic-bezier(0.65, 0, 0.15, 1)",
  settle: "cubic-bezier(0.3, 0, 0.2, 1)",
  lock: "linear(0, 0.28 8%, 0.64 19%, 0.9 32%, 1.005 44%, 1.02 50%, 1.012 66%, 1.004 82%, 1)",
  lockFallback: "cubic-bezier(0.3, 0, 0.2, 1)",
  out: "cubic-bezier(0.16, 1, 0.3, 1)",
  inOut: "cubic-bezier(0.4, 0, 0.2, 1)",
});

/** Hard physical caps from PLAN_GENEL.md ("en fazla 3° / %2 / 2px") */
export const LOCK_LIMITS = Object.freeze({
  maxPx: 2,
  maxDeg: 3,
  maxScaleDelta: 0.02,
  settleMs: 120,
});

function clampSigned(value, limit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-limit, Math.min(limit, n));
}

function isPositiveFiniteRect(r) {
  return (
    Boolean(r) &&
    Number.isFinite(r.left) &&
    Number.isFinite(r.top) &&
    Number.isFinite(r.width) &&
    Number.isFinite(r.height) &&
    r.width > 0 &&
    r.height > 0
  );
}

/**
 * Computes FLIP invert deltas to map an element currently at `to` visually back to `from`,
 * so animating from the inverted transform to identity moves it smoothly from `from` -> `to`.
 */
export function computeFlipInvert(from, to) {
  if (!isPositiveFiniteRect(from) || !isPositiveFiniteRect(to)) {
    return null;
  }
  const fromCx = from.left + from.width / 2;
  const fromCy = from.top + from.height / 2;
  const toCx = to.left + to.width / 2;
  const toCy = to.top + to.height / 2;
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx <= 0 || sy <= 0) {
    return null;
  }
  return {
    dx: fromCx - toCx,
    dy: fromCy - toCy,
    sx,
    sy,
  };
}

/**
 * Pure keyframe builder for the "kilit tık" tactile lock settle.
 * Clamps overshoot to PLAN_GENEL.md limits (<= 2px, <= 3deg, <= 2% scale)
 * and reserves a 120ms settle tail when duration >= 120ms.
 */
export function buildLockKeyframes({
  x = 0,
  y = 0,
  deg = 0,
  scale = 1,
  overshootX = 0,
  overshootY = 0,
  overshootDeg = 0,
  overshootScale = 0,
  duration = DUR.lock,
} = {}) {
  const dur = Math.max(1, Number.isFinite(Number(duration)) ? Number(duration) : DUR.lock);
  const settleRatio = Math.min(0.8, Math.max(0.2, LOCK_LIMITS.settleMs / dur));
  const peakOffset = Number((1 - settleRatio).toFixed(4));

  const startX = Number.isFinite(Number(x)) ? Number(x) : 0;
  const startY = Number.isFinite(Number(y)) ? Number(y) : 0;
  const startDeg = Number.isFinite(Number(deg)) ? Number(deg) : 0;
  const startScale = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;

  const ox = clampSigned(overshootX, LOCK_LIMITS.maxPx);
  const oy = clampSigned(overshootY, LOCK_LIMITS.maxPx);
  const odeg = clampSigned(overshootDeg, LOCK_LIMITS.maxDeg);
  const oscale = 1 + clampSigned(overshootScale, LOCK_LIMITS.maxScaleDelta);

  const fmt = (tx, ty, r, s) =>
    `translate3d(${tx}px, ${ty}px, 0px) rotate(${r}deg) scale(${s})`;

  return [
    { transform: fmt(startX, startY, startDeg, startScale), offset: 0 },
    { transform: fmt(ox, oy, odeg, oscale), offset: peakOffset },
    { transform: fmt(0, 0, 0, 1), offset: 1 },
  ];
}

// ---------- Environment & Feature Detection ----------

export function prefersReducedMotion(win = typeof window !== "undefined" ? window : null) {
  if (!win || typeof win.matchMedia !== "function") return false;
  return Boolean(win.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

export function isLiteMode(el = null, doc = typeof document !== "undefined" ? document : null) {
  if (el && typeof el.closest === "function" && el.closest(".perf-lite")) {
    return true;
  }
  if (!doc) return false;
  if (doc.documentElement?.classList?.contains("perf-lite")) {
    return true;
  }
  return Boolean(doc.querySelector?.(".app.perf-lite"));
}

export function resolveLockEasing() {
  if (
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("animation-timing-function", "linear(0, 1)")
  ) {
    return EASE.lock;
  }
  return EASE.lockFallback;
}

// ---------- WAAPI / FLIP DOM Helpers ----------

function createNoopHandle(status = "skipped") {
  return {
    finished: Promise.resolve({ status }),
    cancel() {},
    finish() {},
  };
}

/**
 * StrictMode-safe FLIP animation using WAAPI (READ -> COMPUTE -> WRITE).
 * Always clears temporary inline styles on finish, cancel, abort, or error.
 */
export function flip(
  el,
  {
    from = null,
    to = null,
    duration = DUR.move,
    easing = EASE.heading,
    signal = null,
  } = {},
) {
  if (!el || typeof el.animate !== "function") {
    return createNoopHandle("skipped");
  }

  // 1. READ
  if (signal?.aborted || isLiteMode(el) || prefersReducedMotion()) {
    return createNoopHandle("skipped");
  }
  const toRect = to || el.getBoundingClientRect();
  const prevWillChange = el.style?.willChange ?? "";

  // 2. COMPUTE
  const inv = computeFlipInvert(from, toRect);
  if (!inv) {
    return createNoopHandle("skipped");
  }
  const negligible =
    Math.abs(inv.dx) < 0.5 &&
    Math.abs(inv.dy) < 0.5 &&
    Math.abs(inv.sx - 1) < 0.002 &&
    Math.abs(inv.sy - 1) < 0.002;
  if (negligible) {
    return createNoopHandle("skipped");
  }

  const keyframes = [
    {
      transform: `translate3d(${inv.dx}px, ${inv.dy}px, 0px) scale(${inv.sx}, ${inv.sy})`,
    },
    {
      transform: "translate3d(0px, 0px, 0px) scale(1, 1)",
    },
  ];

  // 3. WRITE
  let cleaned = false;
  let anim = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (signal) {
      signal.removeEventListener("abort", handleAbort);
    }
    if (el && el.style) {
      if (prevWillChange) {
        el.style.willChange = prevWillChange;
      } else {
        el.style.removeProperty("will-change");
      }
    }
  };

  const handleAbort = () => {
    if (anim) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    cleanup();
  };

  try {
    if (el.style) {
      el.style.willChange = "transform";
    }
    anim = el.animate(keyframes, {
      duration,
      easing,
      fill: "none",
    });
  } catch {
    cleanup();
    return createNoopHandle("error");
  }

  if (signal) {
    signal.addEventListener("abort", handleAbort, { once: true });
  }

  const finished = anim.finished
    .then(() => {
      cleanup();
      return { status: el.isConnected ? "finished" : "detached" };
    })
    .catch(() => {
      cleanup();
      return { status: "cancelled" };
    });

  return {
    finished,
    cancel() {
      handleAbort();
    },
    finish() {
      if (anim) {
        try {
          anim.finish();
        } catch {
          // ignore
        }
      }
      cleanup();
    },
  };
}

/**
 * Tactile "kilit tık" settle animation (approach, <=2px/3deg/2% overshoot, 120ms settle).
 * No-op in lite mode and static in prefers-reduced-motion.
 */
export function lock(el, opts = {}) {
  const {
    duration = DUR.lock,
    easing = EASE.settle,
    signal = null,
    ...geometry
  } = opts;

  if (!el || typeof el.animate !== "function") {
    return createNoopHandle("skipped");
  }
  if (signal?.aborted || isLiteMode(el) || prefersReducedMotion()) {
    return createNoopHandle("skipped");
  }

  const hasCustomOvershoot =
    geometry.overshootX !== undefined ||
    geometry.overshootY !== undefined ||
    geometry.overshootDeg !== undefined ||
    geometry.overshootScale !== undefined;

  const keyframes = buildLockKeyframes({
    ...geometry,
    overshootScale: hasCustomOvershoot ? geometry.overshootScale ?? 0 : 0.02,
    duration,
  });

  const prevWillChange = el.style?.willChange ?? "";
  let cleaned = false;
  let anim = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (signal) {
      signal.removeEventListener("abort", handleAbort);
    }
    if (el && el.style) {
      if (prevWillChange) {
        el.style.willChange = prevWillChange;
      } else {
        el.style.removeProperty("will-change");
      }
    }
  };

  const handleAbort = () => {
    if (anim) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    cleanup();
  };

  try {
    if (el.style) {
      el.style.willChange = "transform";
    }
    anim = el.animate(keyframes, {
      duration,
      easing,
      fill: "none",
    });
  } catch {
    cleanup();
    return createNoopHandle("error");
  }

  if (signal) {
    signal.addEventListener("abort", handleAbort, { once: true });
  }

  const finished = anim.finished
    .then(() => {
      cleanup();
      return { status: el.isConnected ? "finished" : "detached" };
    })
    .catch(() => {
      cleanup();
      return { status: "cancelled" };
    });

  return {
    finished,
    cancel() {
      handleAbort();
    },
    finish() {
      if (anim) {
        try {
          anim.finish();
        } catch {
          // ignore
        }
      }
      cleanup();
    },
  };
}

// ---------- Canvas rAF Clock Integration (Stage 4: Voice Dial) ----------

/**
 * Clock bridge wired into window.__motion so ?motion-debug=1 freeze/seek/thaw
 * deterministically control both Web Animations and the canvas VoiceDial clock.
 */
export const motionClock = {
  frozen: false,
  timeMs: null,
  now() {
    if (this.frozen && typeof this.timeMs === "number") {
      return this.timeMs;
    }
    return sharedMotionClock.now();
  },
  freeze(ms = null) {
    this.frozen = true;
    this.timeMs = typeof ms === "number" && Number.isFinite(ms) ? ms : this.now();
    sharedMotionClock.pause();
  },
  seek(ms) {
    this.frozen = true;
    const targetMs = Number.isFinite(Number(ms)) ? Number(ms) : 0;
    this.timeMs = targetMs;
    sharedMotionClock.seek(targetMs);
  },
  thaw() {
    this.frozen = false;
    this.timeMs = null;
    sharedMotionClock.setManual(false);
    sharedMotionClock.resume();
  },
};

// ---------- ?motion-debug=1 Harness ----------

export function hasMotionDebugQuery(
  search = typeof window !== "undefined" ? window.location.search : "",
) {
  if (!search) return false;
  try {
    return new URLSearchParams(search).get("motion-debug") === "1";
  } catch {
    return false;
  }
}

export function createMotionDebugController(
  doc = typeof document !== "undefined" ? document : null,
) {
  const listAnimations = () => {
    if (!doc || typeof doc.getAnimations !== "function") return [];
    return doc.getAnimations();
  };

  return {
    freeze() {
      motionClock.freeze();
      const anims = listAnimations();
      for (const anim of anims) {
        try {
          anim.pause();
        } catch {
          // ignore
        }
      }
      return anims.length;
    },
    seek(ms) {
      const targetMs = Number.isFinite(Number(ms)) ? Number(ms) : 0;
      motionClock.seek(targetMs);
      const anims = listAnimations();
      for (const anim of anims) {
        try {
          anim.pause();
          anim.currentTime = targetMs;
        } catch {
          // ignore
        }
      }
      return anims.length;
    },
    thaw() {
      motionClock.thaw();
      const anims = listAnimations();
      for (const anim of anims) {
        try {
          anim.play();
        } catch {
          // ignore
        }
      }
      return anims.length;
    },
  };
}

export function installMotionDebug(
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
) {
  if (!win || !hasMotionDebugQuery(win.location?.search)) {
    return null;
  }
  const controller = createMotionDebugController(doc);
  win.__motion = controller;
  return controller;
}
