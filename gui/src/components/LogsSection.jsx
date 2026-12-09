import { Suspense, lazy, useMemo } from "react";
import { useWebSocket } from "../hooks/useWebSocket.js";
import { useT } from "../i18n/index.jsx";
import RailCard, { useRailCardState } from "./RailCard.jsx";

const LogsPanel = lazy(() => import("./lazy/LogsPanel.jsx"));

function LogsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M4.75 6.25L6.75 8L4.75 9.75M8.25 9.75H11.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function LogsSection({ isPaused = false }) {
  const t = useT();
  const [isOpen, toggleOpen] = useRailCardState("logs", false);
  const { connected, messages } = useWebSocket("/ws/logs", {
    batch: true,
    paused: isPaused || !isOpen,
    enabled: isOpen && !isPaused,
  });

  const logCount = useMemo(
    () => messages.reduce((acc, item) => acc + (item.type === "log" ? 1 : 0), 0),
    [messages],
  );

  const summary =
    isOpen && !connected
      ? t("app.connecting")
      : logCount > 0
        ? t("logs.summaryCount", { count: logCount })
        : t("logs.summaryReady");

  const tone = isOpen ? (connected ? "ok" : "warn") : logCount > 0 ? "ok" : "neutral";

  return (
    <RailCard
      cardId="logs"
      index={5}
      open={isOpen}
      onToggle={toggleOpen}
      lazy
      icon={<LogsIcon />}
      title={t("logs.title")}
      summary={summary}
      tone={tone}
      className="log-panel"
    >
      <Suspense fallback={<div className="rail-lazy-fallback">...</div>}>
        <LogsPanel messages={messages} />
      </Suspense>
    </RailCard>
  );
}
