/**
 * Pure geometry, state machine, physics stepping, and Canvas 2D renderer for VoiceDial.
 *
 * Zero DOM / React dependencies in geometry & stepDial so every state transition,
 * tick length mapping, lock overshoot cap, and deterministic fixed-dt trajectory
 * can be unit-tested in Node.
 *
 * Design rules (PLAN_GENEL.md & GOREV_14.md):
 * - 60 ticks: 4 cardinal (North k=0 fixed reference) + 56 minor ticks.
 * - S-cane emblem needle at center (reusing Emblem.jsx 64x64 viewBox geometry).
 * - Four states + idle:
 *   - idle: calm upright resting at North (0deg)
 *   - listening: 60 ticks react smoothly (fast attack, slow release) in length + opacity;
 *     needle rests pointing down toward transcript (-22deg); outer ring tilts <= +/-4deg with audio.
 *   - thinking: ticks gather uniformly short; thin scan arc sweeps at constant speed;
 *     needle performs damped search oscillation (1600ms cycle, --ease-search feel).
 *   - tool (activeTools non-empty): hollow waypoint dot on ring; needle turns toward it;
 *     on completion dot fills + single small "kilit tik" overshoot (<= 3deg) + settle, then fades.
 *   - speaking: needle locks to North (0deg) with "kilit tik", sonar waves emit from cane tip,
 *     ticks breathe with output level, North tick & cane tip glow --live (amber) ONLY here.
 */

export const DIAL_TICK_COUNT = 60;
export const DIAL_CARDINAL_INDICES = Object.freeze([0, 15, 30, 45]);
export const DIAL_MAX_FPS = 30;
export const DIAL_FRAME_INTERVAL_MS = 1000 / DIAL_MAX_FPS;
export const DIAL_MAX_DPR = 2;

export const DIAL_SEARCH_PERIOD_SEC = 1.6; // matches --dur-search (1600ms)
export const DIAL_LOCK_DURATION_SEC = 0.24; // matches --dur-lock (240ms)
export const DIAL_LOCK_SETTLE_SEC = 0.12; // matches LOCK_LIMITS.settleMs (120ms)
export const DIAL_LOCK_MAX_OVERSHOOT_DEG = 2.4; // strictly <= 3deg (PLAN_GENEL.md)
export const DIAL_RING_TILT_MAX_DEG = 4.0; // strictly <= +/-4deg (GOREV_14.md)
export const DIAL_TRANSITION_TAU_SEC = 0.085; // smooth >= 120ms transition (90% in ~195ms)

export const DIAL_LEVEL_ATTACK_RATE = 22.0; // fast attack (~45ms tau)
export const DIAL_LEVEL_RELEASE_RATE = 4.6; // slow release (~217ms tau)

export const DIAL_ANGLES = Object.freeze({
  idle: 0,
  listening: -22, // sensing tip points straight down toward transcript (matches ChatEmptyState)
  thinkingStatic: -14, // static fallback posture for lite / reduced-motion
  speaking: 0, // locked to North
});

// Sensing tip rests at ~202.18deg clockwise from North when cane rotation is 0deg
export const DIAL_CANE_TIP_REST_BEARING_DEG = 202.18;

// Tool waypoint bearings on the lower compass arc so the glowing sensing tip aims directly at each waypoint
export const DIAL_TOOL_BEARINGS = Object.freeze([244, 146, 268, 122, 224]);

export function needleAngleForTipBearing(bearingDeg) {
  const raw = ((((bearingDeg - DIAL_CANE_TIP_REST_BEARING_DEG) % 360) + 540) % 360) - 180;
  return Number(raw.toFixed(2));
}

// Exact cubic Bezier segments from Emblem.jsx CANE_PATH_DEFAULT (64x64 viewBox)
export const DIAL_CANE_START = Object.freeze({ x: 42.4, y: 19.46 });
export const DIAL_CANE_CUBICS = Object.freeze([
  Object.freeze([44.6, 12.81, 30.46, 8.4, 28.05, 15.83]),
  Object.freeze([26.26, 21.35, 37.92, 26.13, 35.57, 33.37]),
  Object.freeze([33.72, 39.09, 28.57, 45.57, 24.16, 51.23]),
]);
export const DIAL_CANE_TIP = Object.freeze({ x: 24.16, y: 51.23 });

const VALID_MODES = new Set(["idle", "listening", "thinking", "speaking"]);
const ALL_WEIGHT_KEYS = ["idle", "listening", "thinking", "tool", "speaking"];

// Precomputed unit vectors for 60 ticks (k=0 is North: sin=0, cos=1 -> (0, -1))
export const DIAL_TICK_UNIT_VECTORS = Object.freeze(
  Array.from({ length: DIAL_TICK_COUNT }, (_, k) => {
    const deg = k * 6;
    const rad = (deg * Math.PI) / 180;
    return Object.freeze({
      k,
      deg,
      rad,
      sin: Math.sin(rad),
      cos: Math.cos(rad),
      isCardinal: k % 15 === 0,
      isNorth: k === 0,
    });
  }),
);

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return clamp(n, 0, 1);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function expBlend(dtSec, tauSec) {
  if (dtSec <= 0) return 0;
  return 1 - Math.exp(-dtSec / tauSec);
}

function sineEaseInOut(t) {
  const u = clamp01(t);
  return 0.5 - 0.5 * Math.cos(Math.PI * u);
}

/**
 * Pure cubic-bezier evaluator matching --ease-compass: cubic-bezier(0.3, 0, 0.12, 1).
 */
