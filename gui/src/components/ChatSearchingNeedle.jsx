import { memo, useLayoutEffect, useRef } from "react";
import { useExitPhase } from "../hooks/useExitPhase.js";
import { useT } from "../i18n/index.jsx";
import { NEEDLE_PHASES } from "../lib/chatHelpers.js";
import { DUR, lock } from "../lib/motion.js";
import { formatToolRouteLabel } from "../lib/toolRoute.js";

const TOOL_LABEL_EXIT_MS = 180;

function ChatSearchingNeedle({
  phase,
  isLite = false,
  activeToolName = null,
  lockSeq = 0,
}) {
  const t = useT();
  const needleRef = useRef(null);
  const lastToolNameRef = useRef(activeToolName);
  if (activeToolName) {
    lastToolNameRef.current = activeToolName;
  }

  const hasTool = Boolean(activeToolName);
  const toolExit = useExitPhase(hasTool, TOOL_LABEL_EXIT_MS, { isLite });
  const showToolLabel = hasTool || toolExit.mounted;
  const toolExiting = !hasTool && toolExit.mounted;
  const displayToolName = hasTool ? activeToolName : lastToolNameRef.current;

  // Tactile "kilit tık" when reply or tool completion locks needle to North
  useLayoutEffect(() => {
    if (phase !== NEEDLE_PHASES.LOCKING || isLite) return undefined;
    const el = needleRef.current;
    if (!el) return undefined;

    const ac = new AbortController();
    const handle = lock(el, {
      deg: -10,
      overshootDeg: 2.5,
      duration: DUR.lock,
      signal: ac.signal,
    });

    return () => {
      ac.abort();
      handle.cancel();
    };
  }, [phase, lockSeq, isLite]);

  let labelKey = "chat.waiting";
  if (phase === NEEDLE_PHASES.SLOW) {
    labelKey = "chat.waitingSlow";
  } else if (phase === NEEDLE_PHASES.STALLED) {
    labelKey = "chat.waitingStalled";
  }

  const toolLabelText =
    showToolLabel && displayToolName
      ? formatToolRouteLabel(displayToolName, t)
      : null;

  return (
    <div
      className={`chat-searching chat-searching--${phase}${hasTool ? " chat-searching--tool" : ""}`}
      role="status"
      aria-live="polite"
      data-needle-phase={phase}
      data-active-tool={activeToolName || undefined}
    >
      <svg
        className="chat-searching__compass"
        width="22"
        height="22"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <circle
          className="chat-searching__ring"
          cx="12"
          cy="12"
          r="9.5"
          stroke="currentColor"
          strokeWidth="1.1"
          strokeOpacity="0.28"
        />
        <line
          className="chat-searching__north"
          x1="12"
          y1="1.6"
          x2="12"
          y2="3.8"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        <line
          x1="12"
          y1="20.2"
          x2="12"
          y2="22.4"
          stroke="currentColor"
          strokeOpacity="0.34"
          strokeWidth="1.1"
          strokeLinecap="round"
        />
        <line
          x1="1.6"
          y1="12"
          x2="3.8"
          y2="12"
          stroke="currentColor"
          strokeOpacity="0.34"
          strokeWidth="1.1"
          strokeLinecap="round"
        />
        <line
          x1="20.2"
          y1="12"
          x2="22.4"
          y2="12"
          stroke="currentColor"
          strokeOpacity="0.34"
          strokeWidth="1.1"
          strokeLinecap="round"
        />

        <g ref={needleRef} className="chat-searching__needle">
          <line
            className="chat-searching__needle-north"
            x1="12"
            y1="12"
            x2="12"
            y2="4.6"
            stroke="var(--accent)"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <line
            className="chat-searching__needle-south"
            x1="12"
            y1="12"
            x2="12"
            y2="16.4"
            stroke="currentColor"
            strokeOpacity="0.36"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="1.45" fill="var(--accent)" />
        </g>
      </svg>

      {toolLabelText ? (
        <span
          className={`chat-searching__label chat-searching__tool${toolExiting ? " chat-searching__tool--exiting" : ""}`}
          aria-hidden={toolExiting || undefined}
        >
          {toolLabelText}
        </span>
      ) : (
        <span className="chat-searching__label">{t(labelKey)}</span>
      )}
    </div>
  );
}

export default memo(ChatSearchingNeedle);
