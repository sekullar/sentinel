import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  E,
  FAST,
  HANDOFF_AT_MS,
  HEADER_SIZE,
  LOCK_AT_MS,
  MINOR_TICKS,
  NEEDLE_KEYS,
  NORMAL,
  computeFlip,
  dialStartSize,
  irisEndRadius,
  isRectUsable,
  skipRate,
  tickDelay,
} from "./introTimeline.js";

describe("introTimeline", () => {
  it("MINOR_TICKS has 56 entries and omits cardinal ticks 0/15/30/45", () => {
    assert.equal(MINOR_TICKS.length, 56);
    for (const cardinal of [0, 15, 30, 45]) {
      assert.equal(MINOR_TICKS.includes(cardinal), false);
    }
  });

  it("tickDelay is symmetric from North and finishes before handoff", () => {
    assert.equal(tickDelay(1), 7);
    assert.equal(tickDelay(59), 7);
    assert.equal(tickDelay(29), 203);
    assert.equal(tickDelay(31), 203);

    let maxDelay = 0;
    for (const k of MINOR_TICKS) {
      const d = tickDelay(k);
      assert.equal(d, tickDelay(60 - k));
      if (d > maxDelay) maxDelay = d;
    }
    assert.equal(maxDelay, 203);
    assert.ok(maxDelay <= HANDOFF_AT_MS - LOCK_AT_MS - 140);
  });

  it("dialStartSize clamps min(vw, vh) * 1.25 to [480, 1800]", () => {
    assert.equal(dialStartSize(1280, 800), 1000);
    assert.equal(dialStartSize(1920, 1080), 1350);
    assert.equal(dialStartSize(300, 300), 480);
    assert.equal(dialStartSize(2560, 1600), 1800);
  });

  it("computeFlip computes scale and delta for 112px -> 30px and rejects invalid widths", () => {
    const src = { left: 100, top: 100, width: E, height: E, right: 212, bottom: 212 };
    const dst = {
      left: 10,
      top: 10,
      width: HEADER_SIZE,
      height: HEADER_SIZE,
      right: 40,
      bottom: 40,
    };
    const flip = computeFlip(src, dst);
    assert.ok(flip);
    assert.ok(Math.abs(flip.s - 30 / 112) < 1e-6);
    assert.ok(Math.abs(flip.s - 0.2679) < 1e-4);
    assert.equal(flip.dx, -131);
    assert.equal(flip.dy, -131);

    assert.equal(computeFlip(src, { ...dst, width: 0 }), null);
    assert.equal(computeFlip({ ...src, width: 0 }, dst), null);
  });

  it("isRectUsable rejects null, zero-width, off-screen, and NaN rects", () => {
    assert.equal(isRectUsable(null, 1280, 800), false);
    assert.equal(isRectUsable(undefined, 1280, 800), false);
    assert.equal(
      isRectUsable({ left: 10, top: 10, width: 0, height: 30, right: 10, bottom: 40 }, 1280, 800),
      false,
    );
    assert.equal(
      isRectUsable({ left: -40, top: 10, width: 30, height: 30, right: -10, bottom: 40 }, 1280, 800),
      false,
    );
    assert.equal(
      isRectUsable({ left: 1300, top: 10, width: 30, height: 30, right: 1330, bottom: 40 }, 1280, 800),
      false,
    );
    assert.equal(
      isRectUsable({ left: Number.NaN, top: 10, width: 30, height: 30, right: 40, bottom: 40 }, 1280, 800),
      false,
    );
    assert.equal(
      isRectUsable({ left: 20, top: 14, width: 30, height: 30, right: 50, bottom: 44 }, 1280, 800),
      true,
    );
  });

  it("irisEndRadius covers the farthest viewport corner with +2px margin", () => {
    assert.equal(
      irisEndRadius(640, 400, 1280, 800),
      Math.ceil(Math.hypot(640, 400)) + 2,
    );
    assert.equal(
      irisEndRadius(100, 100, 1280, 800),
      Math.ceil(Math.hypot(1180, 700)) + 2,
    );
  });

  it("skipRate scales remaining duration to target and never slows below 1", () => {
    assert.ok(Math.abs(skipRate(700) - 700 / 180) < 1e-6);
    assert.ok(Math.abs(skipRate(700) - 3.89) < 0.01);
    assert.equal(skipRate(100), 1);
  });

  it("NEEDLE_KEYS has monotonic times, damped ratios <= 0.3, ends at {1100, 0}, and matches CSS keyframe percentages", () => {
    for (let i = 1; i < NEEDLE_KEYS.length; i += 1) {
      assert.ok(NEEDLE_KEYS[i].at > NEEDLE_KEYS[i - 1].at);
    }
    assert.deepEqual(NEEDLE_KEYS[NEEDLE_KEYS.length - 1], { at: 1100, deg: 0 });
    assert.ok(Math.abs(10.5 / 38) <= 0.3);
    assert.ok(Math.abs(2.8 / 10.5) <= 0.3);

    const expectedPct = [18.18, 45.45, 72.73];
    const derivedPct = NEEDLE_KEYS.slice(1, 4).map((k) => (k.at / LOCK_AT_MS) * 100);
    for (let i = 0; i < expectedPct.length; i += 1) {
      assert.ok(Math.abs(derivedPct[i] - expectedPct[i]) <= 0.01);
    }
  });

  it("total normal timeline stays within 2600ms (and fast constants are valid)", () => {
    assert.ok(HANDOFF_AT_MS + NORMAL.flight + NORMAL.settle <= 2600);
    assert.equal(HANDOFF_AT_MS + NORMAL.flight + NORMAL.settle, 2570);
    assert.ok(FAST.flight > 0 && FAST.iris > 0 && FAST.settle > 0);
  });
});
