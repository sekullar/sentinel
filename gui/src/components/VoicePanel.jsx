import AppIcon from "./AppIcon.jsx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getToolLabel, useLocale, useT } from "../i18n/index.jsx";
import {
  DUR,
  EASE,
  flip,
  isRectUsable,
  lock,
  prefersReducedMotion,
} from "../lib/motion.js";
import { sharedMotionClock } from "../lib/motionClock.js";
import Emblem from "./Emblem.jsx";
import { ANCHOR_SELECTOR } from "./IntroSequence.jsx";
import VoiceDial from "./VoiceDial.jsx";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function MicIcon({ muted }) {
  if (muted) {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M9 9V12C9 13.66 10.34 15 12 15C12.7 15 13.34 14.76 13.85 14.36"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M15 11.2V6C15 4.34 13.66 3 12 3C10.52 3 9.29 4.07 9.05 5.48"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M19 11V12C19 13.61 18.45 15.09 17.53 16.27M5 11V12C5 15.87 8.13 19 12 19C13.34 19 14.59 18.62 15.66 17.97"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M12 19V22M8.5 22H15.5M3.5 3.5L20.5 20.5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="9"
        y="3"
        width="6"
        height="12"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <path
        d="M5 11V12C5 15.87 8.13 19 12 19C15.87 19 19 15.87 19 12V11"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d="M12 19V22M8.5 22H15.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}

function VoiceConfirmModal({ confirm, onReply }) {
  const t = useT();
  const modalRef = useRef(null);
  const noBtnRef = useRef(null);
  const [remainingSec, setRemainingSec] = useState(() =>
    Math.max(1, Math.ceil((confirm.expiresAt - Date.now()) / 1000)),
  );

  // Countdown tick (display only; authoritative 60s reject timer lives in useVoiceBridge)
  useEffect(() => {
    function updateRemaining() {
      setRemainingSec(
        Math.max(0, Math.ceil((confirm.expiresAt - Date.now()) / 1000)),
      );
    }
    updateRemaining();
    const id = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(id);
  }, [confirm.expiresAt]);

  // Strict focus trap inside confirm modal + Esc = No (does NOT close voice panel)
  useEffect(() => {
    const prevFocus = document.activeElement;
    noBtnRef.current?.focus();

    function handleKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onReply(confirm.id, false);
        return;
      }

      if (event.key !== "Tab") return;

      const container = modalRef.current;
      if (!container) return;
      const focusables = Array.from(
        container.querySelectorAll(FOCUSABLE_SELECTOR),
      );
      if (focusables.length === 0) return;

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (
        prevFocus &&
        prevFocus.isConnected &&
        typeof prevFocus.focus === "function"
      ) {
        prevFocus.focus();
      }
    };
  }, [confirm.id, onReply]);

  return (
    <div
      className="voice-confirm-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="voice-confirm-title"
      aria-describedby="voice-confirm-text"
      onClick={(event) => event.stopPropagation()}
    >
      <div ref={modalRef} className="voice-confirm-card">
        <h3 id="voice-confirm-title" className="voice-confirm-card__title">
          {t("voice.confirmTitle")}
        </h3>
        <p id="voice-confirm-text" className="voice-confirm-card__text">
          {confirm.text}
        </p>
        <p className="voice-confirm-card__countdown tabular-nums">
          {t("voice.confirmCountdown", { sec: remainingSec })}
        </p>
        <div className="voice-confirm-card__actions">
          <button
            ref={noBtnRef}
            type="button"
            className="voice-confirm-btn voice-confirm-btn--no"
            onClick={() => onReply(confirm.id, false)}
          >
            {t("voice.confirmNo")}
          </button>
          <button
            type="button"
            className="voice-confirm-btn voice-confirm-btn--yes"
            onClick={() => onReply(confirm.id, true)}
          >
            {t("voice.confirmYes")}
          </button>
        </div>
      </div>
    </div>
  );
}

