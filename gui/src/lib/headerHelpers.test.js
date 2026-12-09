import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HEADER_CONNECTION_PHASES,
  HEADER_CROSSFADE_MS,
  HEADER_DISCONNECT_DRIFT_DEG,
  HEADER_RECONNECT_SWEEP_MS,
  THEME_IRIS_MS,
  THEME_MODES,
  computeThemeIrisGeometry,
  invertVisibleTheme,
  isValidThemeMode,
  resolveEffectiveTheme,
  resolveHeaderConnectionVisual,
  shouldUseThemeIris,
} from "./headerHelpers.js";
import { irisEndRadius } from "./motion.js";

describe("headerHelpers: theme resolution and inversion", () => {
  it("validates stored theme modes safely", () => {
    assert.deepEqual(THEME_MODES, ["system", "light", "dark"]);
    assert.equal(isValidThemeMode("system"), true);
    assert.equal(isValidThemeMode("light"), true);
    assert.equal(isValidThemeMode("dark"), true);
    assert.equal(isValidThemeMode("auto"), false);
    assert.equal(isValidThemeMode(null), false);
    assert.equal(isValidThemeMode(""), false);
  });

  it("resolves effective visible theme for system, light, and dark", () => {
    assert.equal(resolveEffectiveTheme("light", false), "light");
    assert.equal(resolveEffectiveTheme("light", true), "light");
    assert.equal(resolveEffectiveTheme("dark", false), "dark");
    assert.equal(resolveEffectiveTheme("dark", true), "dark");
    assert.equal(resolveEffectiveTheme("system", false), "dark");
    assert.equal(resolveEffectiveTheme("system", true), "light");
    // Unknown/fallback treats as system
    assert.equal(resolveEffectiveTheme(undefined, true), "light");
    assert.equal(resolveEffectiveTheme("invalid", false), "dark");
  });

  it("inverts the currently visible theme, including when preference is system", () => {
    assert.equal(invertVisibleTheme("dark", false), "light");
    assert.equal(invertVisibleTheme("dark", true), "light");
    assert.equal(invertVisibleTheme("light", false), "dark");
    assert.equal(invertVisibleTheme("light", true), "dark");
    // System resolving to dark -> explicit light
    assert.equal(invertVisibleTheme("system", false), "light");
    // System resolving to light -> explicit dark
    assert.equal(invertVisibleTheme("system", true), "dark");
  });
});

describe("headerHelpers: iris geometry and eligibility guards", () => {
  it("reuses irisEndRadius to compute origin center and covering radius", () => {
    assert.ok(THEME_IRIS_MS > 0 && THEME_IRIS_MS <= 500);
    assert.ok(HEADER_CROSSFADE_MS > 0 && HEADER_CROSSFADE_MS <= 150);
    assert.equal(HEADER_RECONNECT_SWEEP_MS, 600);

    const rect = { left: 1120, top: 13, width: 32, height: 32 };
    const geom = computeThemeIrisGeometry(rect, 1280, 800);
    assert.equal(geom.cx, 1136);
    assert.equal(geom.cy, 29);
    assert.equal(geom.radius, irisEndRadius(1136, 29, 1280, 800));
    assert.ok(geom.radius >= Math.hypot(1136, 800 - 29));
  });

  it("falls back to viewport center for missing/invalid rects and clamps off-screen origins", () => {
    const fallback = computeThemeIrisGeometry(null, 720, 800);
    assert.equal(fallback.cx, 360);
    assert.equal(fallback.cy, 400);
    assert.equal(fallback.radius, irisEndRadius(360, 400, 720, 800));

    const zeroRect = computeThemeIrisGeometry(
      { left: 10, top: 10, width: 0, height: 32 },
      720,
      800,
    );
    assert.equal(zeroRect.cx, 360);
    assert.equal(zeroRect.cy, 400);

    const clamped = computeThemeIrisGeometry(
      { left: 900, top: -40, width: 40, height: 20 },
      720,
      800,
    );
    assert.equal(clamped.cx, 720);
    assert.equal(clamped.cy, 0);
    assert.equal(clamped.radius, irisEndRadius(720, 0, 720, 800));
  });

  it("enforces iris guards for View Transition API, lite, reduced-motion, intro, and no-op switches", () => {
    const base = {
      currentEffective: "dark",
      nextEffective: "light",
      isLite: false,
      reducedMotion: false,
      introActive: false,
      hasViewTransition: true,
    };
    assert.equal(shouldUseThemeIris(base), true);
    assert.equal(shouldUseThemeIris({ ...base, hasViewTransition: false }), false);
    assert.equal(shouldUseThemeIris({ ...base, isLite: true }), false);
    assert.equal(shouldUseThemeIris({ ...base, reducedMotion: true }), false);
    assert.equal(shouldUseThemeIris({ ...base, introActive: true }), false);
    assert.equal(shouldUseThemeIris({ ...base, nextEffective: "dark" }), false);
  });
});

