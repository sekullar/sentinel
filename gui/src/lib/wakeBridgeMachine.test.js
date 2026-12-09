import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WAKE_BRIDGE_PHASES,
  WAKE_BRIDGE_SUBPHASES,
  WAKE_BRIDGE_TIMINGS,
  WAKE_NEEDLE_ANGLE_DEG,
  createWakeBridgeState,
  isVoiceLogicallyOpen,
  isWakeBridgeActive,
  resolveMotionMode,
  transitionWakeBridge,
} from "./wakeBridgeMachine.js";

describe("wakeBridgeMachine: canonical lifecycle (idle -> waking -> open -> closing -> idle)", () => {
  it("follows full wake path: idle -> waking:turn (240ms) -> waking:bridge (650ms) -> open -> closing (420ms) -> idle", () => {
    let s = createWakeBridgeState();
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
    assert.equal(s.panelMounted, false);
    assert.equal(isWakeBridgeActive(s), false);
    assert.equal(isVoiceLogicallyOpen(s), false);

    // 1. Wake detected (panel still closed; needle turns & single sonar fires)
    s = transitionWakeBridge(s, { type: "WAKE_DETECTED" });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.WAKING);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.TURN);
    assert.equal(s.source, "wake");
    assert.equal(s.panelMounted, false);
    assert.equal(s.flight, null);
    assert.equal(s.needleTargetDeg, WAKE_NEEDLE_ANGLE_DEG);
    assert.equal(s.sonarSeq, 1);
    assert.equal(s.needleLockSeq, 1);
    assert.equal(s.phaseDurationMs, WAKE_BRIDGE_TIMINGS.wakeTurnMs);
    assert.ok(s.phaseDurationMs <= 240);
    assert.equal(isWakeBridgeActive(s), true); // single-needle rule already active
    assert.equal(isVoiceLogicallyOpen(s), false);

    // 2. Wake turn completes -> bridge flight header -> dial center + 60-tick bloom (<= 650ms)
    s = transitionWakeBridge(s, { type: "TURN_DONE", seq: s.seq });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.WAKING);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.BRIDGE);
    assert.equal(s.panelMounted, true);
    assert.equal(s.flight, "to-panel");
    assert.equal(s.phaseDurationMs, WAKE_BRIDGE_TIMINGS.wakeBridgeMs);
    assert.ok(s.phaseDurationMs <= 650);
    assert.equal(s.bloomDelayMs + s.bloomDurationMs, s.phaseDurationMs);
    assert.equal(s.bloomDurationMs, 420);
    assert.equal(isVoiceLogicallyOpen(s), true);

    // 3. Bridge completes -> settled open
    s = transitionWakeBridge(s, { type: "BRIDGE_DONE", seq: s.seq });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.OPEN);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.SETTLED);
    assert.equal(s.panelMounted, true);
    assert.equal(s.flight, null);
    assert.equal(s.phaseDurationMs, 0);

    // 4. Wake timeout -> closing reverse FLIP back to header
    s = transitionWakeBridge(s, { type: "WAKE_TIMEOUT" });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.CLOSING);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.CLOSING);
    assert.equal(s.closeReason, "timeout");
    assert.equal(s.panelMounted, true);
    assert.equal(s.flight, "to-header");
    assert.equal(s.interruptedFlight, false);
    assert.equal(s.needleTargetDeg, 0);
    assert.equal(s.phaseDurationMs, WAKE_BRIDGE_TIMINGS.closePanelMs);
    assert.equal(isWakeBridgeActive(s), true);
    assert.equal(isVoiceLogicallyOpen(s), false);

    // 5. Close completes -> idle + needle lock to 0deg
    const lockBefore = s.needleLockSeq;
    s = transitionWakeBridge(s, { type: "CLOSE_DONE", seq: s.seq });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.IDLE);
    assert.equal(s.panelMounted, false);
    assert.equal(s.flight, null);
    assert.equal(s.needleTargetDeg, 0);
    assert.equal(s.needleLockSeq, lockBefore + 1);
    assert.equal(isWakeBridgeActive(s), false);
  });

  it("supports short 300ms manual bridge and direct demo open", () => {
    const manual = transitionWakeBridge(createWakeBridgeState(), {
      type: "MANUAL_OPEN",
    });
    assert.equal(manual.phase, WAKE_BRIDGE_PHASES.WAKING);
    assert.equal(manual.subphase, WAKE_BRIDGE_SUBPHASES.BRIDGE);
    assert.equal(manual.source, "manual");
    assert.equal(manual.flight, "to-panel");
    assert.equal(manual.phaseDurationMs, 300);
    assert.equal(manual.sonarSeq, 0); // no wake sonar on manual open

    const demo = transitionWakeBridge(createWakeBridgeState(), {
      type: "MANUAL_OPEN",
      demo: true,
    });
    assert.equal(demo.phase, WAKE_BRIDGE_PHASES.OPEN);
    assert.equal(demo.source, "demo");
    assert.equal(demo.panelMounted, true);
    assert.equal(demo.flight, null);
  });
});