function MinimizeIcon({ size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.5 5.5L8 10L12.5 5.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3.5 12.5H12.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function VoicePanel({
  state = "idle",
  transcriptEntries = [],
  levelRef = null,
  demoActive = false,
  isLite = false,
  isPaused = false,
  exiting = false,
  exitMode = "minimize",
  opening = false,
  bridgeFlight = null,
  bridgeSeq = 0,
  bridgeFlightMs = 360,
  bridgeSource = null,
  bridgeInterrupted = false,
  openingBloom = null,
  hideCenterEmblem = false,
  muted = false,
  errorMessage = null,
  canRetry = false,
  pendingConfirm = null,
  activeTools = [],
  onToggleMute,
  onMinimize,
  onRetry,
  onReplyConfirm,
  onClose,
}) {
  const t = useT();
  const locale = useLocale();
  const dialogRef = useRef(null);
  const surfaceRef = useRef(null);
  const emblemAnchorRef = useRef(null);
  const flightFlyRef = useRef(null);
  const lastFlightRectRef = useRef(null);
  const transcriptEndRef = useRef(null);
  const pendingConfirmRef = useRef(pendingConfirm);
  pendingConfirmRef.current = pendingConfirm;
  const openedViaBridgeRef = useRef(opening);
  if (opening) {
    openedViaBridgeRef.current = true;
  }
  const [flightFallback, setFlightFallback] = useState(false);
  const [landedFlightSeq, setLandedFlightSeq] = useState(-1);

  const activeFlight =
    !isLite && !isPaused && !prefersReducedMotion() && bridgeFlight
      ? bridgeFlight
      : null;

  const isClosingWithFlip =
    exiting && exitMode === "close" && activeFlight === "to-header";
  const isOpeningWithFlip = opening && activeFlight === "to-panel";

  // Unified Open/Close FLIP: header ANCHOR_SELECTOR <-> panel center emblem.
  // Interruptible via AbortSignal; captures live mid-air rect on interruption so reversal never jumps.
  useLayoutEffect(() => {
    if (!activeFlight) {
      setFlightFallback(false);
      lastFlightRectRef.current = null;
      return undefined;
    }

    const flyEl = flightFlyRef.current;
    const centerEl = emblemAnchorRef.current;
    if (!flyEl || !centerEl) {
      setFlightFallback(true);
      return undefined;
    }

    // 1. READ
    const centerRect = centerEl.getBoundingClientRect();
    const anchorEl = document.querySelector(ANCHOR_SELECTOR);
    const anchorMark = anchorEl?.closest(".emblem__mark") ?? null;
    const headerRect = anchorEl?.getBoundingClientRect() ?? null;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const savedMidAirRect = lastFlightRectRef.current;
    lastFlightRectRef.current = null;

    // 2. COMPUTE
    const isToPanel = activeFlight === "to-panel";
    const fromRect = isToPanel
      ? headerRect
      : bridgeInterrupted && isRectUsable(savedMidAirRect, vw, vh)
        ? savedMidAirRect
        : centerRect;
    const toRect = isToPanel ? centerRect : headerRect;

    const canFlip =
      isRectUsable(fromRect, vw, vh) && isRectUsable(toRect, vw, vh);
    if (!canFlip) {
      setFlightFallback(true);
      return undefined;
    }

    setFlightFallback(false);
    const duration = isToPanel ? Math.max(120, bridgeFlightMs || 360) : 340;
    const seqAtStart = bridgeSeq;

    // 3. WRITE
    const ac = new AbortController();
    let lockHandle = null;

    flyEl.style.display = "grid";
    flyEl.style.left = `${toRect.left}px`;
    flyEl.style.top = `${toRect.top}px`;
    flyEl.style.width = `${toRect.width}px`;
    flyEl.style.height = `${toRect.height}px`;
    flyEl.style.opacity = "1";

    if (anchorMark) {
      anchorMark.style.opacity = "0";
    }

    const flipHandle = flip(flyEl, {
      from: fromRect,
      to: toRect,
      duration,
      easing: EASE.compass,
      signal: ac.signal,
    });

    const restoreStyles = () => {
      if (anchorMark) {
        anchorMark.style.removeProperty("opacity");
      }
      if (flyEl) {
        flyEl.style.display = "none";
        flyEl.style.removeProperty("left");
        flyEl.style.removeProperty("top");
        flyEl.style.removeProperty("width");
        flyEl.style.removeProperty("height");
        flyEl.style.removeProperty("opacity");
      }
    };

    // Under ?clock=manual, deterministically finish WAAPI flight once manual clock reaches duration
    let unsubManual = null;
    if (sharedMotionClock.isManual()) {
      let elapsedMs = 0;
      unsubManual = sharedMotionClock.subscribe(({ dtMs }) => {
        if (ac.signal.aborted) return;
        elapsedMs += dtMs;
        if (elapsedMs >= duration - 0.5) {
          unsubManual?.();
          unsubManual = null;
          flipHandle.finish();
        }
      });
    }

    flipHandle.finished.then((res) => {
      if (ac.signal.aborted) return;
      unsubManual?.();
      unsubManual = null;
      restoreStyles();
      setLandedFlightSeq(seqAtStart);
      if (
        !isToPanel &&
        res?.status === "finished" &&
        anchorMark &&
        anchorMark.isConnected
      ) {
        lockHandle = lock(anchorMark, {
          overshootScale: 0.02,
          duration: DUR.lock,
          signal: ac.signal,
        });
      }
    });

    return () => {
      // Capture live mid-flight visual rect BEFORE cancelling so immediate reversal starts in place
      if (flyEl && flyEl.style.display !== "none") {
        const liveRect = flyEl.getBoundingClientRect();
        if (isRectUsable(liveRect, window.innerWidth, window.innerHeight)) {
          lastFlightRectRef.current = liveRect;
        }
      }
      unsubManual?.();
      ac.abort();
      flipHandle.cancel();
      lockHandle?.cancel();
      restoreStyles();
    };
  }, [activeFlight, bridgeSeq, bridgeFlightMs, bridgeInterrupted]);

  // Auto-scroll live transcript feed to newest line
  useEffect(() => {
    if (transcriptEntries.length === 0) return;
    transcriptEndRef.current?.scrollIntoView({
      behavior: isLite ? "auto" : "smooth",
      block: "end",
    });
  }, [transcriptEntries, isLite]);

  // Focus management + Esc (close) + M (minimize) + Space (mute/unmute) + Tab focus trap
  useEffect(() => {
    if (exiting) return undefined;

    const prevFocus = document.activeElement;
    surfaceRef.current?.focus();

    function handleKeyDown(event) {
      // Defer all keyboard handling to ConfirmModal while confirmation is active
      if (pendingConfirmRef.current) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      if (
        (event.key === "m" || event.key === "M") &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const target = event.target;
        const isTextInput =
          target instanceof HTMLElement &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (!isTextInput) {
          event.preventDefault();
          event.stopPropagation();
          onMinimize?.();
          return;
        }
      }

      if (event.code === "Space" || event.key === " ") {
        const target = event.target;
        const isInteractive =
          target instanceof HTMLElement &&
          (target.tagName === "BUTTON" ||
            target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);

        if (!isInteractive) {
          event.preventDefault();
          onToggleMute?.();
          return;
        }
      }

      if (event.key !== "Tab") return;

      const container = surfaceRef.current || dialogRef.current;
      if (!container) return;

      const focusables = Array.from(
        container.querySelectorAll(FOCUSABLE_SELECTOR),
      );

      if (focusables.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (focusables.length === 1) {
        event.preventDefault();
        first.focus();
        return;
      }

      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (
        prevFocus &&
        prevFocus.isConnected &&
        typeof prevFocus.focus === "function"
      ) {
        prevFocus.focus();
      }
    };
  }, [exiting, onClose, onMinimize, onToggleMute]);

  function handleBackdropClick(event) {
    if (exiting || pendingConfirm) return;
    if (
      event.target === event.currentTarget ||
      event.target?.classList?.contains("voice-panel__backdrop")
    ) {
      onClose();
    }
  }

  const statusLabel = t(`voice.${state}`);
  const muteLabel = muted ? t("voice.unmute") : t("voice.mute");
  const uniqueTools = Array.from(new Set(activeTools));

  const bridgedClass =
    openedViaBridgeRef.current && !flightFallback
      ? " voice-panel--bridged"
      : "";

  const phaseClass = exiting
    ? exitMode === "close"
      ? flightFallback || !isClosingWithFlip
        ? " voice-panel--closing-fallback"
        : " voice-panel--closing"
      : " voice-panel--minimizing"
    : opening
      ? flightFallback || !isOpeningWithFlip
        ? " voice-panel--opening-fallback"
        : " voice-panel--opening"
      : "";

  const flightEmblemAloft = Boolean(
    activeFlight && !flightFallback && landedFlightSeq !== bridgeSeq,
  );
  const dialHideEmblem = hideCenterEmblem || flightEmblemAloft;
  const flightAimed =
    (activeFlight === "to-panel" && bridgeSource === "wake") ||
    (activeFlight === "to-header" &&
      (state === "listening" || bridgeSource === "wake"));

  return (
    <div
      ref={dialogRef}
      id="voice-panel"
      className={`voice-panel${bridgedClass}${phaseClass}`}
      role="dialog"
      aria-modal={!exiting}
      aria-hidden={exiting || undefined}
      aria-labelledby="voice-panel-title"
      onClick={handleBackdropClick}
    >
      <div className="voice-panel__backdrop" aria-hidden="true" />
      <div
        ref={surfaceRef}
        className="voice-panel__surface"
        tabIndex={-1}
      >
        <div className="voice-panel__header">
          <div className="voice-panel__heading">
            <AppIcon size={28} />
            <h2 id="voice-panel-title" className="voice-panel__title">
              {t("voice.title")}
            </h2>
            {demoActive && (
              <span className="voice-panel__badge voice-panel__badge--demo">
                {t("voice.demoBadge")}
              </span>
            )}
            {muted && (
              <span className="voice-panel__badge voice-panel__badge--muted">
                {t("voice.mutedBadge")}
              </span>
            )}
          </div>

          <div className="voice-panel__header-actions">
            <button
              type="button"
              className="voice-panel__icon-btn voice-panel__minimize"
              onClick={onMinimize}
              aria-label={t("voice.minimize")}
              title={t("voice.minimize")}
            >
              <MinimizeIcon size={15} />
            </button>

            <button
              type="button"
              className="voice-panel__icon-btn voice-panel__close"
              onClick={onClose}
              aria-label={t("voice.close")}
              title={t("voice.close")}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3 3L11 11M11 3L3 11"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        </div>

        <div className="voice-panel__center">
          <div className="voice-panel__stage">
            <VoiceDial
              state={state}
              levelRef={levelRef}
              activeTools={uniqueTools}
              isLite={isLite}
              isPaused={isPaused || (exiting && exitMode === "minimize")}
              muted={muted}
              closing={exiting && exitMode === "close"}
              openingBloom={openingBloom}
              hideCenterEmblem={dialHideEmblem}
              emblemAnchorRef={emblemAnchorRef}
            />
          </div>

          <div
            className="voice-panel__status"
            data-state={state}
            role="status"
            aria-live="polite"
          >
            <span className="voice-panel__status-dot" aria-hidden="true" />
            <span className="voice-panel__status-label">{statusLabel}</span>
          </div>

          {uniqueTools.length > 0 && (
            <div className="voice-panel__tools" role="status" aria-live="polite">
              {uniqueTools.map((toolName) => (
                <span key={toolName} className="voice-panel__tool-badge">
                  <span className="voice-panel__tool-dot" aria-hidden="true" />
                  <span>
                    {t("voice.toolRunning", {
                      tool: getToolLabel(toolName, locale),
                    })}
                  </span>
                </span>
              ))}
            </div>
          )}

          {errorMessage && (
            <div className="voice-panel__error" role="alert">
              <p className="voice-panel__error-text">{errorMessage}</p>
              {canRetry && (
                <button
                  type="button"
                  className="voice-panel__retry-btn"
                  onClick={onRetry}
                >
                  {t("voice.retry")}
                </button>
              )}
            </div>
          )}
        </div>

        <div
          className="voice-panel__transcript"
          aria-live="polite"
          aria-relevant="additions text"
        >
          {transcriptEntries.length > 0 ? (
            <div className="voice-panel__transcript-list">
              {transcriptEntries.map((entry) => (
                <div
                  key={entry.id}
                  className={`voice-transcript-item voice-transcript-item--${entry.role} ${
                    entry.final
                      ? "voice-transcript-item--final"
                      : "voice-transcript-item--interim"
                  }`}
                >
                  <span className="voice-transcript-item__role">
                    {entry.role === "assistant"
                      ? t("voice.roleAssistant")
                      : t("voice.roleUser")}
                  </span>
                  <p className="voice-transcript-item__text">{entry.text}</p>
                </div>
              ))}
              <div ref={transcriptEndRef} aria-hidden="true" />
            </div>
          ) : (
            <p className="voice-panel__transcript-empty">
              {t("voice.emptyTranscript")}
            </p>
          )}
        </div>

        <div className="voice-panel__dock">
          <div className="voice-panel__controls">
            <button
              type="button"
              className={`voice-dock-btn voice-dock-btn--mic${muted ? " voice-dock-btn--muted" : ""}`}
              onClick={onToggleMute}
              aria-pressed={muted}
              aria-label={muteLabel}
              title={muteLabel}
            >
              <MicIcon muted={muted} />
              <span>{muteLabel}</span>
            </button>

            <button
              type="button"
              className="voice-dock-btn voice-dock-btn--minimize"
              onClick={onMinimize}
              aria-label={t("voice.minimize")}
              title={t("voice.minimize")}
            >
              <MinimizeIcon size={16} />
              <span>{t("voice.minimize")}</span>
            </button>

            <button
              type="button"
              className="voice-dock-btn voice-dock-btn--end"
              onClick={onClose}
              aria-label={t("voice.close")}
              title={t("voice.close")}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                />
              </svg>
              <span>{t("voice.close")}</span>
            </button>
          </div>

          <p className="voice-panel__hint">{t("voice.shortcutHint")}</p>
        </div>

        {pendingConfirm && !exiting && (
          <VoiceConfirmModal
            confirm={pendingConfirm}
            onReply={onReplyConfirm}
          />
        )}
      </div>

      {activeFlight && !flightFallback && (
        <div
          ref={flightFlyRef}
          className={`voice-flight-emblem voice-flight-emblem--${activeFlight}${flightAimed ? " voice-flight-emblem--aimed" : ""}`}
          style={{ display: "none" }}
          aria-hidden="true"
        >
          <Emblem variant="mark" size="100%" animated={false} />
        </div>
      )}
    </div>
  );
}
