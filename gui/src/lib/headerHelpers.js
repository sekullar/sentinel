/**
 * Pure helpers for Sentinel GUI Stage 3 (GOREV_13):
 * - Theme preference resolution (system / light / dark) and visible-theme inversion
 * - Iris theme transition geometry (reusing irisEndRadius from motion.js) & eligibility guard
 * - Header connection status -> visual state mapping (emblem drift/lock, badge label, sweep)
 */

import { irisEndRadius } from "./motion.js";

export const THEME_MODES = Object.freeze(["system", "light", "dark"]);
export const THEME_IRIS_MS = 460;
export const HEADER_RECONNECT_SWEEP_MS = 600;
export const HEADER_CROSSFADE_MS = 140;
export const HEADER_DISCONNECT_DRIFT_DEG = 6;

export const HEADER_CONNECTION_PHASES = Object.freeze({
  CONNECTED: "connected",
  DISCONNECTED: "disconnected",
  RECONNECTED: "reconnected",
});

/**
 * Validates a stored or candidate theme preference value.
 */
export function isValidThemeMode(value) {
  return value === "system" || value === "light" || value === "dark";
}

/**
 * Resolves the currently visible theme ("dark" | "light") from a user preference
 * ("system" | "light" | "dark") and the OS prefers-color-scheme: light signal.
 */
export function resolveEffectiveTheme(themeMode, systemPrefersLight = false) {
  if (themeMode === "light") return "light";
  if (themeMode === "dark") return "dark";
  return systemPrefersLight ? "light" : "dark";
}

/**
 * Computes the next fixed theme preference when toggling the single-icon header button.
 * Always inverts the currently VISIBLE theme (when in "system", selects the opposite
 * explicit theme so the toggle always produces an immediate visible change).
 */
export function invertVisibleTheme(themeMode, systemPrefersLight = false) {
  const visible = resolveEffectiveTheme(themeMode, systemPrefersLight);
  return visible === "dark" ? "light" : "dark";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Computes the circular iris origin (button center) and end radius to cover
 * the entire viewport, reusing irisEndRadius from motion.js / introTimeline.js.
 */
export function computeThemeIrisGeometry(
  originRect,
  viewportWidth,
  viewportHeight,
) {
  const vw =
    Number.isFinite(Number(viewportWidth)) && Number(viewportWidth) > 0
      ? Number(viewportWidth)
      : 1280;
  const vh =
    Number.isFinite(Number(viewportHeight)) && Number(viewportHeight) > 0
      ? Number(viewportHeight)
      : 800;

  const hasValidRect =
    Boolean(originRect) &&
    Number.isFinite(originRect.left) &&
    Number.isFinite(originRect.top) &&
    Number.isFinite(originRect.width) &&
    Number.isFinite(originRect.height) &&
    originRect.width > 0 &&
    originRect.height > 0;

  const rawCx = hasValidRect
    ? originRect.left + originRect.width / 2
    : vw / 2;
  const rawCy = hasValidRect
    ? originRect.top + originRect.height / 2
    : vh / 2;

  const cx = round2(clamp(rawCx, 0, vw));
  const cy = round2(clamp(rawCy, 0, vh));
  const radius = irisEndRadius(cx, cy, vw, vh);

  return { cx, cy, radius };
}

/**
 * Guards whether a theme switch should animate via View Transition iris or swap instantly.
 */
export function shouldUseThemeIris({
  currentEffective,
  nextEffective,
  isLite = false,
  reducedMotion = false,
  introActive = false,
  hasViewTransition = false,
} = {}) {
  if (!hasViewTransition) return false;
  if (isLite || reducedMotion || introActive) return false;
  if (!currentEffective || !nextEffective) return false;
  return currentEffective !== nextEffective;
}

/**
 * Maps connection status and motion mode to deterministic header visuals:
 * - Disconnected: compass ring drifts +6deg one-way (static in lite, 0deg in reduced-motion),
 *   badge shows "Yol aranıyor" / "Finding the way", no other continuous header motion.
 * - Reconnected (transient 600ms): kilit-tık lock to 0deg + one-shot 600ms bottom line sweep
 *   (suppressed in lite and reduced-motion).
 * - Connected: aligned 0deg, "Bağlı" / "Connected".
 */
export function resolveHeaderConnectionVisual({
  connected = false,
  justReconnected = false,
  isLite = false,
  reducedMotion = false,
} = {}) {
  if (!connected) {
    return {
      phase: HEADER_CONNECTION_PHASES.DISCONNECTED,
      labelKey: "app.findingWay",
      dotTone: "off",
      emblemState: reducedMotion
        ? "aligned"
        : isLite
          ? "drifted-static"
          : "drifted",
      emblemDriftDeg: reducedMotion ? 0 : HEADER_DISCONNECT_DRIFT_DEG,
      sweepActive: false,
    };
  }

  if (justReconnected) {
    const disableMotion = Boolean(isLite || reducedMotion);
    return {
      phase: HEADER_CONNECTION_PHASES.RECONNECTED,
      labelKey: "app.connected",
      dotTone: "ok",
      emblemState: disableMotion ? "aligned" : "locking",
      emblemDriftDeg: 0,
      sweepActive: !disableMotion,
    };
  }

  return {
    phase: HEADER_CONNECTION_PHASES.CONNECTED,
    labelKey: "app.connected",
    dotTone: "ok",
    emblemState: "aligned",
    emblemDriftDeg: 0,
    sweepActive: false,
  };
}
