import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DUR,
  EASE,
  LOCK_LIMITS,
  buildLockKeyframes,
  computeFlip,
  computeFlipInvert,
  createMotionDebugController,
  flip,
  hasMotionDebugQuery,
  irisEndRadius,
  isLiteMode,
  isRectUsable,
  lock,
  motionClock,
  prefersReducedMotion,
} from "./motion.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tokensCssPath = path.resolve(__dirname, "../styles/tokens.css");
const tokensCss = fs.readFileSync(tokensCssPath, "utf8");

function readCssToken(cssText, tokenName) {
  // Match inside :root { ... } (first declaration, before @supports fallback)
  const re = new RegExp(`${tokenName}\\s*:\\s*([^;]+);`);
  const match = cssText.match(re);
  assert.ok(match, `Missing CSS token ${tokenName} in tokens.css`);
  return match[1].trim().replace(/\s+/g, " ");
}

function readSupportsFallbackLock(cssText) {
  const blockMatch = cssText.match(
    /@supports\s+not\s*\(animation-timing-function:\s*linear\(0,\s*1\)\)\s*\{[\s\S]*?--ease-lock\s*:\s*([^;]+);/,
  );
  assert.ok(blockMatch, "Missing @supports fallback for --ease-lock in tokens.css");
  return blockMatch[1].trim().replace(/\s+/g, " ");
}

describe("motion tokens sync with tokens.css", () => {
  it("duration tokens match tokens.css", () => {
    const map = {
      tick: "--dur-tick",
      lock: "--dur-lock",
      move: "--dur-move",
      travel: "--dur-travel",
      search: "--dur-search",
      instant: "--dur-instant",
      fast: "--dur-fast",
      base: "--dur-base",
      ambient: "--dur-ambient",
    };
    for (const [key, cssVar] of Object.entries(map)) {
      assert.equal(readCssToken(tokensCss, cssVar), `${DUR[key]}ms`, cssVar);
    }
  });

  it("easing tokens and @supports fallback match tokens.css", () => {
    const map = {
      heading: "--ease-heading",
      search: "--ease-search",
      compass: "--ease-compass",
      iris: "--ease-iris",
      settle: "--ease-settle",
      lock: "--ease-lock",
      out: "--ease-out",
      inOut: "--ease-in-out",
    };
    for (const [key, cssVar] of Object.entries(map)) {
      assert.equal(
        readCssToken(tokensCss, cssVar),
        EASE[key].replace(/\s+/g, " "),
        cssVar,
      );
    }
    assert.equal(readSupportsFallbackLock(tokensCss), EASE.lockFallback);
  });

  it("--ease-lock linear() overshoot stays <= 3%", () => {
    const inner = EASE.lock.match(/^linear\((.*)\)$/);
    assert.ok(inner, "EASE.lock must use CSS linear()");
    const values = inner[1]
      .split(",")
      .map((part) => Number.parseFloat(part.trim().split(/\s+/)[0]));
    assert.ok(values.length >= 4);
    assert.equal(values[0], 0);
    assert.equal(values[values.length - 1], 1);
    const maxVal = Math.max(...values);
    assert.ok(maxVal > 1 && maxVal <= 1.03, `Expected overshoot in (1, 1.03], got ${maxVal}`);
  });
});

describe("motion pure geometry & keyframe builders", () => {
  it("re-exports introTimeline pure helpers without duplication", () => {
    assert.equal(typeof computeFlip, "function");
    assert.equal(typeof isRectUsable, "function");
    assert.equal(typeof irisEndRadius, "function");
    assert.equal(irisEndRadius(640, 400, 1280, 800), Math.ceil(Math.hypot(640, 400)) + 2);
  });

  it("computeFlipInvert calculates center deltas and scales and rejects invalid rects", () => {
    const from = { left: 100, top: 200, width: 200, height: 100 };
    const to = { left: 300, top: 400, width: 100, height: 50 };
    const inv = computeFlipInvert(from, to);
    assert.deepEqual(inv, { dx: -150, dy: -175, sx: 2, sy: 2 });

    assert.equal(computeFlipInvert(null, to), null);
    assert.equal(computeFlipInvert({ ...from, width: 0 }, to), null);
    assert.equal(computeFlipInvert(from, { ...to, height: Number.NaN }), null);
  });

  it("buildLockKeyframes clamps overshoot to PLAN_GENEL limits and keeps 120ms settle tail", () => {
    const frames = buildLockKeyframes({
      y: 12,
      overshootX: 10,
      overshootY: -10,
      overshootDeg: 25,
      overshootScale: 0.25,
      duration: DUR.lock,
    });
    assert.equal(frames.length, 3);
    assert.equal(frames[0].offset, 0);
    assert.equal(frames[1].offset, 0.5); // 120ms / 240ms
    assert.equal(frames[2].offset, 1);
    assert.equal(
      frames[1].transform,
      `translate3d(${LOCK_LIMITS.maxPx}px, ${-LOCK_LIMITS.maxPx}px, 0px) rotate(${LOCK_LIMITS.maxDeg}deg) scale(${1 + LOCK_LIMITS.maxScaleDelta})`,
    );
    assert.equal(
      frames[2].transform,
      "translate3d(0px, 0px, 0px) rotate(0deg) scale(1)",
    );
  });

  it("environment helpers safely handle non-DOM Node runtime", () => {
    assert.equal(prefersReducedMotion(null), false);
    assert.equal(isLiteMode(null, null), false);
    assert.equal(
      prefersReducedMotion({ matchMedia: () => ({ matches: true }) }),
      true,
    );
    assert.equal(
      isLiteMode({ closest: (sel) => (sel === ".perf-lite" ? {} : null) }, null),
      true,
    );
  });
});

describe("motion WAAPI wrappers & debug harness", () => {
  function createFakeEl({ lite = false, connected = true } = {}) {
    const styleMap = new Map();
    let lastAnim = null;
    const el = {
      isConnected: connected,
      closest: (sel) => (lite && sel === ".perf-lite" ? {} : null),
      getBoundingClientRect: () => ({ left: 200, top: 200, width: 100, height: 100 }),
      style: {
        get willChange() {
          return styleMap.get("will-change") || "";
        },
        set willChange(v) {
          styleMap.set("will-change", v);
        },
        removeProperty(k) {
          styleMap.delete(k);
        },
      },
      animate(keyframes, options) {
        let resolveFinished;
        let rejectFinished;
        const finished = new Promise((res, rej) => {
          resolveFinished = res;
          rejectFinished = rej;
        });
        lastAnim = {
          keyframes,
          options,
          cancelled: false,
          completed: false,
          finished,
          cancel() {
            this.cancelled = true;
            rejectFinished(new Error("AbortError"));
          },
          finish() {
            this.completed = true;
            resolveFinished();
          },
        };
        return lastAnim;
      },
      getLastAnim: () => lastAnim,
    };
    return el;
  }

  it("flip() runs WAAPI, cleans up inline will-change on finish and AbortSignal cancel", async () => {
    const el = createFakeEl();
    const ac = new AbortController();
    const handle = flip(el, {
      from: { left: 0, top: 0, width: 50, height: 50 },
      signal: ac.signal,
    });
    assert.equal(el.style.willChange, "transform");
    ac.abort();
    const res = await handle.finished;
    assert.equal(res.status, "cancelled");
    assert.equal(el.getLastAnim().cancelled, true);
    assert.equal(el.style.willChange, "");

    const el2 = createFakeEl();
    const handle2 = flip(el2, {
      from: { left: 10, top: 20, width: 100, height: 100 },
    });
    el2.getLastAnim().finish();
    const res2 = await handle2.finished;
    assert.equal(res2.status, "finished");
    assert.equal(el2.style.willChange, "");
  });

  it("lock() is a no-op in lite mode and cleans up inline styles on normal finish", async () => {
    const liteEl = createFakeEl({ lite: true });
    const skipped = lock(liteEl, { overshootY: 2 });
    assert.equal(liteEl.getLastAnim(), null);
    assert.deepEqual(await skipped.finished, { status: "skipped" });

    const el = createFakeEl();
    const handle = lock(el, { overshootY: 2 });
    assert.ok(el.getLastAnim());
    assert.equal(el.style.willChange, "transform");
    el.getLastAnim().finish();
    const res = await handle.finished;
    assert.equal(res.status, "finished");
    assert.equal(el.style.willChange, "");
  });

  it("?motion-debug=1 controller freezes, seeks, and thaws animations + motionClock", () => {
    assert.equal(hasMotionDebugQuery("?motion-debug=1"), true);
    assert.equal(hasMotionDebugQuery("?intro=1&motion-debug=1"), true);
    assert.equal(hasMotionDebugQuery("?intro=1"), false);

    const anims = [
      { state: "running", currentTime: 0, pause() { this.state = "paused"; }, play() { this.state = "running"; } },
      { state: "running", currentTime: 0, pause() { this.state = "paused"; }, play() { this.state = "running"; } },
    ];
    const ctrl = createMotionDebugController({ getAnimations: () => anims });

    assert.equal(ctrl.freeze(), 2);
    assert.equal(motionClock.frozen, true);
    assert.ok(anims.every((a) => a.state === "paused"));

    assert.equal(ctrl.seek(700), 2);
    assert.equal(motionClock.now(), 700);
    assert.ok(anims.every((a) => a.state === "paused" && a.currentTime === 700));

    assert.equal(ctrl.thaw(), 2);
    assert.equal(motionClock.frozen, false);
    assert.ok(anims.every((a) => a.state === "running"));
  });
});
