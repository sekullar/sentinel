import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n/index.jsx";
import {
  HEADER_CROSSFADE_MS,
  HEADER_RECONNECT_SWEEP_MS,
  invertVisibleTheme,
  resolveHeaderConnectionVisual,
} from "../lib/headerHelpers.js";
import { EASE } from "../lib/motion.js";
import {
  WAKE_BRIDGE_PHASES,
  WAKE_BRIDGE_SUBPHASES,
  WAKE_BRIDGE_TIMINGS,
  WAKE_NEEDLE_ANGLE_DEG,
} from "../lib/wakeBridgeMachine.js";
import Emblem from "./Emblem.jsx";

const DISCONNECT_ARM_DELAY_MS = 250;

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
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

function SunIcon({ className }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="4"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <path
        d="M12 2.5V5M12 19V21.5M4.93 4.93L6.7 6.7M17.3 17.3L19.07 19.07M2.5 12H5M19 12H21.5M4.93 19.07L6.7 17.3M17.3 6.7L19.07 4.93"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function MoonIcon({ className }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M20.2 14.3A8.5 8.5 0 0 1 9.7 3.8a8.5 8.5 0 1 0 10.5 10.5Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function Header({
  connected = false,
  reconnectAttempt = 0,
  theme = "system",
  effectiveTheme = "dark",
  systemPrefersLight = false,
  onThemeChange,
  introActive = false,
  drawerOpen = false,
  onToggleDrawer,
  isLite = false,
  isPaused = false,
  wakeActive = false,
  wakePhrase = "",
  wakeFlashing = false,
  wakeBridge = null,
  onOpenVoice,
}) {
  const t = useT();
  const reducedMotion = useReducedMotion();
  const brandRef = useRef(null);

  const [justReconnected, setJustReconnected] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const hasConnectedOnceRef = useRef(Boolean(connected));
  const wasDisconnectedRef = useRef(false);
  const sweepTimerRef = useRef(null);
  const disconnectArmTimerRef = useRef(null);

  useEffect(() => {
    if (disconnectArmTimerRef.current !== null) {
      window.clearTimeout(disconnectArmTimerRef.current);
      disconnectArmTimerRef.current = null;
    }

    if (connected) {
      hasConnectedOnceRef.current = true;
      if (wasDisconnectedRef.current) {
        wasDisconnectedRef.current = false;
        setJustReconnected(true);
        setReconnectSeq((prev) => prev + 1);
        if (sweepTimerRef.current !== null) {
          window.clearTimeout(sweepTimerRef.current);
        }
        sweepTimerRef.current = window.setTimeout(() => {
          sweepTimerRef.current = null;
          setJustReconnected(false);
        }, HEADER_RECONNECT_SWEEP_MS);
      }
      return undefined;
    }

    // Disconnected
    if (sweepTimerRef.current !== null) {
      window.clearTimeout(sweepTimerRef.current);
      sweepTimerRef.current = null;
    }
    setJustReconnected(false);

    if (hasConnectedOnceRef.current || reconnectAttempt > 0) {
      wasDisconnectedRef.current = true;
      return undefined;
    }

    disconnectArmTimerRef.current = window.setTimeout(() => {
      disconnectArmTimerRef.current = null;
      wasDisconnectedRef.current = true;
    }, DISCONNECT_ARM_DELAY_MS);

    return () => {
      if (disconnectArmTimerRef.current !== null) {
        window.clearTimeout(disconnectArmTimerRef.current);
        disconnectArmTimerRef.current = null;
      }
    };
  }, [connected, reconnectAttempt]);

  useEffect(() => {
    return () => {
      if (sweepTimerRef.current !== null) {
        window.clearTimeout(sweepTimerRef.current);
        sweepTimerRef.current = null;
      }
      if (disconnectArmTimerRef.current !== null) {
        window.clearTimeout(disconnectArmTimerRef.current);
        disconnectArmTimerRef.current = null;
      }
    };
  }, []);

  const connectionVisual = resolveHeaderConnectionVisual({
    connected,
    justReconnected,
    isLite,
    reducedMotion,
  });

  const connectionText = t(connectionVisual.labelKey);

  // Symmetric <= 150ms cross-fade for badge text changes
  const [prevBadgeText, setPrevBadgeText] = useState(null);
  const lastBadgeTextRef = useRef(connectionText);
  useEffect(() => {
    if (lastBadgeTextRef.current === connectionText) return undefined;
    const oldText = lastBadgeTextRef.current;
    lastBadgeTextRef.current = connectionText;

    if (isLite) {
      setPrevBadgeText(null);
      return undefined;
    }

    setPrevBadgeText(oldText);
    const timer = window.setTimeout(() => {
      setPrevBadgeText(null);
    }, HEADER_CROSSFADE_MS);
    return () => window.clearTimeout(timer);
  }, [connectionText, isLite]);

  const hasDesktop =
    typeof window !== "undefined" && Boolean(window.sentinelDesktop);
  const isDark = effectiveTheme === "dark";
  const themeToggleLabel = isDark
    ? t("app.switchToLight")
    : t("app.switchToDark");

  function handleThemeToggle(event) {
    if (introActive) return;
    const nextTheme = invertVisibleTheme(theme, systemPrefersLight);
    onThemeChange?.(nextTheme, event.currentTarget);
  }

  // Wake moment: header emblem needle turns to wake bearing & locks (<= 240ms) or returns to 0deg (kilit tık)
  const wakeNeedleSeq = wakeBridge?.needleLockSeq ?? 0;
  const wakeNeedleTargetDeg = wakeBridge?.needleTargetDeg ?? 0;
  const wakeSonarSeq = wakeBridge?.sonarSeq ?? 0;

  useLayoutEffect(() => {
    if (!wakeNeedleSeq || isLite || reducedMotion || isPaused) return undefined;
    if (typeof document !== "undefined" && document.hidden) return undefined;
    const needleEl = brandRef.current?.querySelector(".emblem__needle");
    if (!needleEl || typeof needleEl.animate !== "function") return undefined;

    const toWake = wakeNeedleTargetDeg !== 0;
    const keyframes = toWake
      ? [
          { transform: "rotate(0deg)", offset: 0, easing: EASE.search },
          {
            transform: `rotate(${WAKE_NEEDLE_ANGLE_DEG - 2.2}deg)`,
            offset: 0.54,
            easing: EASE.settle,
          },
          { transform: `rotate(${WAKE_NEEDLE_ANGLE_DEG}deg)`, offset: 1 },
        ]
      : [
          {
            transform: `rotate(${WAKE_NEEDLE_ANGLE_DEG}deg)`,
            offset: 0,
            easing: EASE.heading,
          },
          { transform: "rotate(2.2deg)", offset: 0.54, easing: EASE.settle },
          { transform: "rotate(0deg)", offset: 1 },
        ];

    const duration = toWake
      ? WAKE_BRIDGE_TIMINGS.wakeTurnMs
      : WAKE_BRIDGE_TIMINGS.needleReturnMs;

    let anim = null;
    try {
      needleEl.style.willChange = "transform";
      anim = needleEl.animate(keyframes, {
        duration,
        fill: "none",
      });
    } catch {
      needleEl.style.removeProperty("will-change");
      return undefined;
    }

    const cleanup = () => {
      needleEl.style.removeProperty("will-change");
    };
    anim.finished.then(cleanup, cleanup);

    return () => {
      try {
        anim?.cancel();
      } catch {
        // ignore
      }
      cleanup();
    };
  }, [wakeNeedleSeq, wakeNeedleTargetDeg, isLite, reducedMotion, isPaused]);

  // Wake moment: single one-shot sonar wave from emblem sensing tip (scale 1 -> 2.2, <= 600ms)
  useLayoutEffect(() => {
    if (!wakeSonarSeq || isLite || reducedMotion || isPaused) return undefined;
    if (typeof document !== "undefined" && document.hidden) return undefined;
    const waveEl = brandRef.current?.querySelector(".emblem__wake-wave");
    if (!waveEl || typeof waveEl.animate !== "function") return undefined;

    let anim = null;
    try {
      waveEl.style.willChange = "transform, opacity";
      anim = waveEl.animate(
        [
          { transform: "scale(1)", opacity: 0.92, offset: 0 },
          { transform: "scale(1.65)", opacity: 0.48, offset: 0.48 },
          { transform: "scale(2.2)", opacity: 0, offset: 1 },
        ],
        {
          duration: WAKE_BRIDGE_TIMINGS.wakeSonarMs,
          easing: EASE.heading,
          iterations: 1,
          fill: "none",
        },
      );
    } catch {
      waveEl.style.removeProperty("will-change");
      return undefined;
    }

    const cleanup = () => {
      waveEl.style.removeProperty("will-change");
    };
    anim.finished.then(cleanup, cleanup);

    return () => {
      try {
        anim?.cancel();
      } catch {
        // ignore
      }
      cleanup();
    };
  }, [wakeSonarSeq, isLite, reducedMotion, isPaused]);

  const isWakeAimed = Boolean(wakeBridge && wakeBridge.needleTargetDeg !== 0);
  const isWakeTurning = Boolean(
    wakeBridge &&
      wakeBridge.phase === WAKE_BRIDGE_PHASES.WAKING &&
      wakeBridge.subphase === WAKE_BRIDGE_SUBPHASES.TURN,
  );

  const brandClasses = [
    "header-brand",
    `header-brand--${connectionVisual.emblemState}`,
    isWakeAimed ? "header-brand--wake-aimed" : "",
    isWakeTurning ? "header-brand--wake-turn" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <header
      className={`app-header app-header--${connectionVisual.phase}`}
      data-connection-phase={connectionVisual.phase}
    >
      <div
        ref={brandRef}
        className={brandClasses}
        data-wake-phase={wakeBridge?.phase || WAKE_BRIDGE_PHASES.IDLE}
      >
        <Emblem
          variant="lockup"
          size={30}
          as="h1"
          label={t("app.title")}
          className="header-emblem-lockup"
        />
      </div>

      <div
        className="header-controls"
        data-intro-stagger=""
        style={{ "--si": 0 }}
      >
        {wakeActive && (
          <span
            className={`wake-indicator${wakeFlashing ? " wake-indicator--flash" : ""}`}
            title={t("wake.headerIndicatorTitle", { phrase: wakePhrase })}
            aria-label={t("wake.headerIndicatorTitle", { phrase: wakePhrase })}
          >
            <span className="wake-indicator__dot" aria-hidden="true" />
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="9"
                y="3"
                width="6"
                height="12"
                rx="3"
                stroke="currentColor"
                strokeWidth="2"
              />
              <path
                d="M5 11V12C5 15.87 8.13 19 12 19C15.87 19 19 15.87 19 12V11M12 19V22"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </span>
        )}

        {hasDesktop && (
          <button
            type="button"
            className="header-button"
            onClick={() => window.sentinelDesktop.openPanel()}
          >
            {t("app.links")}
          </button>
        )}

        {isLite && <span className="perf-badge">{t("perf.liteBadge")}</span>}

        <button
          type="button"
          className={`header-button header-voice-btn${wakeFlashing ? " header-voice-btn--flash" : ""}`}
          onClick={onOpenVoice}
          disabled={!connected}
          aria-label={t("voice.open")}
          title={connected ? t("voice.open") : t("app.disconnected")}
          aria-haspopup="dialog"
          aria-controls="voice-panel"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <rect
              x="9"
              y="3"
              width="6"
              height="12"
              rx="3"
              stroke="currentColor"
              strokeWidth="1.8"
            />
            <path
              d="M5 11V12C5 15.87 8.13 19 12 19C15.87 19 19 15.87 19 12V11M12 19V22M8.5 22H15.5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
          <span className="header-voice-btn__label">{t("voice.trigger")}</span>
        </button>

        <button
          type="button"
          className="header-button header-theme-btn"
          onClick={handleThemeToggle}
          disabled={introActive}
          aria-label={themeToggleLabel}
          aria-pressed={isDark}
          title={themeToggleLabel}
          data-effective-theme={effectiveTheme}
        >
          <span className="header-theme-btn__icons" aria-hidden="true">
            <SunIcon
              className={`header-theme-btn__icon header-theme-btn__icon--sun ${
                isDark
                  ? "header-theme-btn__icon--active"
                  : "header-theme-btn__icon--hidden"
              }`}
            />
            <MoonIcon
              className={`header-theme-btn__icon header-theme-btn__icon--moon ${
                !isDark
                  ? "header-theme-btn__icon--active"
                  : "header-theme-btn__icon--hidden"
              }`}
            />
          </span>
        </button>

        <div
          className={`header-connection header-connection--${connectionVisual.phase}`}
          title={connectionText}
          aria-label={connectionText}
          role="status"
          aria-live="polite"
        >
          <span
            className={`status-dot status-dot--${connectionVisual.dotTone}`}
            aria-hidden="true"
          />
          <span className="header-connection__label">
            {prevBadgeText !== null && (
              <span
                key={`exit-${prevBadgeText}`}
                className="header-connection__text header-connection__text--exiting"
                aria-hidden="true"
              >
                {prevBadgeText}
              </span>
            )}
            <span
              key={`cur-${connectionText}`}
              className={`header-connection__text${prevBadgeText !== null ? " header-connection__text--entering" : ""}`}
            >
              {connectionText}
            </span>
          </span>
        </div>

        <button
          type="button"
          className="header-button header-drawer-btn"
          aria-expanded={drawerOpen}
          aria-controls="sentinel-rail"
          onClick={onToggleDrawer}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M2.5 4H13.5M2.5 8H13.5M2.5 12H13.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <span>{t("rail.open")}</span>
        </button>
      </div>

      {connectionVisual.sweepActive && (
        <span
          key={`sweep-${reconnectSeq}`}
          className="header-reconnect-sweep"
          aria-hidden="true"
        />
      )}
    </header>
  );
}
