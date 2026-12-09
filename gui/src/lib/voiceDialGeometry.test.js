import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_STEP_MS,
  createMotionClock,
  detectManualClock,
  isManualClockQuery,
} from "./motionClock.js";
import {
  DIAL_ANGLES,
  DIAL_CARDINAL_INDICES,
  DIAL_LOCK_MAX_OVERSHOOT_DEG,
  DIAL_MAX_DPR,
  DIAL_RING_TILT_MAX_DEG,
  DIAL_SEARCH_PERIOD_SEC,
  DIAL_TICK_COUNT,
  DIAL_TOOL_BEARINGS,
  computeDialCanvasMetrics,
  computeStaticDialState,
  computeTickBloomProgress,
  createDialState,
  evaluateCompassEase,
  evaluateSearchNeedleDeg,
  needleAngleForTipBearing,
  parseCssColorToRgb,
  stepDial,
} from "./voiceDialGeometry.js";

function runSteps(initialState, steps, dtSec, inputOrFn) {
  let state = initialState;
  for (let i = 0; i < steps; i += 1) {
    const input =
      typeof inputOrFn === "function" ? inputOrFn(i, state) : inputOrFn;
    state = stepDial(state, dtSec, input);
  }
  return state;
}

describe("motionClock deterministic stepping & rAF lifecycle", () => {
  it("detects ?clock=manual and window.__SENTINEL_CLOCK__ flags", () => {
    assert.equal(isManualClockQuery("?voicedemo=1&clock=manual"), true);
    assert.equal(isManualClockQuery("?voicedemo=1"), false);
    assert.equal(
      detectManualClock({ location: { search: "?clock=manual" } }),
      true,
    );
    assert.equal(
      detectManualClock({ location: { search: "" }, __SENTINEL_CLOCK__: true }),
      true,
    );
    assert.equal(
      detectManualClock({
        location: { search: "" },
        __SENTINEL_CLOCK__: { manual: true },
      }),
      true,
    );
    assert.equal(
      detectManualClock({
        location: { search: "" },
        __SENTINEL_CLOCK__: { manual: false },
      }),
      false,
    );
  });

  it("never schedules rAF in manual mode and advances with deterministic fixed dt", () => {
    let rafCalls = 0;
    const clock = createMotionClock({
      manual: true,
      raf: () => {
        rafCalls += 1;
        return rafCalls;
      },
      cancelRaf: () => {},
    });

    const dts = [];
    const times = [];
    const unsub = clock.subscribe(({ dtMs, nowMs }) => {
      dts.push(Number(dtMs.toFixed(4)));
      times.push(Number(nowMs.toFixed(4)));
    });

    assert.equal(rafCalls, 0);
    assert.equal(clock.isRafActive(), false);

    clock.advance(100, 25);
    assert.deepEqual(dts, [25, 25, 25, 25]);
    assert.deepEqual(times, [25, 50, 75, 100]);
    assert.equal(clock.getTimeMs(), 100);
    assert.equal(rafCalls, 0);

    unsub();
    assert.equal(clock.getSubscriberCount(), 0);
  });

  it("seek() steps forward and resets cleanly when seeking backward", () => {
    const clock = createMotionClock({ manual: true });
    let resets = 0;
    let ticks = 0;
    clock.subscribe(
      () => {
        ticks += 1;
      },
      {
        onReset: () => {
          resets += 1;
        },
      },
    );

    clock.seek(200, 50);
    assert.equal(clock.getTimeMs(), 200);
    assert.equal(ticks, 4);
    assert.equal(resets, 0);

    clock.seek(100, 50);
    assert.equal(resets, 1);
    assert.equal(clock.getTimeMs(), 100);
    assert.equal(ticks, 6);
  });

  it("cancels rAF immediately on last unsubscribe, pause, or switch to manual", () => {
    let nextId = 1;
    const activeIds = new Set();
    const clock = createMotionClock({
      manual: false,
      raf: () => {
        const id = nextId++;
        activeIds.add(id);
        return id;
      },
      cancelRaf: (id) => {
        activeIds.delete(id);
      },
    });

    const unsub = clock.subscribe(() => {});
    assert.equal(clock.isRafActive(), true);
    assert.equal(activeIds.size, 1);

    clock.pause();
    assert.equal(clock.isRafActive(), false);
    assert.equal(activeIds.size, 0);

    clock.resume();
    assert.equal(clock.isRafActive(), true);
    assert.equal(activeIds.size, 1);

    unsub();
    assert.equal(clock.isRafActive(), false);
    assert.equal(activeIds.size, 0);
    assert.equal(DEFAULT_STEP_MS > 33 && DEFAULT_STEP_MS < 34, true);
  });
});

