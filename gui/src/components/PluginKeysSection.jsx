import { Suspense, lazy, useCallback, useState } from "react";
import { useT } from "../i18n/index.jsx";
import RailCard from "./RailCard.jsx";

const PluginKeys = lazy(() => import("./lazy/PluginKeys.jsx"));

function KeysIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="5.5" cy="8" r="2.75" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8.25 8H14M11.75 8V10.25M13.75 8V9.75"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function PluginKeysSection() {
  const t = useT();
  const [meta, setMeta] = useState({
    loaded: false,
    set: 0,
    total: 0,
    dirty: false,
    hasError: false,
  });

  const handleStatusChange = useCallback((next) => {
    setMeta((prev) => {
      if (
        prev.loaded === next.loaded &&
        prev.set === next.set &&
        prev.total === next.total &&
        prev.dirty === next.dirty &&
        prev.hasError === next.hasError
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const summary = meta.loaded
    ? t("pluginKeys.summaryCount", { set: meta.set, total: meta.total })
    : t("pluginKeys.summaryDefault");

  const tone = meta.hasError
    ? "err"
    : meta.dirty
      ? "accent"
      : meta.loaded && meta.set > 0
        ? "ok"
        : "neutral";

  return (
    <RailCard
      cardId="pluginKeys"
      index={4}
      lazy
      icon={<KeysIcon />}
      title={t("pluginKeys.title")}
      summary={summary}
      unsaved={meta.dirty}
      unsavedLabel={t("pluginKeys.unsaved")}
      tone={tone}
      className="plugin-keys-card"
    >
      <Suspense fallback={<div className="rail-lazy-fallback">...</div>}>
        <PluginKeys onStatusChange={handleStatusChange} />
      </Suspense>
    </RailCard>
  );
}