describe("wakeBridgeMachine: race conditions", () => {
  it("wake -> immediate close (false trigger during turn) resets needle to 0deg without mounting panel", () => {
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "WAKE_DETECTED",
    });
    const turnSeq = s.seq;
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.TURN);
    assert.equal(s.panelMounted, false);

    // Close immediately before TURN_DONE
    s = transitionWakeBridge(s, { type: "CLOSE" });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.CLOSING);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.RESET_NEEDLE);
    assert.equal(s.closeReason, "cancel");
    assert.equal(s.panelMounted, false);
    assert.equal(s.flight, null);
    assert.equal(s.needleTargetDeg, 0);
    assert.equal(s.phaseDurationMs, WAKE_BRIDGE_TIMINGS.needleReturnMs);

    // Stale TURN_DONE from cancelled turn MUST be ignored
    const afterStale = transitionWakeBridge(s, {
      type: "TURN_DONE",
      seq: turnSeq,
    });
    assert.equal(afterStale, s);
    assert.equal(afterStale.panelMounted, false);

    // Needle finishes resetting -> idle
    s = transitionWakeBridge(s, { type: "CLOSE_DONE", seq: s.seq });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
    assert.equal(s.panelMounted, false);
  });

  it("close or timeout mid-flight immediately reverses into closing with interruptedFlight=true", () => {
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "WAKE_DETECTED",
    });
    s = transitionWakeBridge(s, { type: "TURN_DONE", seq: s.seq });
    const bridgeSeq = s.seq;
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.BRIDGE);
    assert.equal(s.flight, "to-panel");

    // Timeout during open bridge flight!
    s = transitionWakeBridge(s, { type: "WAKE_TIMEOUT" });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.CLOSING);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.CLOSING);
    assert.equal(s.closeReason, "timeout");
    assert.equal(s.flight, "to-header");
    assert.equal(s.interruptedFlight, true);
    assert.equal(s.panelMounted, true);

    // Stale BRIDGE_DONE from aborted flight MUST be ignored
    const afterStale = transitionWakeBridge(s, {
      type: "BRIDGE_DONE",
      seq: bridgeSeq,
    });
    assert.equal(afterStale, s);
    assert.equal(afterStale.phase, WAKE_BRIDGE_PHASES.CLOSING);

    // Reverse flight completes cleanly
    s = transitionWakeBridge(s, { type: "CLOSE_DONE", seq: s.seq });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
    assert.equal(s.panelMounted, false);
  });

  it("ignores back-to-back wake during waking/open and cleanly re-wakes from closing", () => {
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "WAKE_DETECTED",
    });
    const seq1 = s.seq;
    const sonar1 = s.sonarSeq;

    // Second wake during turn -> ignored (zero double sonar, zero restart)
    const duringTurn = transitionWakeBridge(s, { type: "WAKE_DETECTED" });
    assert.equal(duringTurn, s);
    assert.equal(duringTurn.seq, seq1);
    assert.equal(duringTurn.sonarSeq, sonar1);

    // Advance into bridge -> second wake ignored
    s = transitionWakeBridge(s, { type: "TURN_DONE", seq: s.seq });
    const duringBridge = transitionWakeBridge(s, { type: "WAKE_DETECTED" });
    assert.equal(duringBridge, s);

    // Advance into open -> second wake ignored
    s = transitionWakeBridge(s, { type: "BRIDGE_DONE", seq: s.seq });
    const duringOpen = transitionWakeBridge(s, { type: "WAKE_DETECTED" });
    assert.equal(duringOpen, s);

    // Start closing -> second wake interrupts close and starts a fresh clean wake
    s = transitionWakeBridge(s, { type: "CLOSE" });
    const closeSeq = s.seq;
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.CLOSING);

    s = transitionWakeBridge(s, { type: "WAKE_DETECTED" });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.WAKING);
    assert.equal(s.subphase, WAKE_BRIDGE_SUBPHASES.TURN);
    assert.equal(s.sonarSeq, sonar1 + 1);

    // Stale CLOSE_DONE from cancelled close MUST be ignored
    const afterStaleClose = transitionWakeBridge(s, {
      type: "CLOSE_DONE",
      seq: closeSeq,
    });
    assert.equal(afterStaleClose, s);
    assert.equal(afterStaleClose.phase, WAKE_BRIDGE_PHASES.WAKING);
  });

  it("ignores duplicate CLOSE while closing unless immediate=true", () => {
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "MANUAL_OPEN",
      demo: true,
    });
    s = transitionWakeBridge(s, { type: "CLOSE" });
    const closingSeq = s.seq;

    const dup = transitionWakeBridge(s, { type: "CLOSE" });
    assert.equal(dup, s);
    assert.equal(dup.seq, closingSeq);

    const forced = transitionWakeBridge(s, { type: "CLOSE", immediate: true });
    assert.equal(forced.phase, WAKE_BRIDGE_PHASES.IDLE);
    assert.equal(forced.panelMounted, false);
  });
});

