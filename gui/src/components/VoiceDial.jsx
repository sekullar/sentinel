import { memo, useEffect, useId, useRef, useState } from "react";
import { sharedMotionClock } from "../lib/motionClock.js";
import {
  DEFAULT_DARK_PALETTE,
  DEFAULT_LIGHT_PALETTE,
  computeDialCanvasMetrics,
  computeStaticDialState,
  createDialState,
  parseCssColorToRgb,
  renderDial,
  stepDial,
} from "../lib/voiceDialGeometry.js";
import { CANE_PATH_DEFAULT, CANE_TIP_DEFAULT } from "./Emblem.jsx";
import { CARDINAL_TICK_GEOM, MINOR_TICK_GEOM } from "./intro/introTimeline.js";

const CLOSE_CONTRACT_SEC = 0.22;

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return Boolean(
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    setReduced(mq.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    mq.addListener(update);
    return () => mq.removeListener(update);
  }, []);

  return reduced;
}

function readDialPalette(el) {
  if (!el || typeof window === "undefined") return DEFAULT_DARK_PALETTE;
  const app = el.closest(".app");
  const isLight =
    document.documentElement?.dataset?.theme === "light" ||
    Boolean(app?.classList.contains("theme-light")) ||
    (!app?.classList.contains("theme-dark") &&
      Boolean(window.matchMedia?.("(prefers-color-scheme: light)").matches));

  const fallback = isLight ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE;
  const styles = window.getComputedStyle(el);

  return {
    textRgb: parseCssColorToRgb(
      styles.getPropertyValue("--text"),
      fallback.textRgb,
    ),
    accentRgb: parseCssColorToRgb(
      styles.getPropertyValue("--accent"),
      fallback.accentRgb,
    ),
    cyanRgb: parseCssColorToRgb(
      styles.getPropertyValue("--emblem-cyan"),
      fallback.cyanRgb,
    ),
    liveRgb: parseCssColorToRgb(
      styles.getPropertyValue("--live"),
      fallback.liveRgb,
    ),
    surfaceRgb: parseCssColorToRgb(
      styles.getPropertyValue("--surface"),
      fallback.surfaceRgb,
    ),
    isLight,
  };
}

function LiteStaticDial({ state, activeTools, muted, hideCenterEmblem }) {
  const uid = useId().replace(/:/g, "");
  const gradCane = `${uid}-lite-cane`;
  const snapshot = computeStaticDialState(state, { activeTools, muted });
  const isSpeaking = snapshot.effectiveMode === "speaking";
  const wp = snapshot.toolWaypoint;
  const wpRad = wp.active ? (wp.bearingDeg * Math.PI) / 180 : 0;
  const wpX = 32 + 26 * Math.sin(wpRad);
  const wpY = 32 - 26 * Math.cos(wpRad);

  return (
    <svg
      className="voice-dial__lite-svg"
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id={gradCane}
          x1="32"
          y1="10"
          x2="32"
          y2="54"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="var(--accent, #58aef2)" />
          <stop
            offset="100%"
            stopColor={
              isSpeaking ? "var(--live, #f0b34e)" : "var(--emblem-cyan, #38d2ff)"
            }
          />
        </linearGradient>
      </defs>

      <circle
        cx="32"
        cy="32"
        r="26"
        stroke="currentColor"
        strokeWidth="0.9"
        strokeOpacity={muted ? "0.1" : "0.18"}
      />

      <g opacity={muted ? "0.45" : "1"}>
        {MINOR_TICK_GEOM.map((t) => (
          <line
            key={t.k}
            x1={t.x1}
            y1={t.y1}
            x2={t.x2}
            y2={t.y2}
            stroke="currentColor"
            strokeWidth="0.7"
            strokeOpacity="0.28"
            strokeLinecap="round"
          />
        ))}
        {CARDINAL_TICK_GEOM.map((t) => {
          const isNorth = t.k === 0;
          return (
            <line
              key={t.k}
              x1={t.x1}
              y1={t.y1}
              x2={t.x2}
              y2={t.y2}
              stroke={
                isNorth
                  ? isSpeaking
                    ? "var(--live, #f0b34e)"
                    : "var(--accent, #58aef2)"
                  : "currentColor"
              }
              strokeWidth={isNorth ? "1.6" : "1.15"}
              strokeOpacity={isNorth ? "0.9" : "0.46"}
              strokeLinecap="round"
            />
          );
        })}
      </g>

      {wp.active && (
        <circle
          cx={wpX}
          cy={wpY}
          r="2.4"
          fill="var(--surface, #10151f)"
          stroke="var(--accent, #58aef2)"
          strokeWidth="1.2"
        />
      )}

      {!hideCenterEmblem && (
        <g
          transform={`rotate(${snapshot.needleDeg} 32 32)`}
          opacity={muted ? "0.56" : "1"}
        >
          <path
            d={CANE_PATH_DEFAULT}
            stroke={`url(#${gradCane})`}
            strokeWidth="4.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle
            cx={CANE_TIP_DEFAULT.x}
            cy={CANE_TIP_DEFAULT.y}
            r="3.2"
            fill={
              isSpeaking ? "var(--live, #f0b34e)" : "var(--emblem-cyan, #38d2ff)"
            }
          />
          <circle
            cx={CANE_TIP_DEFAULT.x - 0.8}
            cy={CANE_TIP_DEFAULT.y - 0.8}
            r="1.05"
            fill="#ffffff"
          />
        </g>
      )}
    </svg>
  );
}

