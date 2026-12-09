import { memo, useCallback, useEffect, useState } from "react";
import { getToolLabel, useLocale, useT } from "../i18n/index.jsx";
import Emblem from "./Emblem.jsx";

function DockMicIcon({ muted }) {
  if (muted) {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M9 9V12C9 13.66 10.34 15 12 15C12.7 15 13.34 14.76 13.85 14.36"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M15 11.2V6C15 4.34 13.66 3 12 3C10.52 3 9.29 4.07 9.05 5.48"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M19 11V12C19 13.61 18.45 15.09 17.53 16.27M5 11V12C5 15.87 8.13 19 12 19C13.34 19 14.59 18.62 15.66 17.97"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M12 19V22M8.5 22H15.5M3.5 3.5L20.5 20.5"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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
  );
}

function VoiceDock({
  state = "idle",
  lastTranscript = null,
  muted = false,
  errorMessage = null,
  pendingConfirm = null,
  activeTools = [],
  exiting = false,
  hideEmblem = false,
  onToggleMute,
  onExpand,
  onClose,
  onRegisterLevelTarget,
}) {
  const t = useT();
  const locale = useLocale();
  const safeState =
    state === "listening" || state === "thinking" || state === "speaking"
      ? state
      : "idle";

  const [confirmSec, setConfirmSec] = useState(() =>
    pendingConfirm
      ? Math.max(0, Math.ceil((pendingConfirm.expiresAt - Date.now()) / 1000))
      : 0,
  );

  // Display countdown while minimized so user sees remaining approval window
  useEffect(() => {
    if (!pendingConfirm) {
      setConfirmSec(0);
      return undefined;
    }
    function updateSec() {
      setConfirmSec(
        Math.max(0, Math.ceil((pendingConfirm.expiresAt - Date.now()) / 1000)),
      );
    }
    updateSec();
    const id = window.setInterval(updateSec, 1000);
    return () => window.clearInterval(id);
  }, [pendingConfirm]);

  const setLevelRingNode = useCallback(
    (node) => {
      onRegisterLevelTarget?.(node);
    },
    [onRegisterLevelTarget],
  );

  useEffect(() => {
    return () => {
      onRegisterLevelTarget?.(null);
    };
  }, [onRegisterLevelTarget]);

  const statusLabel = t(`voice.${safeState}`);
  const muteLabel = muted ? t("voice.unmute") : t("voice.mute");
  const firstActiveTool = activeTools.length > 0 ? activeTools[0] : null;
  const lastText = lastTranscript?.text ? lastTranscript.text.trim() : "";
  const lastRole =
    lastTranscript?.role === "assistant"
      ? t("voice.roleAssistant")
      : t("voice.roleUser");

  function handleActionClick(event, handler) {
    event.stopPropagation();
    handler?.();
  }

  return (
    <div
      id="voice-dock"
      className={`voice-dock voice-dock--${safeState}${muted ? " voice-dock--muted" : ""}${errorMessage ? " voice-dock--error" : ""}${pendingConfirm ? " voice-dock--confirm" : ""}${exiting ? " voice-dock--exiting" : ""}`}
      data-state={safeState}
      role="region"
      aria-label={t("voice.dockLabel")}
      aria-hidden={exiting || undefined}
      onClick={() => {
        if (!exiting) onExpand?.();
      }}
    >
      <button
        type="button"
        className="voice-dock__main"
        onClick={(event) => handleActionClick(event, onExpand)}
        aria-label={t("voice.expand")}
        tabIndex={exiting ? -1 : 0}
      >
        <span
          className={`voice-dock__dial${hideEmblem ? " voice-dock__dial--hidden" : ""}`}
          data-voice-emblem="dock"
          aria-hidden="true"
        >
          <span ref={setLevelRingNode} className="voice-dock__dial-level" />
          <span className="voice-dock__dial-ring" />
          <span className="voice-dock__dial-emblem">
            <Emblem variant="mark" size={22} animated={false} />
          </span>
        </span>

        <span className="voice-dock__info">
          <span className="voice-dock__top">
            <span className="voice-dock__live-text">
              {t("voice.liveRunning")}
            </span>
            <span className="voice-dock__state" data-state={safeState}>
              <span className="voice-dock__state-dot" aria-hidden="true" />
              <span>{statusLabel}</span>
            </span>
            {muted && (
              <span className="voice-dock__badge voice-dock__badge--muted">
                {t("voice.mutedBadge")}
              </span>
            )}
            {firstActiveTool && (
              <span className="voice-dock__badge voice-dock__badge--tool">
                {t("voice.toolRunning", {
                  tool: getToolLabel(firstActiveTool, locale),
                })}
              </span>
            )}
            {pendingConfirm && (
              <span className="voice-dock__badge voice-dock__badge--confirm tabular-nums">
                {t("voice.confirmTitle")} · {confirmSec}s
              </span>
            )}
          </span>

          {errorMessage ? (
            <span
              className="voice-dock__sub voice-dock__sub--error"
              role="alert"
              title={errorMessage}
            >
              {errorMessage}
            </span>
          ) : lastText ? (
            <span className="voice-dock__sub" title={`${lastRole}: ${lastText}`}>
              <strong className="voice-dock__sub-role">{lastRole}:</strong>{" "}
              {lastText}
            </span>
          ) : null}
        </span>
      </button>

      <div
        className="voice-dock__actions"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className={`voice-dock__btn${muted ? " voice-dock__btn--muted" : ""}`}
          onClick={(event) => handleActionClick(event, onToggleMute)}
          aria-pressed={muted}
          aria-label={muteLabel}
          title={muteLabel}
          tabIndex={exiting ? -1 : 0}
        >
          <DockMicIcon muted={muted} />
        </button>

        <button
          type="button"
          className="voice-dock__btn voice-dock__btn--expand"
          onClick={(event) => handleActionClick(event, onExpand)}
          aria-label={t("voice.expand")}
          title={t("voice.expand")}
          tabIndex={exiting ? -1 : 0}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M3.5 10L8 5.5L12.5 10"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        <button
          type="button"
          className="voice-dock__btn voice-dock__btn--close"
          onClick={(event) => handleActionClick(event, onClose)}
          aria-label={t("voice.close")}
          title={t("voice.close")}
          tabIndex={exiting ? -1 : 0}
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
              strokeWidth="1.7"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

export default memo(VoiceDock);