export function evaluateCompassEase(t) {
  const x = clamp01(t);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const x1 = 0.3;
  const y1 = 0.0;
  const x2 = 0.12;
  const y2 = 1.0;

  const sampleX = (u) => {
    const inv = 1 - u;
    return 3 * inv * inv * u * x1 + 3 * inv * u * u * x2 + u * u * u;
  };
  const sampleDX = (u) => {
    const inv = 1 - u;
    return 3 * inv * inv * x1 + 6 * inv * u * (x2 - x1) + 3 * u * u * (1 - x2);
  };
  const sampleY = (u) => {
    const inv = 1 - u;
    return 3 * inv * inv * u * y1 + 3 * inv * u * u * y2 + u * u * u;
  };

  let u = x;
  for (let i = 0; i < 6; i += 1) {
    const err = sampleX(u) - x;
    if (Math.abs(err) < 1e-5) break;
    const dx = sampleDX(u);
    if (Math.abs(dx) < 1e-6) break;
    u = clamp(u - err / dx, 0, 1);
  }
  return clamp01(sampleY(u));
}

export const DIAL_BLOOM_DEFAULT_SEC = 0.42; // 420ms (--dur-move)

/**
 * Computes per-tick outward bloom factor [0..1] for 60 ticks expanding from center.
 * North (k=0) leads, cascading symmetrically down East/West to South (k=30) with --ease-compass.
 */
export function computeTickBloomProgress(
  tickIndex,
  bloomElapsedSec,
  bloomDurationSec = DIAL_BLOOM_DEFAULT_SEC,
) {
  const dur = Math.max(0.05, Number(bloomDurationSec) || DIAL_BLOOM_DEFAULT_SEC);
  const elapsed = Math.max(0, Number(bloomElapsedSec) || 0);
  if (elapsed <= 0) return 0;
  if (elapsed >= dur) return 1;

  const k = ((Math.round(tickIndex) % DIAL_TICK_COUNT) + DIAL_TICK_COUNT) % DIAL_TICK_COUNT;
  const distSteps = Math.min(k, DIAL_TICK_COUNT - k); // 0 (North) .. 30 (South)
  const staggerSpread = dur * 0.43;
  const perTickDur = Math.max(0.02, dur - staggerSpread);
  const startSec = (distSteps / 30) * staggerSpread;
  const localT = clamp01((elapsed - startSec) / perTickDur);
  return evaluateCompassEase(localT);
}

function angularDistanceDeg(a, b) {
  const diff = ((((a - b) % 360) + 540) % 360) - 180;
  return Math.abs(diff);
}

function mixRgb(a, b, t) {
  const u = clamp01(t);
  return [
    Math.round(lerp(a[0], b[0], u)),
    Math.round(lerp(a[1], b[1], u)),
    Math.round(lerp(a[2], b[2], u)),
  ];
}

