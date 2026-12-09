/**
 * Pure Wake Bridge State Machine (Stage 5: Header Emblem -> Voice Dial).
 *
 * Single authoritative lifecycle for every voice open/close/wake/timeout path:
 *   idle -> waking (turn -> bridge) -> open -> closing -> idle
 *
 * Zero DOM / React dependencies so every transition, race condition
 * (wake -> immediate close, timeout mid-flight, back-to-back wake, stale timers),
 * and motion mode (full / reduced / lite / paused) can be unit-tested in Node.
 */

export const WAKE_BRIDGE_PHASES = Object.freeze({
  IDLE: "idle",
  WAKING: "waking",
  OPEN: "open",
  CLOSING: "closing",
});

export const WAKE_BRIDGE_SUBPHASES = Object.freeze({
  IDLE: "idle",
  TURN: "turn",
  BRIDGE: "bridge",
  SETTLED: "settled",
  CLOSING: "closing",
  RESET_NEEDLE: "reset-needle",
});

/** Timing constants (ms) — aligned with PLAN_GENEL.md & GOREV_16.md */
export const WAKE_BRIDGE_TIMINGS = Object.freeze({
  wakeTurnMs: 240, // <= --dur-lock (240ms)
  wakeSonarMs: 560, // <= 600ms, single-shot scale 1 -> 2.2
  wakeBridgeMs: 650, // <= --dur-travel (650ms)
  wakeFlightMs: 360, // emblem FLIP header -> center
  wakeBloomDelayMs: 230, // 230 + 420 = 650ms exact total
  wakeBloomMs: 420, // 60 ticks bloom in 420ms, --ease-compass, North first
  manualBridgeMs: 300, // compact manual bridge from header button/shortcut
  manualFlightMs: 220,
  manualBloomDelayMs: 40,
  manualBloomMs: 260, // 40 + 260 = 300ms
  closePanelMs: 420, // <= 450ms (matches Stage 4)
  closeDockMs: 200,
  reducedFadeMs: 150, // prefers-reduced-motion opacity-only transition
  needleReturnMs: 240, // <= --dur-lock (kilit tik return to 0deg)
});

/** Wake bearing angle (deg): sensing tip points straight down toward panel/user */
export const WAKE_NEEDLE_ANGLE_DEG = -22;

export function resolveMotionMode({
  isLite = false,
  reducedMotion = false,
  isPaused = false,
} = {}) {
  if (isPaused) return "paused";
  if (isLite) return "lite";
  if (reducedMotion) return "reduced";
  return "full";
}

export function createWakeBridgeState() {
  return {
    phase: WAKE_BRIDGE_PHASES.IDLE,
    subphase: WAKE_BRIDGE_SUBPHASES.IDLE,
    source: null, // null | "wake" | "manual" | "demo"
    closeReason: null, // null | "user" | "timeout" | "cancel"
    panelMounted: false,
    flight: null, // null | "to-panel" | "to-header"
    interruptedFlight: false,
    needleTargetDeg: 0,
    needleLockSeq: 0,
    sonarSeq: 0,
    phaseDurationMs: 0,
    bridgeFlightMs: 0,
    bloomDelayMs: 0,
    bloomDurationMs: 0,
    seq: 0,
  };
}

/**
 * Pure reducer for all wake/manual/demo open, close, and timeout transitions.
 * Does NOT mutate `state`.
 */
