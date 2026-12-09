import { useEffect, useState } from "react";
import { useT } from "../i18n/index.jsx";
import { fetchJson } from "../lib/api.js";
import RailCard, { useRailCardState } from "./RailCard.jsx";
import Toggle from "./Toggle.jsx";

const BATTERY_POLL_MS = 60_000;

function StatusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.75 8.25H4.4L6.1 4.25L8.4 11.75L10.35 7.25L11.6 8.25H14.25"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function StatusPanel({ isPaused = false, connected = true }) {
  const t = useT();
  const [isOpen, toggleOpen] = useRailCardState("status", true);
  const [battery, setBattery] = useState(null);
  const [away, setAway] = useState(false);
  const [awayKnown, setAwayKnown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (isPaused || !isOpen) return undefined;

    let cancelled = false;

    async function loadBattery() {
      if (cancelled || document.hidden) return;
      try {
        const data = await fetchJson("/api/battery");
        if (!cancelled) {
          setBattery(data.result);
        }
      } catch (err) {
        if (!cancelled) {
          setError(String(err));
        }
      }
    }

    loadBattery();
    const intervalId = window.setInterval(loadBattery, BATTERY_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [isPaused, isOpen]);

  useEffect(() => {
    if (isPaused || !isOpen || awayKnown) return undefined;
    let cancelled = false;
    fetchJson("/api/away/status")
      .then((data) => {
        if (!cancelled && typeof data.on === "boolean") {
          setAway(data.on);
          setAwayKnown(true);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isPaused, isOpen, awayKnown]);

  async function handleAwayChange(next) {
    setAway(next);
    setBusy(true);
    setError(null);
    try {
      await fetchJson("/api/away/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on: next }),
      });
      setAwayKnown(true);
    } catch (err) {
      setAway(!next);
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLock() {
    setBusy(true);
    setError(null);
    try {
      await fetchJson("/api/lock", { method: "POST" });
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  const summaryParts = [];
  if (battery) {
    summaryParts.push(t("status.summaryBattery", { value: battery }));
  } else {
    summaryParts.push(`${t("status.battery")} ...`);
  }
  if (awayKnown) {
    summaryParts.push(away ? t("status.awayOn") : t("status.awayOff"));
  }
  const summary = summaryParts.join(" · ");

  const tone = error || !connected ? "err" : away ? "warn" : "ok";

  return (
    <RailCard
      cardId="status"
      index={0}
      defaultOpen
      open={isOpen}
      onToggle={toggleOpen}
      icon={<StatusIcon />}
      title={t("status.title")}
      summary={summary}
      tone={tone}
      className="status-panel"
    >
      <div className="rail-fields">
        <div className="rail-field rail-field--metric">
          <span className="rail-field__label">{t("status.battery")}</span>
          <span className="status-value tabular-nums">{battery ?? "..."}</span>
        </div>

        <div className="rail-field rail-field--toggle">
          <div className="rail-field__toggle-row">
            <span className="rail-field__label">{t("status.away")}</span>
            <Toggle
              checked={away}
              disabled={busy}
              onChange={handleAwayChange}
              ariaLabel={t("status.away")}
            />
          </div>
          {!awayKnown && (
            <p className="rail-setting-hint">{t("status.unknown")}</p>
          )}
        </div>

        <div className="rail-field">
          <span className="rail-field__label">{t("status.computer")}</span>
          <button
            type="button"
            className="status-action rail-action-full"
            disabled={busy}
            onClick={handleLock}
          >
            {t("status.lock")}
          </button>
        </div>
      </div>

      {error && (
        <div className="status-error" role="alert">
          {error}
        </div>
      )}
    </RailCard>
  );
}