function rgba(rgb, alpha) {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${clamp01(alpha).toFixed(3)})`;
}

/**
 * Pure canvas dimension & radial bounds calculator (DPR-aware, zero clipping).
 */
export function computeDialCanvasMetrics(visualCssPx, rawDpr = 1) {
  const safeVisual = Math.max(120, Math.round(Number(visualCssPx) || 260));
  const dpr = clamp(Number(rawDpr) || 1, 1, DIAL_MAX_DPR);
  const backingPx = Math.round(safeVisual * dpr);
  const center = safeVisual * 0.5;
  const ringRadius = safeVisual * 0.352;
  const minorInner = ringRadius * 0.945;
  const minorBaseOuter = ringRadius * 1.032;
  const minorMaxOuter = ringRadius * 1.245;
  const cardinalInner = ringRadius * 0.895;
  const cardinalBaseOuter = ringRadius * 1.078;
  const cardinalMaxOuter = ringRadius * 1.275;
  const emblemBoxPx = ringRadius * 1.44;
  const maxDrawRadius = Math.max(cardinalMaxOuter + 2, ringRadius * 1.32);

  return {
    visualCssPx: safeVisual,
    dpr,
    backingPx,
    center,
    ringRadius,
    minorInner,
    minorBaseOuter,
    minorMaxOuter,
    cardinalInner,
    cardinalBaseOuter,
    cardinalMaxOuter,
    emblemBoxPx,
    maxDrawRadius,
    marginPx: center - maxDrawRadius,
  };
}

/**
 * Evaluates the damped search oscillation for thinking mode (1600ms cycle, --ease-search).
 */
export function evaluateSearchNeedleDeg(elapsedSec) {
  const period = DIAL_SEARCH_PERIOD_SEC;
  const u = (((elapsedSec % period) + period) % period) / period;
  if (u < 0.32) {
    return lerp(-18, 14, sineEaseInOut(u / 0.32));
  }
  if (u < 0.6) {
    return lerp(14, -7, sineEaseInOut((u - 0.32) / 0.28));
  }
  if (u < 0.82) {
    return lerp(-7, 5, sineEaseInOut((u - 0.6) / 0.22));
  }
  return lerp(5, -18, sineEaseInOut((u - 0.82) / 0.18));
}

/**
 * Evaluates a single-overshoot tactile "kilit tik" lock curve (approach -> <= 2.4deg overshoot -> 120ms settle).
 */
export function evaluateLockAngleDeg(lockAnim) {
  if (!lockAnim || !lockAnim.active) return 0;
  const dur = Math.max(0.05, lockAnim.durationSec || DIAL_LOCK_DURATION_SEC);
  const progress = clamp01(lockAnim.elapsedSec / dur);
  const peakAt = clamp(1 - DIAL_LOCK_SETTLE_SEC / dur, 0.35, 0.7);
  const cappedOvershoot = clamp(
    lockAnim.overshootDeg,
    -DIAL_LOCK_MAX_OVERSHOOT_DEG,
    DIAL_LOCK_MAX_OVERSHOOT_DEG,
  );
  const peakDeg = lockAnim.targetDeg + cappedOvershoot;

  if (progress <= peakAt) {
    const t = progress / peakAt;
    // Fast heading approach (1 - (1 - t)^2.4)
    const eased = 1 - Math.pow(1 - t, 2.4);
    return lerp(lockAnim.startDeg, peakDeg, eased);
  }
  const t = (progress - peakAt) / (1 - peakAt);
  // Smooth damped settle to exact target (zero second bounce)
  const eased = 1 - Math.pow(1 - t, 2.2);
  return lerp(peakDeg, lockAnim.targetDeg, eased);
}

export function resolveEffectiveDialMode(rawState, activeTools = []) {
  const safeState = VALID_MODES.has(rawState) ? rawState : "idle";
  const hasTools = Array.isArray(activeTools) && activeTools.length > 0;
  if (hasTools && safeState !== "speaking") {
    return "tool";
  }
  return safeState;
}

function buildWeightsFor(mode) {
  const w = { idle: 0, listening: 0, thinking: 0, tool: 0, speaking: 0 };
  w[mode in w ? mode : "idle"] = 1;
  return w;
}

function createInitialTicks(mode) {
  const tickLengths = new Float32Array(DIAL_TICK_COUNT);
  const tickAlphas = new Float32Array(DIAL_TICK_COUNT);
  const tickBloomFactors = new Float32Array(DIAL_TICK_COUNT);
  const baseLen = mode === "thinking" ? 0.14 : 0.2;
  const baseAlpha = mode === "thinking" ? 0.22 : 0.28;
  for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
    tickLengths[k] = baseLen;
    tickAlphas[k] = k % 15 === 0 ? Math.min(1, baseAlpha + 0.24) : baseAlpha;
    tickBloomFactors[k] = 1;
  }
  return { tickLengths, tickAlphas, tickBloomFactors };
}

export function createDialState(initialState = "idle") {
  const mode = resolveEffectiveDialMode(initialState, []);
  const initialAngle =
    mode === "listening"
      ? DIAL_ANGLES.listening
      : mode === "thinking"
        ? DIAL_ANGLES.thinkingStatic
        : mode === "tool"
          ? needleAngleForTipBearing(DIAL_TOOL_BEARINGS[0])
          : DIAL_ANGLES.idle;
  const { tickLengths, tickAlphas, tickBloomFactors } = createInitialTicks(mode);

  return {
    effectiveMode: mode,
    baseState: VALID_MODES.has(initialState) ? initialState : "idle",
    timeSec: 0,
    modeElapsedSec: 0,
    smoothLevel: 0,
    muted: false,
    weights: buildWeightsFor(mode),
    needleDeg: initialAngle,
    ringTiltDeg: 0,
    scanAngleDeg: 0,
    scanAlpha: mode === "thinking" ? 1 : 0,
    lockAnim: {
      active: false,
      elapsedSec: 0,
      durationSec: DIAL_LOCK_DURATION_SEC,
      startDeg: initialAngle,
      targetDeg: initialAngle,
      overshootDeg: 0,
      pulseScale: 1,
    },
    toolWaypoint: {
      active: false,
      bearingDeg: DIAL_TOOL_BEARINGS[0],
      extraBearings: [],
      fillProgress: 0,
      opacity: 0,
      scale: 1,
      completing: false,
      completeElapsedSec: 0,
    },
    speakingWavePhase: 0,
    openBloomProgress: 1,
    tickBloomFactors,
    closingProgress: 0,
    hideCenterEmblem: false,
    tickLengths,
    tickAlphas,
  };
}

/**
 * Pure static snapshot for Lite mode and prefers-reduced-motion (no continuous loop).
 */
export function computeStaticDialState(
  rawState = "idle",
  { activeTools = [], muted = false } = {},
) {
  const effectiveMode = resolveEffectiveDialMode(rawState, activeTools);
  const state = createDialState(rawState);
  state.effectiveMode = effectiveMode;
  state.muted = Boolean(muted);
  state.weights = buildWeightsFor(effectiveMode);
  state.scanAlpha = 0; // No sweeping animation in static / reduced-motion

  if (effectiveMode === "listening") {
    state.needleDeg = DIAL_ANGLES.listening;
  } else if (effectiveMode === "thinking") {
    state.needleDeg = DIAL_ANGLES.thinkingStatic;
  } else if (effectiveMode === "tool") {
    state.needleDeg = needleAngleForTipBearing(DIAL_TOOL_BEARINGS[0]);
    state.toolWaypoint = {
      active: true,
      bearingDeg: DIAL_TOOL_BEARINGS[0],
      extraBearings: activeTools
        .slice(1, DIAL_TOOL_BEARINGS.length)
        .map((_, idx) => DIAL_TOOL_BEARINGS[idx + 1]),
      fillProgress: 0,
      opacity: 1,
      scale: 1,
      completing: false,
      completeElapsedSec: 0,
    };
  } else {
    state.needleDeg = DIAL_ANGLES.speaking; // 0deg North
  }

  for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
    const isCard = k % 15 === 0;
    state.tickLengths[k] = effectiveMode === "thinking" ? 0.14 : 0.22;
    state.tickAlphas[k] = isCard ? 0.56 : 0.3;
  }
  return state;
}

/**
 * Pure deterministic step function: advances dial physics by `dtSec` seconds.
 * Does NOT mutate `prevState`.
 */
export function stepDial(prevState, dtSec, input = {}) {
  const prev = prevState || createDialState("idle");
  const dt = Math.max(0, Math.min(Number(dtSec) || 0, 0.25));

  const safeState = VALID_MODES.has(input.state) ? input.state : "idle";
  const activeTools = Array.isArray(input.activeTools) ? input.activeTools : [];
  const muted = Boolean(input.muted);
  const closingProgress = clamp01(input.closingProgress ?? prev.closingProgress);
  const hideCenterEmblem = Boolean(input.hideCenterEmblem);

  const effectiveMode = resolveEffectiveDialMode(safeState, activeTools);
  const modeChanged = effectiveMode !== prev.effectiveMode;

  const timeSec = prev.timeSec + dt;
  const modeElapsedSec = modeChanged ? 0 : prev.modeElapsedSec + dt;

  // 1. Audio level smoothing (fast attack, slow release)
  const rawLevel =
    muted && safeState === "listening" ? 0 : clamp01(input.level);
  const levelRate =
    rawLevel > prev.smoothLevel
      ? DIAL_LEVEL_ATTACK_RATE
      : DIAL_LEVEL_RELEASE_RATE;
  const smoothLevel =
    dt === 0
      ? prev.smoothLevel
      : prev.smoothLevel +
        (rawLevel - prev.smoothLevel) * (1 - Math.exp(-dt * levelRate));

  // 2. Smooth state weight blending (>= 120ms transition, zero sudden snapping)
  const blendK = expBlend(dt, DIAL_TRANSITION_TAU_SEC);
  const weights = {};
  let weightSum = 0;
  for (let i = 0; i < ALL_WEIGHT_KEYS.length; i += 1) {
    const key = ALL_WEIGHT_KEYS[i];
    const targetW = key === effectiveMode ? 1 : 0;
    const nextW = lerp(prev.weights[key] ?? 0, targetW, blendK);
    weights[key] = nextW;
    weightSum += nextW;
  }
  if (weightSum > 0) {
    for (let i = 0; i < ALL_WEIGHT_KEYS.length; i += 1) {
      weights[ALL_WEIGHT_KEYS[i]] /= weightSum;
    }
  }

  // 3. Tool waypoint lifecycle (hollow while running -> fills + kilit tik on finish -> fades)
  const prevWp = prev.toolWaypoint;
  const hasTools = activeTools.length > 0;
  let toolWaypoint = { ...prevWp };
  let triggerToolLock = false;

  if (hasTools) {
    const extraBearings = activeTools
      .slice(1, DIAL_TOOL_BEARINGS.length)
      .map((_, idx) => DIAL_TOOL_BEARINGS[idx + 1]);
    toolWaypoint = {
      active: true,
      bearingDeg: DIAL_TOOL_BEARINGS[0],
      extraBearings,
      fillProgress: lerp(prevWp.fillProgress, 0, expBlend(dt, 0.05)),
      opacity: lerp(prevWp.opacity, 1, expBlend(dt, 0.07)),
      scale: lerp(prevWp.scale, 1, expBlend(dt, 0.07)),
      completing: false,
      completeElapsedSec: 0,
    };
  } else if (prevWp.active && !prevWp.completing) {
    // Tool just finished -> fill dot & fire kilit tik!
    triggerToolLock = true;
    toolWaypoint = {
      ...prevWp,
      active: true,
      completing: true,
      completeElapsedSec: dt,
      fillProgress: clamp01(dt / 0.11),
      opacity: 1,
      scale: 1 + 0.02 * Math.sin(clamp01(dt / 0.12) * Math.PI),
    };
  } else if (prevWp.active && prevWp.completing) {
    const cElapsed = prevWp.completeElapsedSec + dt;
    const fillProgress = clamp01(cElapsed / 0.11);
    // Single tactile 2% lock pulse (0..240ms), then fade out (220..440ms)
    const lockU = clamp01(cElapsed / DIAL_LOCK_DURATION_SEC);
    const scale =
      lockU < 0.5
        ? 1 + 0.02 * (lockU / 0.5)
        : 1 + 0.02 * (1 - (lockU - 0.5) / 0.5);
    const fadeStart = 0.22;
    const fadeDur = 0.22;
    const opacity =
      cElapsed < fadeStart
        ? 1
        : clamp01(1 - (cElapsed - fadeStart) / fadeDur);
    toolWaypoint = {
      ...prevWp,
      active: opacity > 0.005,
      completing: opacity > 0.005,
      completeElapsedSec: cElapsed,
      fillProgress,
      opacity,
      scale,
    };
  }

  // 4. Tactile "kilit tik" lock animation (on entering speaking OR on tool completion)
  let lockAnim = { ...prev.lockAnim };
  if (modeChanged && effectiveMode === "speaking") {
    const startDeg = prev.needleDeg;
    // Small overshoot strictly <= 2.4deg in the direction of approach
    const sign = startDeg >= 0 ? -1 : 1;
    const overshootMag = Math.min(
      DIAL_LOCK_MAX_OVERSHOOT_DEG,
      Math.max(1.2, Math.abs(startDeg) * 0.11),
    );
    lockAnim = {
      active: true,
      elapsedSec: 0,
      durationSec: DIAL_LOCK_DURATION_SEC,
      startDeg,
      targetDeg: DIAL_ANGLES.speaking,
      overshootDeg: sign * overshootMag,
      pulseScale: 1,
    };
  } else if (triggerToolLock) {
    const startDeg = prev.needleDeg;
    const targetDeg =
      effectiveMode === "listening" ? DIAL_ANGLES.listening : DIAL_ANGLES.idle;
    const sign = startDeg >= targetDeg ? -1 : 1;
    lockAnim = {
      active: true,
      elapsedSec: 0,
      durationSec: DIAL_LOCK_DURATION_SEC,
      startDeg,
      targetDeg,
      overshootDeg: sign * 2.0,
      pulseScale: 1,
    };
  } else if (lockAnim.active) {
    const nextElapsed = lockAnim.elapsedSec + dt;
    if (nextElapsed >= lockAnim.durationSec) {
      lockAnim = {
        ...lockAnim,
        active: false,
        elapsedSec: lockAnim.durationSec,
        pulseScale: 1,
      };
    } else {
      const u = nextElapsed / lockAnim.durationSec;
      const pulseScale =
        u < 0.45
          ? 1 + 0.02 * (u / 0.45)
          : 1 + 0.02 * (1 - (u - 0.45) / 0.55);
      lockAnim = {
        ...lockAnim,
        elapsedSec: nextElapsed,
        pulseScale,
      };
    }
  }

  // 5. Needle angle
  let needleDeg;
  if (lockAnim.active) {
    needleDeg = evaluateLockAngleDeg(lockAnim);
  } else {
    let targetNeedleDeg = DIAL_ANGLES.idle;
    if (effectiveMode === "listening") {
      targetNeedleDeg = DIAL_ANGLES.listening;
    } else if (effectiveMode === "thinking") {
      targetNeedleDeg = evaluateSearchNeedleDeg(modeElapsedSec);
    } else if (effectiveMode === "tool") {
      targetNeedleDeg = needleAngleForTipBearing(toolWaypoint.bearingDeg);
    } else if (effectiveMode === "speaking") {
      targetNeedleDeg = DIAL_ANGLES.speaking;
    }
    const needleTau = effectiveMode === "thinking" ? 0.06 : 0.09;
    needleDeg = lerp(prev.needleDeg, targetNeedleDeg, expBlend(dt, needleTau));
  }

  // 6. Outer ring tilt (<= +/-4deg toward sound only while listening with audio)
  const desiredTilt =
    effectiveMode === "listening" && !muted && smoothLevel > 0.03
      ? clamp(
          Math.sin(timeSec * 2.2) * smoothLevel * 3.8,
          -DIAL_RING_TILT_MAX_DEG,
          DIAL_RING_TILT_MAX_DEG,
        )
      : 0;
  const ringTiltDeg = clamp(
    lerp(prev.ringTiltDeg, desiredTilt, expBlend(dt, 0.11)),
    -DIAL_RING_TILT_MAX_DEG,
    DIAL_RING_TILT_MAX_DEG,
  );

  // 7. Thinking scan arc (constant angular velocity: 360deg / 1.6s = 225deg/s)
  const scanAngleDeg = (prev.scanAngleDeg + dt * (360 / DIAL_SEARCH_PERIOD_SEC)) % 360;
  const scanAlpha = lerp(
    prev.scanAlpha,
    effectiveMode === "thinking" ? 1 : 0,
    expBlend(dt, 0.09),
  );

  // 8. Speaking sonar wave phase (1.8s cycle matching Emblem.jsx)
  const speakingWavePhase =
    weights.speaking > 0.01
      ? (prev.speakingWavePhase + dt / 1.8) % 1
      : 0;

  // 9. Per-tick lengths & opacities (blended cleanly across states)
  const tickLengths = new Float32Array(DIAL_TICK_COUNT);
  const tickAlphas = new Float32Array(DIAL_TICK_COUNT);

  const wIdle = weights.idle;
  const wListen = weights.listening;
  const wThink = weights.thinking;
  const wTool = weights.tool;
  const wSpeak = weights.speaking;
  const muteScale = muted ? 0.58 : 1;

  for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
    const v = DIAL_TICK_UNIT_VECTORS[k];
    const rad = v.rad;
    const isCard = v.isCardinal;

    // Idle baseline
    const idleLen = isCard ? 0.24 : 0.19;
    const idleAlpha = isCard ? 0.54 : 0.27;

    // Listening: organic 3-harmonic radial voice envelope responding to smoothLevel
    const env =
      0.56 +
      0.27 * Math.cos(rad * 2 - timeSec * 2.1) +
      0.17 * Math.cos(rad * 3 + timeSec * 1.45);
    const listenLen = clamp01(0.18 + smoothLevel * (0.28 + 0.54 * env));
    const listenAlpha = clamp01(
      (isCard ? 0.48 : 0.24) + smoothLevel * (0.32 + 0.34 * env),
    );

    // Thinking: ticks gather uniformly short; slight wake right under scan arc
    const scanDist = angularDistanceDeg(v.deg, scanAngleDeg);
    const scanBoost = scanDist < 32 ? (1 - scanDist / 32) * 0.26 : 0;
    const thinkLen = 0.13 + scanBoost * 0.14;
    const thinkAlpha = (isCard ? 0.42 : 0.21) + scanBoost;

    // Tool: calm uniform dial with gentle highlight around waypoint bearing
    const wpDist = angularDistanceDeg(v.deg, toolWaypoint.bearingDeg);
    const wpBoost = wpDist < 18 ? (1 - wpDist / 18) * 0.34 : 0;
    const toolLen = (isCard ? 0.22 : 0.17) + wpBoost * 0.25;
    const toolAlpha = (isCard ? 0.46 : 0.24) + wpBoost;

    // Speaking: rhythmic smooth breath tied to output audio level
    const speakWave = 0.5 + 0.5 * Math.cos(rad * 2 - timeSec * 1.9);
    const speakLen = clamp01(
      (isCard ? 0.25 : 0.2) + smoothLevel * (0.24 + 0.34 * speakWave),
    );
    const speakAlpha = clamp01(
      (isCard ? 0.56 : 0.28) + smoothLevel * (0.3 + 0.24 * speakWave),
    );

    const blendedLen =
      wIdle * idleLen +
      wListen * listenLen +
      wThink * thinkLen +
      wTool * toolLen +
      wSpeak * speakLen;

    const blendedAlpha =
      (wIdle * idleAlpha +
        wListen * listenAlpha +
        wThink * thinkAlpha +
        wTool * toolAlpha +
        wSpeak * speakAlpha) *
      muteScale;

    tickLengths[k] = clamp01(blendedLen);
    tickAlphas[k] = clamp01(blendedAlpha);
  }

  // 10. Opening 60-tick outward bloom (North first, --ease-compass, 420ms wake / 260ms manual)
  let openBloomProgress = 1;
  let tickBloomFactors = prev.tickBloomFactors;

  if (input.openBloomActive && closingProgress <= 0.001) {
    const delaySec = Math.max(0, Number(input.openBloomDelaySec) || 0);
    const durSec = Math.max(
      0.05,
      Number(input.openBloomDurationSec) || DIAL_BLOOM_DEFAULT_SEC,
    );
    const bloomElapsed = Math.max(0, (Number(input.openElapsedSec) || 0) - delaySec);
    openBloomProgress = clamp01(bloomElapsed / durSec);
    tickBloomFactors = new Float32Array(DIAL_TICK_COUNT);
    for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
      tickBloomFactors[k] = computeTickBloomProgress(k, bloomElapsed, durSec);
    }
  } else if ((input.closing || closingProgress > 0.001) && prev.openBloomProgress < 0.999) {
    // Interrupted before/during bloom: keep exact partial bloom factors so close never snaps ticks open
    openBloomProgress = prev.openBloomProgress;
    tickBloomFactors = prev.tickBloomFactors;
  } else if (prev.openBloomProgress < 0.999 || !tickBloomFactors) {
    openBloomProgress = 1;
    tickBloomFactors = new Float32Array(DIAL_TICK_COUNT);
    tickBloomFactors.fill(1);
  }

  return {
    effectiveMode,
    baseState: safeState,
    timeSec,
    modeElapsedSec,
    smoothLevel,
    muted,
    weights,
    needleDeg,
    ringTiltDeg,
    scanAngleDeg,
    scanAlpha,
    lockAnim,
    toolWaypoint,
    speakingWavePhase,
    openBloomProgress,
    tickBloomFactors,
    closingProgress,
    hideCenterEmblem,
    tickLengths,
    tickAlphas,
  };
}

/**
 * Parses a CSS hex or rgb()/rgba() color string into an [r, g, b] tuple.
 */
export function parseCssColorToRgb(raw, fallback = [88, 174, 242]) {
  if (typeof raw !== "string") return [...fallback];
  const s = raw.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return [r, g, b];
      }
    }
  }
  const m = s.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
  if (m) {
    return [
      clamp(Math.round(Number(m[1])), 0, 255),
      clamp(Math.round(Number(m[2])), 0, 255),
      clamp(Math.round(Number(m[3])), 0, 255),
    ];
  }
  return [...fallback];
}

export const DEFAULT_DARK_PALETTE = Object.freeze({
  textRgb: [234, 240, 248],
  accentRgb: [88, 174, 242],
  cyanRgb: [56, 210, 255],
  liveRgb: [240, 179, 78],
  surfaceRgb: [16, 21, 31],
  isLight: false,
});

export const DEFAULT_LIGHT_PALETTE = Object.freeze({
  textRgb: [19, 32, 48],
  accentRgb: [23, 105, 170],
  cyanRgb: [31, 136, 201],
  liveRgb: [154, 90, 0],
  surfaceRgb: [255, 255, 255],
  isLight: true,
});

/**
 * Renders the 60-tick compass dial, outer ring, scan arc, tool waypoint,
 * speaking sonar waves, and center S-cane needle onto a 2D canvas context.
 *
 * Expects `ctx` to already have DPR transform applied (`setTransform(dpr, 0, 0, dpr, 0, 0)`)
 * so `size` is in logical CSS pixels for crisp 1px lines.
 */
export function renderDial(ctx, size, state, palette = DEFAULT_DARK_PALETTE) {
  if (!ctx || !state || !(size > 0)) return;

  const pal = palette || DEFAULT_DARK_PALETTE;
  const metrics = computeDialCanvasMetrics(size, 1);
  const cx = metrics.center;
  const cy = metrics.center;
  const closeP = clamp01(state.closingProgress);
  const bloomP = clamp01(state.openBloomProgress ?? 1);
  const isBlooming = bloomP < 0.999;
  const bloomFactors = state.tickBloomFactors;
  const dialScale = 1 - closeP * 0.42;
  const dialFade = 1 - closeP;
  const speakW = clamp01(state.weights?.speaking ?? 0);
  const muteAlpha = state.muted ? 0.56 : 1;

  ctx.clearRect(0, 0, size, size);

  if (dialFade > 0.01 && (!isBlooming || bloomP > 0.005)) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(dialScale, dialScale);

    const ringR = metrics.ringRadius;
    const tiltRad = ((state.ringTiltDeg || 0) * Math.PI) / 180;
    const bloomRingEase = isBlooming ? evaluateCompassEase(bloomP) : 1;
    const drawnRingR = isBlooming ? ringR * (0.34 + 0.66 * bloomRingEase) : ringR;
    const ringBloomAlpha = isBlooming ? clamp01(bloomP * 1.45) : 1;

    // 1. Subtle inner/outer thin dial ring (tilts <= +/-4deg in listening)
    ctx.save();
    ctx.rotate(tiltRad);
    ctx.strokeStyle = rgba(
      pal.textRgb,
      (pal.isLight ? 0.2 : 0.16) * dialFade * muteAlpha * ringBloomAlpha,
    );
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, drawnRingR, 0, Math.PI * 2);
    ctx.stroke();

    // Subtle directional tilt accent arc on outer ring while listening with sound
    if (
      !isBlooming &&
      Math.abs(state.ringTiltDeg) > 0.15 &&
      state.weights.listening > 0.05
    ) {
      const tiltAlpha =
        clamp01(Math.abs(state.ringTiltDeg) / DIAL_RING_TILT_MAX_DEG) *
        0.42 *
        state.weights.listening *
        dialFade;
      ctx.strokeStyle = rgba(pal.accentRgb, tiltAlpha);
      ctx.lineWidth = 1.4;
      ctx.lineCap = "round";
      ctx.beginPath();
      const arcCenter = Math.PI * 0.5 + tiltRad * 2.5;
      ctx.arc(0, 0, ringR, arcCenter - 0.55, arcCenter + 0.55);
      ctx.stroke();
    }
    ctx.restore();

    // 2. 56 minor ticks batched into 4 opacity buckets (single pass, crisp 1px lines)
    const bucketAlphas = [0.22, 0.42, 0.64, 0.86];
    const buckets = [[], [], [], []];
    const minorSpan = metrics.minorMaxOuter - metrics.minorBaseOuter;
    const bloomOriginR = ringR * 0.26;

    for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
      if (k % 15 === 0) continue;
      const bf = isBlooming && bloomFactors ? bloomFactors[k] : 1;
      if (bf <= 0.005) continue;
      const a = state.tickAlphas[k] * dialFade * (isBlooming ? clamp01(bf * 1.35) : 1);
      const bi = a < 0.32 ? 0 : a < 0.53 ? 1 : a < 0.75 ? 2 : 3;
      buckets[bi].push(k);
    }

    const activeTickRgb =
      speakW > 0.02
        ? mixRgb(pal.textRgb, pal.liveRgb, speakW * 0.35)
        : state.weights.listening > 0.05
          ? mixRgb(
              pal.textRgb,
              pal.accentRgb,
              state.weights.listening * state.smoothLevel * 0.55,
            )
          : pal.textRgb;

    ctx.lineWidth = 1;
    ctx.lineCap = "round";
    for (let b = 0; b < 4; b += 1) {
      const indices = buckets[b];
      if (indices.length === 0) continue;
      ctx.strokeStyle = rgba(activeTickRgb, bucketAlphas[b] * dialFade);
      ctx.beginPath();
      for (let j = 0; j < indices.length; j += 1) {
        const k = indices[j];
        const v = DIAL_TICK_UNIT_VECTORS[k];
        const len = state.tickLengths[k];
        const fullIn = metrics.minorInner;
        const fullOut = metrics.minorBaseOuter + len * minorSpan;
        const bf = isBlooming && bloomFactors ? bloomFactors[k] : 1;
        const rIn = isBlooming ? lerp(bloomOriginR, fullIn, bf) : fullIn;
        const rOut = isBlooming ? lerp(bloomOriginR, fullOut, bf) : fullOut;
        ctx.moveTo(v.sin * rIn, -v.cos * rIn);
        ctx.lineTo(v.sin * rOut, -v.cos * rOut);
      }
      ctx.stroke();
    }

    // 3. East / South / West cardinal ticks (1 batched stroke)
    const cardSpan = metrics.cardinalMaxOuter - metrics.cardinalBaseOuter;
    ctx.strokeStyle = rgba(
      pal.textRgb,
      (pal.isLight ? 0.52 : 0.46) * dialFade * muteAlpha * ringBloomAlpha,
    );
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 1; i < DIAL_CARDINAL_INDICES.length; i += 1) {
      const k = DIAL_CARDINAL_INDICES[i];
      const bf = isBlooming && bloomFactors ? bloomFactors[k] : 1;
      if (bf <= 0.005) continue;
      const v = DIAL_TICK_UNIT_VECTORS[k];
      const len = state.tickLengths[k];
      const fullIn = metrics.cardinalInner;
      const fullOut = metrics.cardinalBaseOuter + len * cardSpan * 0.72;
      const rIn = isBlooming ? lerp(bloomOriginR, fullIn, bf) : fullIn;
      const rOut = isBlooming ? lerp(bloomOriginR, fullOut, bf) : fullOut;
      ctx.moveTo(v.sin * rIn, -v.cos * rIn);
      ctx.lineTo(v.sin * rOut, -v.cos * rOut);
    }
    ctx.stroke();

    // 4. North cardinal tick (k=0, fixed reference; blooms FIRST; --live amber ONLY when speaking!)
    const northBf = isBlooming && bloomFactors ? bloomFactors[0] : 1;
    if (northBf > 0.005) {
      const northRgb = mixRgb(pal.accentRgb, pal.liveRgb, speakW);
      const northLen = state.tickLengths[0];
      const fullNorthIn = metrics.cardinalInner - 1.5;
      const fullNorthOut = metrics.cardinalBaseOuter + 2 + northLen * cardSpan * 0.55;
      const northIn = isBlooming ? lerp(bloomOriginR, fullNorthIn, northBf) : fullNorthIn;
      const northOut = isBlooming ? lerp(bloomOriginR, fullNorthOut, northBf) : fullNorthOut;
      ctx.strokeStyle = rgba(
        northRgb,
        (0.82 + speakW * 0.18) * dialFade * muteAlpha * clamp01(northBf * 1.4),
      );
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, -northIn);
      ctx.lineTo(0, -northOut);
      ctx.stroke();
    }

    // 5. Thinking mode thin sweeping scan arc (constant angular velocity)
    if (state.scanAlpha > 0.01) {
      const headRad = ((state.scanAngleDeg - 90) * Math.PI) / 180;
      const arcSpanRad = (56 * Math.PI) / 180;
      const tailRad = headRad - arcSpanRad;
      const aBase = state.scanAlpha * dialFade * muteAlpha;

      // Trailing faint tail + crisp leading head
      ctx.lineCap = "round";
      ctx.strokeStyle = rgba(pal.accentRgb, 0.28 * aBase);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, 0, ringR, tailRad, headRad);
      ctx.stroke();

      ctx.strokeStyle = rgba(pal.cyanRgb, 0.85 * aBase);
      ctx.lineWidth = 1.85;
      ctx.beginPath();
      ctx.arc(0, 0, ringR, headRad - arcSpanRad * 0.36, headRad);
      ctx.stroke();
    }

    // 6. Tool waypoint stop-point(s) on ring
    const wp = state.toolWaypoint;
    if (wp && wp.active && wp.opacity > 0.01) {
      const wpAlpha = wp.opacity * dialFade;
      const drawWaypoint = (deg, isPrimary) => {
        const rad = (deg * Math.PI) / 180;
        const wx = Math.sin(rad) * ringR;
        const wy = -Math.cos(rad) * ringR;
        const baseDotR = isPrimary ? 4.8 * (wp.scale || 1) : 3.2;

        // Clear ring gap behind hollow waypoint
        ctx.save();
        ctx.fillStyle = rgba(pal.surfaceRgb, 0.92 * wpAlpha);
        ctx.beginPath();
        ctx.arc(wx, wy, baseDotR + 1.2, 0, Math.PI * 2);
        ctx.fill();

        // Fill on completion (0 -> 1)
        if (isPrimary && wp.fillProgress > 0.02) {
          ctx.fillStyle = rgba(pal.accentRgb, wp.fillProgress * wpAlpha);
          ctx.beginPath();
          ctx.arc(wx, wy, baseDotR * (0.45 + 0.55 * wp.fillProgress), 0, Math.PI * 2);
          ctx.fill();
        }

        // Crisp ring border
        ctx.strokeStyle = rgba(pal.accentRgb, (isPrimary ? 0.95 : 0.6) * wpAlpha);
        ctx.lineWidth = isPrimary ? 1.8 : 1.3;
        ctx.beginPath();
        ctx.arc(wx, wy, baseDotR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      };

      if (Array.isArray(wp.extraBearings)) {
        for (let i = 0; i < wp.extraBearings.length; i += 1) {
          drawWaypoint(wp.extraBearings[i], false);
        }
      }
      drawWaypoint(wp.bearingDeg, true);
    }

    ctx.restore();
  }

  // 7. Center S-cane needle + speaking sonar waves (hidden during FLIP handoff to prevent double emblem)
  if (!state.hideCenterEmblem) {
    ctx.save();
    ctx.translate(cx, cy);
    const lockScale = state.lockAnim?.active ? state.lockAnim.pulseScale : 1;
    const emblemScale = (metrics.emblemBoxPx / 64) * lockScale;
    const needleRad = ((state.needleDeg || 0) * Math.PI) / 180;
    ctx.rotate(needleRad);
    ctx.scale(emblemScale, emblemScale);
    ctx.translate(-32, -32);

    const tipX = DIAL_CANE_TIP.x;
    const tipY = DIAL_CANE_TIP.y;

    // 7a. Sonar waves from cane sensing tip ONLY in speaking mode (amber --live)
    if (speakW > 0.02 && !state.muted) {
      const waveCount = 2;
      for (let i = 0; i < waveCount; i += 1) {
        const p = (state.speakingWavePhase + i / waveCount) % 1;
        const eased = 1 - (1 - p) * (1 - p);
        const r = 3.8 + eased * (13.5 + state.smoothLevel * 6.5);
        const alpha = (1 - p) * speakW * (0.34 + state.smoothLevel * 0.44);
        if (alpha > 0.01) {
          ctx.strokeStyle = rgba(pal.liveRgb, alpha);
          ctx.lineWidth = 1.05;
          ctx.beginPath();
          ctx.arc(tipX, tipY, r, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }

    // 7b. S-cane silhouette stroke (exact Emblem.jsx coordinates)
    const topRgb = pal.accentRgb;
    const bottomRgb = mixRgb(pal.cyanRgb, pal.liveRgb, speakW);
    const caneGrad = ctx.createLinearGradient(32, 10, 32, 54);
    caneGrad.addColorStop(0, rgba(topRgb, 0.94 * muteAlpha));
    caneGrad.addColorStop(1, rgba(bottomRgb, 0.98 * muteAlpha));

    ctx.strokeStyle = caneGrad;
    ctx.lineWidth = 4.6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(DIAL_CANE_START.x, DIAL_CANE_START.y);
    for (let i = 0; i < DIAL_CANE_CUBICS.length; i += 1) {
      const c = DIAL_CANE_CUBICS[i];
      ctx.bezierCurveTo(c[0], c[1], c[2], c[3], c[4], c[5]);
    }
    ctx.stroke();

    // 7c. Sensing tip soft halo + crisp luminous core (--live ONLY when speaking)
    const tipColorRgb = mixRgb(pal.cyanRgb, pal.liveRgb, speakW);
    const glowR = 11.2 + state.smoothLevel * 2.4;
    const glowGrad = ctx.createRadialGradient(tipX, tipY, 0.8, tipX, tipY, glowR);
    glowGrad.addColorStop(0, rgba(tipColorRgb, (0.48 + state.smoothLevel * 0.24) * muteAlpha));
    glowGrad.addColorStop(0.5, rgba(tipColorRgb, 0.14 * muteAlpha));
    glowGrad.addColorStop(1, rgba(tipColorRgb, 0));
    ctx.fillStyle = glowGrad;
    ctx.beginPath();
    ctx.arc(tipX, tipY, glowR, 0, Math.PI * 2);
    ctx.fill();

    const coreR = 3.35 + state.smoothLevel * 0.45;
    ctx.fillStyle = rgba(tipColorRgb, 0.98 * muteAlpha);
    ctx.beginPath();
    ctx.arc(tipX, tipY, coreR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = rgba([255, 255, 255], 0.92 * muteAlpha);
    ctx.beginPath();
    ctx.arc(tipX - 0.85, tipY - 0.85, 1.15, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }
}
