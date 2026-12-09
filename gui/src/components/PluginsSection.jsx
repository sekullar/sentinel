import { Suspense, lazy, useCallback, useState } from "react";
import { useT } from "../i18n/index.jsx";
import RailCard from "./RailCard.jsx";

const PluginsPanel = lazy(() => import("./lazy/PluginsPanel.jsx"));

function PluginsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
      <rect x="9" y="2.25" width="4.75" height="4.75" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
      <rect x="2.25" y="9" width="4.75" height="4.75" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M11.375 9.25V13.5M9.25 11.375H13.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function PluginsSection() {
  const t = useT();
  const [stats, setStats] = useState({
    loaded: false,
    active: 0,
    total: 0,
    dirty: false,
  });

  const handleCountChange = useCallback((total) => {
    setStats((prev) =>
      prev.total === total && prev.loaded
        ? prev
        : { ...prev, loaded: true, total },
    );
  }, []);

  const handleStatsChange = useCallback((next) => {
    setStats((prev) => {
      if (
        prev.loaded === next.loaded &&
        prev.active === next.active &&
        prev.total === next.total &&
        prev.dirty === next.dirty
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const summary = stats.loaded
    ? t("plugins.summaryActive", { count: stats.active })
    : t("plugins.summaryDefault");

  const tone = stats.dirty
    ? "accent"
    : stats.loaded && stats.active > 0
      ? "ok"
      : "neutral";

  return (
    <RailCard
      cardId="plugins"
      index={3}
      lazy
      icon={<PluginsIcon />}
      title={t("plugins.title")}
      summary={summary}
      unsaved={stats.dirty}
      unsavedLabel={t("plugins.unsaved")}
      tone={tone}
      className="plugins-panel"
    >
      <Suspense fallback={<div className="rail-lazy-fallback">...</div>}>
        <PluginsPanel
          onCountChange={handleCountChange}
          onStatsChange={handleStatsChange}
        />
      </Suspense>
    </RailCard>
  );
}