describe("headerHelpers: connection status to visual state mapping", () => {
  it("maps steady connected state", () => {
    assert.deepEqual(
      resolveHeaderConnectionVisual({ connected: true }),
      {
        phase: HEADER_CONNECTION_PHASES.CONNECTED,
        labelKey: "app.connected",
        dotTone: "ok",
        emblemState: "aligned",
        emblemDriftDeg: 0,
        sweepActive: false,
      },
    );
  });

  it("maps disconnected state across normal, lite, and reduced-motion modes", () => {
    assert.deepEqual(
      resolveHeaderConnectionVisual({ connected: false }),
      {
        phase: HEADER_CONNECTION_PHASES.DISCONNECTED,
        labelKey: "app.findingWay",
        dotTone: "off",
        emblemState: "drifted",
        emblemDriftDeg: HEADER_DISCONNECT_DRIFT_DEG,
        sweepActive: false,
      },
    );

    assert.deepEqual(
      resolveHeaderConnectionVisual({ connected: false, isLite: true }),
      {
        phase: HEADER_CONNECTION_PHASES.DISCONNECTED,
        labelKey: "app.findingWay",
        dotTone: "off",
        emblemState: "drifted-static",
        emblemDriftDeg: HEADER_DISCONNECT_DRIFT_DEG,
        sweepActive: false,
      },
    );

    assert.deepEqual(
      resolveHeaderConnectionVisual({ connected: false, reducedMotion: true }),
      {
        phase: HEADER_CONNECTION_PHASES.DISCONNECTED,
        labelKey: "app.findingWay",
        dotTone: "off",
        emblemState: "aligned",
        emblemDriftDeg: 0,
        sweepActive: false,
      },
    );
  });

  it("maps transient reconnected state with lock + sweep in normal mode and static in lite/reduced", () => {
    assert.deepEqual(
      resolveHeaderConnectionVisual({ connected: true, justReconnected: true }),
      {
        phase: HEADER_CONNECTION_PHASES.RECONNECTED,
        labelKey: "app.connected",
        dotTone: "ok",
        emblemState: "locking",
        emblemDriftDeg: 0,
        sweepActive: true,
      },
    );

    assert.deepEqual(
      resolveHeaderConnectionVisual({
        connected: true,
        justReconnected: true,
        isLite: true,
      }),
      {
        phase: HEADER_CONNECTION_PHASES.RECONNECTED,
        labelKey: "app.connected",
        dotTone: "ok",
        emblemState: "aligned",
        emblemDriftDeg: 0,
        sweepActive: false,
      },
    );

    assert.deepEqual(
      resolveHeaderConnectionVisual({
        connected: true,
        justReconnected: true,
        reducedMotion: true,
      }),
      {
        phase: HEADER_CONNECTION_PHASES.RECONNECTED,
        labelKey: "app.connected",
        dotTone: "ok",
        emblemState: "aligned",
        emblemDriftDeg: 0,
        sweepActive: false,
      },
    );
  });
});