export function transitionWakeBridge(state, rawEvent) {
  const prev = state || createWakeBridgeState();
  const event = typeof rawEvent === "string" ? { type: rawEvent } : rawEvent || {};
  const motionMode = resolveMotionMode(event);

  switch (event.type) {
    case "WAKE_DETECTED": {
      // Guard against back-to-back wake while already waking or open
      if (
        prev.phase === WAKE_BRIDGE_PHASES.WAKING ||
        prev.phase === WAKE_BRIDGE_PHASES.OPEN
      ) {
        return prev;
      }

      const nextSeq = prev.seq + 1;

      // Lite / Paused: no bridge, no sonar wave, panel instant; lite keeps static needle bearing
      if (motionMode === "lite" || motionMode === "paused") {
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.OPEN,
          subphase: WAKE_BRIDGE_SUBPHASES.SETTLED,
          source: "wake",
          closeReason: null,
          panelMounted: true,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: motionMode === "lite" ? WAKE_NEEDLE_ANGLE_DEG : 0,
          phaseDurationMs: 0,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      // Reduced-motion: 150ms opacity fade-in only, no flight / needle turn / sonar wave
      if (motionMode === "reduced") {
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.OPEN,
          subphase: WAKE_BRIDGE_SUBPHASES.SETTLED,
          source: "wake",
          closeReason: null,
          panelMounted: true,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: 0,
          phaseDurationMs: 0,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      // Full motion: enter wake moment (panel still closed, needle turns & locks, single sonar wave)
      return {
        ...prev,
        phase: WAKE_BRIDGE_PHASES.WAKING,
        subphase: WAKE_BRIDGE_SUBPHASES.TURN,
        source: "wake",
        closeReason: null,
        panelMounted: false,
        flight: null,
        interruptedFlight: false,
        needleTargetDeg: WAKE_NEEDLE_ANGLE_DEG,
        needleLockSeq: prev.needleLockSeq + 1,
        sonarSeq: prev.sonarSeq + 1,
        phaseDurationMs: WAKE_BRIDGE_TIMINGS.wakeTurnMs,
        bridgeFlightMs: 0,
        bloomDelayMs: 0,
        bloomDurationMs: 0,
        seq: nextSeq,
      };
    }

    case "TURN_DONE": {
      if (
        prev.phase !== WAKE_BRIDGE_PHASES.WAKING ||
        prev.subphase !== WAKE_BRIDGE_SUBPHASES.TURN
      ) {
        return prev;
      }
      if (event.seq !== undefined && event.seq !== prev.seq) {
        return prev;
      }

      const nextSeq = prev.seq + 1;

      if (motionMode !== "full") {
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.OPEN,
          subphase: WAKE_BRIDGE_SUBPHASES.SETTLED,
          panelMounted: true,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: motionMode === "lite" ? WAKE_NEEDLE_ANGLE_DEG : 0,
          phaseDurationMs: 0,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      return {
        ...prev,
        phase: WAKE_BRIDGE_PHASES.WAKING,
        subphase: WAKE_BRIDGE_SUBPHASES.BRIDGE,
        panelMounted: true,
        flight: "to-panel",
        interruptedFlight: false,
        needleTargetDeg: WAKE_NEEDLE_ANGLE_DEG,
        phaseDurationMs: WAKE_BRIDGE_TIMINGS.wakeBridgeMs,
        bridgeFlightMs: WAKE_BRIDGE_TIMINGS.wakeFlightMs,
        bloomDelayMs: WAKE_BRIDGE_TIMINGS.wakeBloomDelayMs,
        bloomDurationMs: WAKE_BRIDGE_TIMINGS.wakeBloomMs,
        seq: nextSeq,
      };
    }

    case "MANUAL_OPEN": {
      const isDemo = Boolean(event.demo);
      if (prev.phase === WAKE_BRIDGE_PHASES.OPEN) {
        return prev;
      }
      if (
        prev.phase === WAKE_BRIDGE_PHASES.WAKING &&
        prev.subphase === WAKE_BRIDGE_SUBPHASES.BRIDGE
      ) {
        return prev;
      }

      const nextSeq = prev.seq + 1;
      const source = isDemo ? "demo" : "manual";

      if (isDemo || motionMode !== "full") {
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.OPEN,
          subphase: WAKE_BRIDGE_SUBPHASES.SETTLED,
          source,
          closeReason: null,
          panelMounted: true,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: motionMode === "lite" ? WAKE_NEEDLE_ANGLE_DEG : 0,
          phaseDurationMs: 0,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      return {
        ...prev,
        phase: WAKE_BRIDGE_PHASES.WAKING,
        subphase: WAKE_BRIDGE_SUBPHASES.BRIDGE,
        source,
        closeReason: null,
        panelMounted: true,
        flight: "to-panel",
        interruptedFlight: false,
        needleTargetDeg: WAKE_NEEDLE_ANGLE_DEG,
        phaseDurationMs: WAKE_BRIDGE_TIMINGS.manualBridgeMs,
        bridgeFlightMs: WAKE_BRIDGE_TIMINGS.manualFlightMs,
        bloomDelayMs: WAKE_BRIDGE_TIMINGS.manualBloomDelayMs,
        bloomDurationMs: WAKE_BRIDGE_TIMINGS.manualBloomMs,
        seq: nextSeq,
      };
    }

    case "BRIDGE_DONE": {
      if (
        prev.phase !== WAKE_BRIDGE_PHASES.WAKING ||
        prev.subphase !== WAKE_BRIDGE_SUBPHASES.BRIDGE
      ) {
        return prev;
      }
      if (event.seq !== undefined && event.seq !== prev.seq) {
        return prev;
      }

      return {
        ...prev,
        phase: WAKE_BRIDGE_PHASES.OPEN,
        subphase: WAKE_BRIDGE_SUBPHASES.SETTLED,
        panelMounted: true,
        flight: null,
        interruptedFlight: false,
        phaseDurationMs: 0,
        bridgeFlightMs: 0,
        bloomDelayMs: 0,
        bloomDurationMs: 0,
        seq: prev.seq + 1,
      };
    }

    case "CLOSE":
    case "WAKE_TIMEOUT": {
      const immediate = Boolean(event.immediate);

      if (prev.phase === WAKE_BRIDGE_PHASES.IDLE) {
        return prev;
      }

      if (prev.phase === WAKE_BRIDGE_PHASES.CLOSING) {
        if (!immediate) return prev;
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.IDLE,
          subphase: WAKE_BRIDGE_SUBPHASES.IDLE,
          source: null,
          closeReason: event.type === "WAKE_TIMEOUT" ? "timeout" : "user",
          panelMounted: false,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: 0,
          phaseDurationMs: 0,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: prev.seq + 1,
        };
      }

      const closeReason =
        event.type === "WAKE_TIMEOUT"
          ? "timeout"
          : prev.subphase === WAKE_BRIDGE_SUBPHASES.TURN
            ? "cancel"
            : "user";
      const nextSeq = prev.seq + 1;

      // Immediate / Lite / Paused: snap straight to idle with zero dangling timers
      if (immediate || motionMode === "lite" || motionMode === "paused") {
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.IDLE,
          subphase: WAKE_BRIDGE_SUBPHASES.IDLE,
          source: null,
          closeReason,
          panelMounted: false,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: 0,
          phaseDurationMs: 0,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      // Reduced-motion: 150ms opacity fade-out if panel mounted, else immediate idle
      if (motionMode === "reduced") {
        if (!prev.panelMounted) {
          return {
            ...prev,
            phase: WAKE_BRIDGE_PHASES.IDLE,
            subphase: WAKE_BRIDGE_SUBPHASES.IDLE,
            source: null,
            closeReason,
            panelMounted: false,
            flight: null,
            interruptedFlight: false,
            needleTargetDeg: 0,
            phaseDurationMs: 0,
            bridgeFlightMs: 0,
            bloomDelayMs: 0,
            bloomDurationMs: 0,
            seq: nextSeq,
          };
        }
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.CLOSING,
          subphase: WAKE_BRIDGE_SUBPHASES.CLOSING,
          closeReason,
          panelMounted: true,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: 0,
          phaseDurationMs: WAKE_BRIDGE_TIMINGS.reducedFadeMs,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      // Full motion: false-trigger / instant close during wake turn (panel never mounted)
      if (!prev.panelMounted) {
        return {
          ...prev,
          phase: WAKE_BRIDGE_PHASES.CLOSING,
          subphase: WAKE_BRIDGE_SUBPHASES.RESET_NEEDLE,
          closeReason,
          panelMounted: false,
          flight: null,
          interruptedFlight: false,
          needleTargetDeg: 0,
          needleLockSeq: prev.needleLockSeq + 1,
          phaseDurationMs: WAKE_BRIDGE_TIMINGS.needleReturnMs,
          bridgeFlightMs: 0,
          bloomDelayMs: 0,
          bloomDurationMs: 0,
          seq: nextSeq,
        };
      }

      // Full motion: close from bridge (mid-flight reversal!) or settled open
      const isDock =
        event.view === "dock" && prev.phase === WAKE_BRIDGE_PHASES.OPEN;
      const interruptedFlight =
        prev.phase === WAKE_BRIDGE_PHASES.WAKING &&
        prev.subphase === WAKE_BRIDGE_SUBPHASES.BRIDGE;

      return {
        ...prev,
        phase: WAKE_BRIDGE_PHASES.CLOSING,
        subphase: WAKE_BRIDGE_SUBPHASES.CLOSING,
        closeReason,
        panelMounted: true,
        flight: isDock ? null : "to-header",
        interruptedFlight,
        needleTargetDeg: 0,
        phaseDurationMs: isDock
          ? WAKE_BRIDGE_TIMINGS.closeDockMs
          : WAKE_BRIDGE_TIMINGS.closePanelMs,
        bridgeFlightMs: 0,
        bloomDelayMs: 0,
        bloomDurationMs: 0,
        seq: nextSeq,
      };
    }

    case "CLOSE_DONE": {
      if (prev.phase !== WAKE_BRIDGE_PHASES.CLOSING) {
        return prev;
      }
      if (event.seq !== undefined && event.seq !== prev.seq) {
        return prev;
      }

      const shouldTickNeedle =
        prev.subphase === WAKE_BRIDGE_SUBPHASES.CLOSING &&
        prev.flight === "to-header" &&
        motionMode === "full";

      return {
        ...prev,
        phase: WAKE_BRIDGE_PHASES.IDLE,
        subphase: WAKE_BRIDGE_SUBPHASES.IDLE,
        source: null,
        panelMounted: false,
        flight: null,
        interruptedFlight: false,
        needleTargetDeg: 0,
        needleLockSeq: shouldTickNeedle
          ? prev.needleLockSeq + 1
          : prev.needleLockSeq,
        phaseDurationMs: 0,
        bridgeFlightMs: 0,
        bloomDelayMs: 0,
        bloomDurationMs: 0,
        seq: prev.seq + 1,
      };
    }

    default:
      return prev;
  }
}

/** Single-needle rule: chat searching needle & idle header loops pause whenever bridge is active */
export function isWakeBridgeActive(state) {
  return Boolean(state && state.phase !== WAKE_BRIDGE_PHASES.IDLE);
}

/** True while voice panel is logically open (mounted and not closing) */
export function isVoiceLogicallyOpen(state) {
  return Boolean(
    state &&
      state.panelMounted &&
      state.phase !== WAKE_BRIDGE_PHASES.CLOSING &&
      state.phase !== WAKE_BRIDGE_PHASES.IDLE,
  );
}