describe("wakeBridgeMachine: lite, reduced-motion, and is-paused modes", () => {
  it("lite mode skips bridge & sonar wave, snaps needle statically, and closes instantly", () => {
    assert.equal(resolveMotionMode({ isLite: true }), "lite");
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "WAKE_DETECTED",
      isLite: true,
    });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.OPEN);
    assert.equal(s.panelMounted, true);
    assert.equal(s.flight, null);
    assert.equal(s.sonarSeq, 0);
    assert.equal(s.needleTargetDeg, WAKE_NEEDLE_ANGLE_DEG);
    assert.equal(s.phaseDurationMs, 0);

    s = transitionWakeBridge(s, { type: "CLOSE", isLite: true });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
    assert.equal(s.panelMounted, false);
    assert.equal(s.needleTargetDeg, 0);
  });

  it("reduced-motion skips flight/sonar/needle rotation and uses 150ms opacity close", () => {
    assert.equal(resolveMotionMode({ reducedMotion: true }), "reduced");
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "WAKE_DETECTED",
      reducedMotion: true,
    });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.OPEN);
    assert.equal(s.panelMounted, true);
    assert.equal(s.flight, null);
    assert.equal(s.sonarSeq, 0);
    assert.equal(s.needleTargetDeg, 0);

    s = transitionWakeBridge(s, {
      type: "WAKE_TIMEOUT",
      reducedMotion: true,
    });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.CLOSING);
    assert.equal(s.flight, null);
    assert.equal(s.phaseDurationMs, 150);

    s = transitionWakeBridge(s, {
      type: "CLOSE_DONE",
      seq: s.seq,
      reducedMotion: true,
    });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
  });

  it("is-paused never starts animations when tab is hidden", () => {
    assert.equal(resolveMotionMode({ isPaused: true }), "paused");
    let s = transitionWakeBridge(createWakeBridgeState(), {
      type: "WAKE_DETECTED",
      isPaused: true,
    });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.OPEN);
    assert.equal(s.flight, null);
    assert.equal(s.sonarSeq, 0);
    assert.equal(s.phaseDurationMs, 0);

    s = transitionWakeBridge(s, { type: "CLOSE", isPaused: true });
    assert.equal(s.phase, WAKE_BRIDGE_PHASES.IDLE);
  });
});
