import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getInitialExitState,
  resolveEffectiveExitMs,
  transitionExitState,
} from "./useExitPhase.js";

describe("useExitPhase pure state transitions", () => {
  it("resolveEffectiveExitMs returns 0 in lite mode, reduced-motion, or invalid values", () => {
    assert.equal(resolveEffectiveExitMs(200), 200);
    assert.equal(resolveEffectiveExitMs(200, { isLite: true }), 0);
    assert.equal(resolveEffectiveExitMs(200, { reducedMotion: true }), 0);
    assert.equal(resolveEffectiveExitMs(200, { isLite: true, reducedMotion: true }), 0);
    assert.equal(resolveEffectiveExitMs(-10), 0);
    assert.equal(resolveEffectiveExitMs(Number.NaN), 0);
  });

  it("getInitialExitState mounts in enter phase when open, unmounted when closed", () => {
    assert.deepEqual(getInitialExitState(true), { mounted: true, phase: "enter" });
    assert.deepEqual(getInitialExitState(false), { mounted: false, phase: "exit" });
  });

  it("normal lifecycle: closed -> enter -> open -> exit -> unmounted", () => {
    let s = getInitialExitState(false);
    s = transitionExitState(s, { type: "OPEN" });
    assert.deepEqual(s, { mounted: true, phase: "enter" });

    s = transitionExitState(s, { type: "ENTER_SETTLED" });
    assert.deepEqual(s, { mounted: true, phase: "open" });

    s = transitionExitState(s, { type: "CLOSE", exitMs: 200 });
    assert.deepEqual(s, { mounted: true, phase: "exit" });

    s = transitionExitState(s, { type: "EXIT_DONE" });
    assert.deepEqual(s, { mounted: false, phase: "exit" });
  });

  it("zero exitMs (lite/reduced-motion) unmounts immediately on CLOSE", () => {
    let s = { mounted: true, phase: "open" };
    s = transitionExitState(s, { type: "CLOSE", exitMs: 0 });
    assert.deepEqual(s, { mounted: false, phase: "exit" });
  });

  it("rapid open-close-open stays mounted and ignores stale EXIT_DONE", () => {
    let s = { mounted: true, phase: "open" };
    s = transitionExitState(s, { type: "CLOSE", exitMs: 200 });
    assert.deepEqual(s, { mounted: true, phase: "exit" });

    // Rapid re-open before timer expires
    s = transitionExitState(s, { type: "OPEN" });
    assert.deepEqual(s, { mounted: true, phase: "open" });

    // Stale EXIT_DONE must NOT unmount an open component
    s = transitionExitState(s, { type: "EXIT_DONE" });
    assert.deepEqual(s, { mounted: true, phase: "open" });
  });

  it("idempotent OPEN and CLOSE transitions do not churn state", () => {
    const openState = { mounted: true, phase: "open" };
    assert.equal(transitionExitState(openState, { type: "OPEN" }), openState);

    const closedState = { mounted: false, phase: "exit" };
    assert.equal(
      transitionExitState(closedState, { type: "CLOSE", exitMs: 200 }),
      closedState,
    );
    assert.equal(
      transitionExitState(closedState, { type: "EXIT_DONE" }),
      closedState,
    );
  });
});