describe("voiceDialGeometry pure metrics, physics & choreography", () => {
  it("computes DPR-aware canvas metrics with positive non-clipping margins", () => {
    assert.equal(DIAL_TICK_COUNT, 60);
    assert.deepEqual(DIAL_CARDINAL_INDICES, [0, 15, 30, 45]);

    for (const size of [204, 260, 310]) {
      for (const dpr of [1, 1.5, 2, 3]) {
        const m = computeDialCanvasMetrics(size, dpr);
        assert.ok(m.dpr <= DIAL_MAX_DPR);
        assert.equal(m.backingPx, Math.round(m.visualCssPx * m.dpr));
        assert.ok(
          m.maxDrawRadius < m.center,
          `maxDrawRadius (${m.maxDrawRadius}) must stay inside center (${m.center})`,
        );
        assert.ok(m.marginPx > 3);
      }
    }
  });

  it("transitions smoothly between states without instantaneous snapping", () => {
    const dt = 1 / 30;
    const s0 = createDialState("idle");
    const s1 = stepDial(s0, dt, { state: "listening", level: 0.6 });

    // After 1 frame (33ms), blend is partial (smooth >= 120ms transition)
    assert.ok(s1.weights.listening > 0.2 && s1.weights.listening < 0.5);
    assert.ok(s1.needleDeg < 0 && s1.needleDeg > DIAL_ANGLES.listening);

    // After ~450ms (14 frames), listening is settled and needle points at transcript (-22deg)
    const settled = runSteps(s0, 18, dt, { state: "listening", level: 0.6 });
    assert.ok(settled.weights.listening > 0.95);
    assert.ok(Math.abs(settled.needleDeg - DIAL_ANGLES.listening) < 1.2);
    // --live speaking weight must remain 0 in listening
    assert.equal(settled.weights.speaking, 0);
  });

  it("listening: fast attack, slow release, level extends ticks, ring tilt <= +/-4deg", () => {
    const dt = 1 / 30;
    const quiet = runSteps(createDialState("listening"), 20, dt, {
      state: "listening",
      level: 0,
    });
    const loud = runSteps(quiet, 6, dt, { state: "listening", level: 0.9 });

    // Fast attack reaches > 0.75 within 200ms (6 frames)
    assert.ok(loud.smoothLevel > 0.75, `Expected fast attack, got ${loud.smoothLevel}`);

    const avgQuietLen =
      quiet.tickLengths.reduce((sum, v) => sum + v, 0) / DIAL_TICK_COUNT;
    const avgLoudLen =
      loud.tickLengths.reduce((sum, v) => sum + v, 0) / DIAL_TICK_COUNT;
    assert.ok(
      avgLoudLen > avgQuietLen + 0.35,
      `Loud ticks (${avgLoudLen}) should extend markedly beyond quiet (${avgQuietLen})`,
    );

    // Slow release: after 200ms (6 frames) of silence, smoothLevel decays much slower than attack
    const released = runSteps(loud, 6, dt, { state: "listening", level: 0 });
    assert.ok(
      released.smoothLevel > 0.25 && released.smoothLevel < loud.smoothLevel,
      `Expected slow release, got ${released.smoothLevel} from ${loud.smoothLevel}`,
    );

    // Ring tilt must never exceed +/- 4deg across full cycle
    let cur = loud;
    for (let i = 0; i < 120; i += 1) {
      cur = stepDial(cur, dt, { state: "listening", level: 1 });
      assert.ok(
        Math.abs(cur.ringTiltDeg) <= DIAL_RING_TILT_MAX_DEG + 1e-6,
        `Ring tilt exceeded +/-4deg: ${cur.ringTiltDeg}`,
      );
    }

    // Muted zeroes input level in listening
    const mutedState = runSteps(loud, 30, dt, {
      state: "listening",
      level: 1,
      muted: true,
    });
    assert.ok(mutedState.smoothLevel < 0.05);
  });

  it("thinking: gathers ticks short, sweeps scan arc constantly, and oscillates needle on 1600ms cycle", () => {
    const dt = 1 / 30;
    const s0 = runSteps(createDialState("thinking"), 15, dt, {
      state: "thinking",
      level: 0,
    });
    const s1 = stepDial(s0, dt, { state: "thinking", level: 0 });
    const expectedDegPerFrame = (360 / DIAL_SEARCH_PERIOD_SEC) * dt;
    const actualDelta = (s1.scanAngleDeg - s0.scanAngleDeg + 360) % 360;
    assert.ok(Math.abs(actualDelta - expectedDegPerFrame) < 0.01);
    assert.ok(s1.scanAlpha > 0.9);

    // Search curve spans both negative and positive damped angles around North
    const samples = [0, 0.45, 0.9, 1.25].map((t) => evaluateSearchNeedleDeg(t));
    assert.ok(Math.min(...samples) <= -15);
    assert.ok(Math.max(...samples) >= 10);
  });

  it("tool running -> completion fills waypoint, triggers kilit tik (<=3deg), then fades out", () => {
    const dt = 1 / 30;
    const running = runSteps(createDialState("thinking"), 20, dt, {
      state: "thinking",
      activeTools: ["calendar_list"],
    });
    assert.equal(running.effectiveMode, "tool");
    assert.equal(running.toolWaypoint.active, true);
    assert.equal(running.toolWaypoint.fillProgress < 0.1, true);
    assert.ok(
      Math.abs(
        running.needleDeg - needleAngleForTipBearing(DIAL_TOOL_BEARINGS[0]),
      ) < 2.5,
    );

    // Tool completes -> fillProgress ramps to 1, lock triggers, then fades out
    let cur = running;
    let sawFilled = false;
    let sawLock = false;
    for (let i = 0; i < 20; i += 1) {
      cur = stepDial(cur, dt, { state: "thinking", activeTools: [] });
      if (cur.toolWaypoint.fillProgress > 0.9) sawFilled = true;
      if (cur.lockAnim.active) {
        sawLock = true;
        assert.ok(
          Math.abs(cur.lockAnim.overshootDeg) <= DIAL_LOCK_MAX_OVERSHOOT_DEG,
        );
      }
    }
    assert.equal(sawFilled, true);
    assert.equal(sawLock, true);
    assert.equal(cur.toolWaypoint.active, false);
  });

  it("speaking: locks to North with single <=3deg kilit tik overshoot and settles at 0deg", () => {
    const dt = 1 / 30;
    const fromListening = runSteps(createDialState("listening"), 20, dt, {
      state: "listening",
      level: 0.4,
    });
    assert.ok(fromListening.needleDeg < -18);

    let cur = fromListening;
    let maxPositiveOvershoot = 0;
    for (let i = 0; i < 15; i += 1) {
      cur = stepDial(cur, dt, { state: "speaking", level: 0.7 });
      if (cur.needleDeg > maxPositiveOvershoot) {
        maxPositiveOvershoot = cur.needleDeg;
      }
    }

    assert.ok(
      maxPositiveOvershoot > 0.5 && maxPositiveOvershoot <= 3.0,
      `Speaking lock overshoot (${maxPositiveOvershoot}deg) must be in (0.5, 3.0]`,
    );
    assert.ok(
      Math.abs(cur.needleDeg) < 0.1,
      `Needle must settle at 0deg North, got ${cur.needleDeg}`,
    );
    assert.ok(cur.weights.speaking > 0.95);
    assert.ok(cur.speakingWavePhase > 0);
  });

  it("is 100% deterministic under identical fixed-dt stepping", () => {
    const dt = 1 / 30;
    const sequence = (i) => {
      if (i < 15) return { state: "listening", level: 0.7 };
      if (i < 30) return { state: "thinking", level: 0 };
      if (i < 45) return { state: "thinking", activeTools: ["web_search"] };
      return { state: "speaking", level: 0.65 };
    };

    const runA = runSteps(createDialState("idle"), 60, dt, sequence);
    const runB = runSteps(createDialState("idle"), 60, dt, sequence);

    assert.equal(runA.needleDeg, runB.needleDeg);
    assert.equal(runA.smoothLevel, runB.smoothLevel);
    assert.equal(runA.scanAngleDeg, runB.scanAngleDeg);
    assert.deepEqual(Array.from(runA.tickLengths), Array.from(runB.tickLengths));
    assert.deepEqual(Array.from(runA.tickAlphas), Array.from(runB.tickAlphas));
  });

  it("static snapshot (lite/reduced-motion) preserves semantic angles with zero scan loop", () => {
    const sListen = computeStaticDialState("listening");
    const sThink = computeStaticDialState("thinking");
    const sTool = computeStaticDialState("thinking", {
      activeTools: ["calendar_list"],
    });
    const sSpeak = computeStaticDialState("speaking");

    assert.equal(sListen.needleDeg, DIAL_ANGLES.listening);
    assert.equal(sThink.needleDeg, DIAL_ANGLES.thinkingStatic);
    assert.equal(sThink.scanAlpha, 0);
    assert.equal(
      sTool.needleDeg,
      needleAngleForTipBearing(DIAL_TOOL_BEARINGS[0]),
    );
    assert.equal(sTool.toolWaypoint.active, true);
    assert.equal(sSpeak.needleDeg, 0);
    assert.equal(sSpeak.weights.speaking, 1);
    assert.equal(sListen.weights.speaking, 0);
  });

  it("parses hex and rgb CSS color tokens safely", () => {
    assert.deepEqual(parseCssColorToRgb("#58aef2"), [88, 174, 242]);
    assert.deepEqual(parseCssColorToRgb("#fff"), [255, 255, 255]);
    assert.deepEqual(parseCssColorToRgb("rgb(240, 179, 78)"), [240, 179, 78]);
  });

  it("opening bloom expands 60 ticks over 420ms with --ease-compass, North first and symmetric", () => {
    assert.equal(evaluateCompassEase(0), 0);
    assert.equal(evaluateCompassEase(1), 1);
    assert.ok(evaluateCompassEase(0.5) > 0.65 && evaluateCompassEase(0.5) < 0.98);

    // At t=0: all 60 ticks are collapsed
    for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
      assert.equal(computeTickBloomProgress(k, 0, 0.42), 0);
    }

    // Mid-bloom (120ms): North (k=0) leads East/West (k=15/45), South (k=30) hasn't started yet
    const pNorth = computeTickBloomProgress(0, 0.12, 0.42);
    const pEast = computeTickBloomProgress(15, 0.12, 0.42);
    const pWest = computeTickBloomProgress(45, 0.12, 0.42);
    const pSouth = computeTickBloomProgress(30, 0.12, 0.42);
    assert.ok(pNorth > pEast, `North (${pNorth}) must lead East (${pEast})`);
    assert.equal(pEast, pWest, "East and West must bloom symmetrically");
    assert.equal(pSouth, 0, "South must start after stagger delay");

    // At 420ms: all 60 ticks fully open
    for (let k = 0; k < DIAL_TICK_COUNT; k += 1) {
      assert.equal(computeTickBloomProgress(k, 0.42, 0.42), 1);
    }

    // stepDial integrates bloom with delay and preserves partial bloom on mid-flight close
    let s = stepDial(createDialState("listening"), 0, {
      state: "listening",
      openBloomActive: true,
      openElapsedSec: 0,
      openBloomDelaySec: 0.23,
      openBloomDurationSec: 0.42,
    });
    assert.equal(s.openBloomProgress, 0);
    assert.equal(s.tickBloomFactors[0], 0);

    // At 350ms (120ms into bloom): North blooming, South still 0
    s = stepDial(s, 1 / 30, {
      state: "listening",
      openBloomActive: true,
      openElapsedSec: 0.35,
      openBloomDelaySec: 0.23,
      openBloomDurationSec: 0.42,
    });
    assert.ok(s.tickBloomFactors[0] > s.tickBloomFactors[15]);
    assert.equal(s.tickBloomFactors[30], 0);

    // Mid-bloom interruption -> close preserves current partial bloom even on frame 0 (closingProgress=0)
    const midNorth = s.tickBloomFactors[0];
    const interruptedFrame0 = stepDial(s, 0, {
      state: "listening",
      openBloomActive: false,
      closing: true,
      closingProgress: 0,
    });
    assert.equal(interruptedFrame0.tickBloomFactors[0], midNorth);
    assert.equal(interruptedFrame0.openBloomProgress, s.openBloomProgress);
    const interrupted = stepDial(interruptedFrame0, 1 / 30, {
      state: "listening",
      openBloomActive: false,
      closing: true,
      closingProgress: 0.2,
    });
    assert.equal(interrupted.tickBloomFactors[0], midNorth);
  });
});