function VoiceDial({
  state = "idle",
  levelRef = null,
  activeTools = [],
  isLite = false,
  isPaused = false,
  muted = false,
  closing = false,
  openingBloom = null,
  hideCenterEmblem = false,
  emblemAnchorRef = null,
  className = "",
}) {
  const safeState =
    state === "listening" || state === "thinking" || state === "speaking"
      ? state
      : "idle";

  const reducedMotion = useReducedMotion();
  const containerRef = useRef(null);
  const canvasRef = useRef(null);

  const stateRef = useRef(safeState);
  stateRef.current = safeState;
  const toolsRef = useRef(activeTools);
  toolsRef.current = activeTools;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const closingRef = useRef(closing);
  closingRef.current = closing;
  const hideEmblemRef = useRef(hideCenterEmblem);
  hideEmblemRef.current = hideCenterEmblem;

  const dialStateRef = useRef(createDialState(safeState));
  const closingProgressRef = useRef(0);
  const bloomMetaRef = useRef({
    seq: -1,
    active: false,
    elapsedSec: 0,
    delaySec: 0,
    durationSec: 0.42,
  });
  const paletteRef = useRef(DEFAULT_DARK_PALETTE);
  const sizeRef = useRef({ cssPx: 260, dpr: 1 });
  const drawNowRef = useRef(null);

  if (!closing) {
    closingProgressRef.current = 0;
  }

  // Arm 60-tick outward bloom when a new opening bridge begins (North first, --ease-compass)
  if (
    openingBloom &&
    !isLite &&
    !reducedMotion &&
    !isPaused &&
    !closing &&
    openingBloom.seq !== bloomMetaRef.current.seq
  ) {
    bloomMetaRef.current = {
      seq: openingBloom.seq,
      active: true,
      elapsedSec: 0,
      delaySec: Math.max(0, (Number(openingBloom.delayMs) || 0) / 1000),
      durationSec: Math.max(0.05, (Number(openingBloom.durationMs) || 420) / 1000),
    };
  } else if (!openingBloom && bloomMetaRef.current.active) {
    bloomMetaRef.current.active = false;
  }

  // Main canvas lifecycle: DPR sizing, theme token observation, single sharedMotionClock loop
  useEffect(() => {
    if (isLite) return undefined;

    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return undefined;

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return undefined;

    let disposed = false;

    function refreshPalette() {
      paletteRef.current = readDialPalette(container);
    }

    function syncSize() {
      const rect = container.getBoundingClientRect();
      const visualCss = Math.min(rect.width, rect.height) || 260;
      const metrics = computeDialCanvasMetrics(
        visualCss,
        window.devicePixelRatio || 1,
      );
      if (
        canvas.width !== metrics.backingPx ||
        canvas.height !== metrics.backingPx
      ) {
        canvas.width = metrics.backingPx;
        canvas.height = metrics.backingPx;
      }
      sizeRef.current = { cssPx: metrics.visualCssPx, dpr: metrics.dpr };
    }

    function drawCurrent(dtSec) {
      if (disposed) return;
      const { cssPx, dpr } = sizeRef.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (reducedMotion) {
        const snap = computeStaticDialState(stateRef.current, {
          activeTools: toolsRef.current,
          muted: mutedRef.current,
        });
        snap.hideCenterEmblem = hideEmblemRef.current;
        snap.closingProgress = closingRef.current ? 0.5 : 0;
        dialStateRef.current = snap;
        renderDial(ctx, cssPx, snap, paletteRef.current);
        return;
      }

      if (closingRef.current && dtSec > 0) {
        closingProgressRef.current = Math.min(
          1,
          closingProgressRef.current + dtSec / CLOSE_CONTRACT_SEC,
        );
      }

      const bloom = bloomMetaRef.current;
      if (bloom.active && !closingRef.current && dtSec > 0) {
        bloom.elapsedSec += dtSec;
      }

      const rawLevel = Number(levelRef?.current) || 0;
      const next = stepDial(dialStateRef.current, dtSec, {
        state: stateRef.current,
        level: rawLevel,
        muted: mutedRef.current,
        activeTools: toolsRef.current,
        openBloomActive: bloom.active && !closingRef.current,
        openElapsedSec: bloom.elapsedSec,
        openBloomDelaySec: bloom.delaySec,
        openBloomDurationSec: bloom.durationSec,
        closing: closingRef.current,
        closingProgress: closingProgressRef.current,
        hideCenterEmblem: hideEmblemRef.current,
      });
      if (
        bloom.active &&
        !closingRef.current &&
        bloom.elapsedSec >= bloom.delaySec + bloom.durationSec
      ) {
        bloom.active = false;
      }
      dialStateRef.current = next;
      renderDial(ctx, cssPx, next, paletteRef.current);
    }

    drawNowRef.current = () => drawCurrent(0);

    refreshPalette();
    syncSize();
    drawCurrent(0);

    let resizeObserver = null;
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        syncSize();
        drawCurrent(0);
      });
      resizeObserver.observe(container);
    }

    // Re-read CSS color tokens when theme changes
    let themeObserver = null;
    if (typeof MutationObserver === "function") {
      themeObserver = new MutationObserver(() => {
        refreshPalette();
        drawCurrent(0);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
      const appEl = container.closest(".app");
      if (appEl) {
        themeObserver.observe(appEl, {
          attributes: true,
          attributeFilter: ["class"],
        });
      }
    }

    const mqScheme = window.matchMedia?.("(prefers-color-scheme: light)");
    const handleSchemeChange = () => {
      refreshPalette();
      drawCurrent(0);
    };
    if (mqScheme) {
      if (typeof mqScheme.addEventListener === "function") {
        mqScheme.addEventListener("change", handleSchemeChange);
      } else if (typeof mqScheme.addListener === "function") {
        mqScheme.addListener(handleSchemeChange);
      }
    }

    let unsubscribeClock = null;
    if (!reducedMotion && !isPaused) {
      unsubscribeClock = sharedMotionClock.subscribe(
        ({ dtSec }) => {
          drawCurrent(dtSec);
        },
        {
          onReset: () => {
            closingProgressRef.current = 0;
            bloomMetaRef.current.elapsedSec = 0;
            dialStateRef.current = createDialState(stateRef.current);
          },
        },
      );
    }

    return () => {
      disposed = true;
      drawNowRef.current = null;
      unsubscribeClock?.();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      if (mqScheme) {
        if (typeof mqScheme.removeEventListener === "function") {
          mqScheme.removeEventListener("change", handleSchemeChange);
        } else if (typeof mqScheme.removeListener === "function") {
          mqScheme.removeListener(handleSchemeChange);
        }
      }
    };
  }, [isLite, isPaused, reducedMotion, levelRef]);

  // Immediate redraw on prop changes for reduced-motion, paused, or manual clock mode
  useEffect(() => {
    if (isLite) return;
    if (reducedMotion || isPaused || sharedMotionClock.isManual()) {
      drawNowRef.current?.();
    }
  }, [
    isLite,
    reducedMotion,
    isPaused,
    safeState,
    activeTools,
    muted,
    closing,
    openingBloom,
    hideCenterEmblem,
  ]);

  const effectiveMode =
    Array.isArray(activeTools) &&
    activeTools.length > 0 &&
    safeState !== "speaking"
      ? "tool"
      : safeState;

  return (
    <div
      ref={containerRef}
      className={`voice-dial voice-dial--${effectiveMode}${muted ? " voice-dial--muted" : ""}${isLite ? " voice-dial--lite" : ""}${className ? ` ${className}` : ""}`}
      data-state={effectiveMode}
      aria-hidden="true"
    >
      {isLite ? (
        <LiteStaticDial
          state={safeState}
          activeTools={activeTools}
          muted={muted}
          hideCenterEmblem={hideCenterEmblem}
        />
      ) : (
        <canvas ref={canvasRef} className="voice-dial__canvas" />
      )}

      {/* Invisible geometry anchor matching canvas S-cane 64x64 box for FLIP flights */}
      <span
        ref={emblemAnchorRef}
        className="voice-dial__emblem-anchor"
        data-voice-emblem="panel"
        aria-hidden="true"
      />
    </div>
  );
}

export default memo(VoiceDial);
