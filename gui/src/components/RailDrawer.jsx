import AppIcon from "./AppIcon.jsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocale, useSetLocale, useT } from "../i18n/index.jsx";
import { THEME_MODES } from "../lib/headerHelpers.js";
import {
  readRailCardState,
  toggleRailCard,
  writeRailCardState,
} from "../lib/railHelpers.js";
import {
  DEFAULT_WAKE_SHORTCUT,
  eventToAccelerator,
  formatAcceleratorForDisplay,
} from "../lib/shortcut.js";
import { VOICE_LANGUAGES } from "../lib/voiceProtocol.js";
import RailCard, { RailAccordionContext } from "./RailCard.jsx";
import Toggle from "./Toggle.jsx";

const PERF_OPTIONS = ["auto", "full", "lite"];
const LANGUAGE_OPTIONS = [
  { code: "tr", label: "Türkçe" },
  { code: "en", label: "English" },
];

function resolveWakeErrorText(code, t) {
  switch (code) {
    case "modelMissing":
      return t("wake.errorModelMissing");
    case "micDenied":
      return t("wake.errorMicDenied");
    case "micNotFound":
      return t("wake.errorMicNotFound");
    case "micBusy":
      return t("wake.errorMicBusy");
    default:
      return t("wake.errorGeneric");
  }
}

function SelectChevron() {
  return (
    <svg
      className="select-wrap__chevron"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3 4.5L6 7.5L9 4.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ModelIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="4" y="4" width="8" height="8" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
      <path
        d="M6.25 1.75V3.5M9.75 1.75V3.5M6.25 12.5V14.25M9.75 12.5V14.25M1.75 6.25H3.5M1.75 9.75H3.5M12.5 6.25H14.25M12.5 9.75H14.25"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  );
}

function AppearanceIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M8 2.5A5.5 5.5 0 0 1 8 13.5V2.5Z"
        fill="currentColor"
        fillOpacity="0.28"
      />
      <line
        x1="8"
        y1="2.5"
        x2="8"
        y2="13.5"
        stroke="currentColor"
        strokeWidth="1.25"
      />
    </svg>
  );
}

function VoiceIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.75" y="2" width="4.5" height="7.5" rx="2.25" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M3.25 7.5C3.25 10.12 5.38 12.25 8 12.25C10.62 12.25 12.75 10.12 12.75 7.5M8 12.25V14.25M5.75 14.25H10.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

function getSafeStorage() {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export default function RailDrawer({
  open = false,
  onClose,
  connected = false,
  theme = "system",
  effectiveTheme = "dark",
  onThemeChange,
  perfMode = "auto",
  onPerfModeChange,
  llm = null,
  voiceLanguage = "auto",
  onVoiceLanguageChange,
  wake = null,
  statusSlot = null,
  pluginsSlot = null,
  pluginKeysSlot = null,
  logsSlot = null,
  children,
}) {
  const t = useT();
  const activeLocale = useLocale();
  const setLocale = useSetLocale();
  const [cards, setCards] = useState(() => readRailCardState(getSafeStorage()));
  const [phraseDraft, setPhraseDraft] = useState(wake?.phrase || "hey sentinel");
  const hasWakeShortcut =
    typeof window !== "undefined" &&
    typeof window.sentinelDesktop?.setWakeShortcut === "function";
  const desktopPlatform =
    (typeof window !== "undefined" && window.sentinelDesktop?.platform) ||
    "win32";
  const [wakeShortcut, setWakeShortcut] = useState(DEFAULT_WAKE_SHORTCUT);
  const [capturingShortcut, setCapturingShortcut] = useState(false);
  const [savingShortcut, setSavingShortcut] = useState(false);
  const [shortcutErrorCode, setShortcutErrorCode] = useState(null); // null | "in_use" | "invalid" | "generic"

  const toggleCard = useCallback((cardId) => {
    setCards((prev) => {
      const next = toggleRailCard(prev, cardId);
      writeRailCardState(getSafeStorage(), next);
      return next;
    });
  }, []);

  const accordionCtx = useMemo(
    () => ({ cards, toggleCard }),
    [cards, toggleCard],
  );

  useEffect(() => {
    if (wake?.phrase !== undefined) {
      setPhraseDraft(wake.phrase);
    }
  }, [wake?.phrase]);

  useEffect(() => {
    if (!hasWakeShortcut) return undefined;
    let active = true;
    if (typeof window.sentinelDesktop?.getWakeShortcut === "function") {
      Promise.resolve(window.sentinelDesktop.getWakeShortcut())
        .then((acc) => {
          if (active && typeof acc === "string") {
            setWakeShortcut(acc);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [hasWakeShortcut]);

  // Not: geniş pencerede yan panel kalıcıdır ve `open` false kalır; bu yüzden yakalamayı
  // `open`'a bağlayıp kapatmıyoruz. Yakalama Esc, düğmeden çıkış (blur) veya seçimle biter.

  const applyWakeShortcut = useCallback(async (accelerator) => {
    if (
      typeof window === "undefined" ||
      typeof window.sentinelDesktop?.setWakeShortcut !== "function"
    ) {
      return;
    }
    setSavingShortcut(true);
    setShortcutErrorCode(null);
    try {
      const res = await window.sentinelDesktop.setWakeShortcut(accelerator);
      if (res && res.ok) {
        setWakeShortcut(
          typeof res.accelerator === "string" ? res.accelerator : accelerator,
        );
        setShortcutErrorCode(null);
      } else if (res?.code === "invalid") {
        setShortcutErrorCode("invalid");
      } else {
        setShortcutErrorCode("in_use");
      }
    } catch {
      setShortcutErrorCode("generic");
    } finally {
      setSavingShortcut(false);
    }
  }, []);

  useEffect(() => {
    if (!capturingShortcut) return undefined;

    function handleCaptureKeyDown(event) {
      event.preventDefault();
      event.stopPropagation();

      const parsed = eventToAccelerator(event, desktopPlatform);
      if (parsed.action === "ignore") return;

      if (parsed.action === "cancel") {
        setCapturingShortcut(false);
        setShortcutErrorCode(null);
        return;
      }

      if (parsed.action === "invalid") {
        setShortcutErrorCode("invalid");
        return;
      }

      setCapturingShortcut(false);
      if (parsed.action === "clear") {
        applyWakeShortcut("");
      } else if (parsed.action === "set") {
        applyWakeShortcut(parsed.accelerator);
      }
    }

    window.addEventListener("keydown", handleCaptureKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", handleCaptureKeyDown, {
        capture: true,
      });
  }, [capturingShortcut, desktopPlatform, applyWakeShortcut]);

  useEffect(() => {
    if (!open) return undefined;

    function handleKeyDown(event) {
      if (event.key === "Escape" && !capturingShortcut) {
        onClose?.();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose, capturingShortcut]);

  const llmProviderValue = llm?.provider || "ollama";
  const llmDisabled = !llm || !llm.loaded || llm.saving;
  const geminiDisabled = !llm?.geminiKeyPresent;

  function commitPhraseDraft() {
    if (!wake?.setPhrase) return;
    const normalized = wake.setPhrase(phraseDraft);
    setPhraseDraft(normalized);
  }

  function handlePhraseKeyDown(event) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitPhraseDraft();
      event.currentTarget.blur();
    }
  }

  const wakeErrorText = wake?.errorCode
    ? resolveWakeErrorText(wake.errorCode, t)
    : null;
  const testErrorText = wake?.testState?.errorCode
    ? resolveWakeErrorText(wake.testState.errorCode, t)
    : null;
  const shortcutErrorText =
    shortcutErrorCode === "in_use"
      ? t("wake.shortcutErrorInUse")
      : shortcutErrorCode === "invalid"
        ? t("wake.shortcutErrorInvalid")
        : shortcutErrorCode === "generic"
          ? t("wake.shortcutErrorGeneric")
          : null;
  const formattedWakeShortcut = formatAcceleratorForDisplay(
    wakeShortcut,
    desktopPlatform,
  );

  // Summaries & tones
  const llmSummary = !llm?.loaded
    ? t("app.connecting")
    : llm.provider === "gemini"
      ? llm.geminiModel
        ? `${t("llm.badgeGemini")} · ${llm.geminiModel}`
        : t("llm.gemini")
      : t("llm.ollama");

  const llmTone = llm?.error
    ? "err"
    : llm?.saving || (llm?.loaded && !llm.geminiKeyPresent)
      ? "warn"
      : llm?.loaded
        ? "ok"
        : "neutral";

  const wakeSummary = wakeErrorText
    ? wakeErrorText
    : wake?.enabled
      ? wake.status === "loading"
        ? t("wake.statusLoading")
        : wake.status === "paused"
          ? t("wake.statusPaused")
          : t("wake.statusListening", { phrase: wake.phrase })
      : t("wake.summaryOff");

  const wakeTone =
    wakeErrorText || shortcutErrorText || testErrorText
      ? "err"
      : wake?.testState?.running ||
          wake?.status === "loading" ||
          wake?.status === "paused"
        ? "warn"
        : wake?.enabled
          ? "ok"
          : "neutral";

  const appearanceSummary = `${t(`themeOptions.${theme}`)} · ${
    activeLocale === "tr" ? "Türkçe" : "English"
  }`;

  const connectionLabel = connected
    ? t("app.connected")
    : t("app.disconnected");
  const modelShort = llm?.provider
    ? llm.provider === "gemini"
      ? llm.geminiModel || t("llm.badgeGemini")
      : t("llm.badgeOllama")
    : null;
  const identityBadgeText = modelShort
    ? `${connectionLabel} · ${modelShort}`
    : connectionLabel;

  return (
    <>
      <div
        className={`rail-backdrop ${open ? "rail-backdrop--open" : ""}`}
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        id="sentinel-rail"
        className={`rail ${open ? "rail--open" : ""}`}
        aria-label={t("rail.open")}
      >
        <div className="rail-header" data-intro-stagger="" style={{ "--si": 3 }}>
          <div className="rail-identity">
            <AppIcon size={30} className="rail-header__emblem" />
            <div className="rail-identity__text">
              <h2 className="rail-header__title">{t("app.title")}</h2>
              <span
                className={`rail-identity-badge ${connected ? "rail-identity-badge--ok" : "rail-identity-badge--err"}`}
                title={identityBadgeText}
              >
                <span
                  className={`rail-identity-badge__dot ${connected ? "rail-identity-badge__dot--ok" : "rail-identity-badge__dot--err"}`}
                  aria-hidden="true"
                />
                <span className="rail-identity-badge__label">
                  {identityBadgeText}
                </span>
              </span>
            </div>
          </div>

          <button
            type="button"
            className="rail-close"
            onClick={onClose}
            aria-label={t("rail.close")}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <RailAccordionContext.Provider value={accordionCtx}>
          <div className="rail-sections" data-intro-stagger="" style={{ "--si": 4 }}>
            {statusSlot}

            <RailCard
              cardId="llm"
              index={1}
              defaultOpen
              icon={<ModelIcon />}
              title={t("llm.cardTitle")}
              summary={llmSummary}
              tone={llmTone}
              className="rail-llm-card"
            >
              <div className="rail-fields">
                <label className="rail-field">
                  <span className="rail-field__label">{t("llm.provider")}</span>
                  <span className="select-wrap select-wrap--full">
                    <select
                      aria-label={t("llm.provider")}
                      value={llmProviderValue}
                      disabled={llmDisabled}
                      onChange={(event) =>
                        llm?.setProviderChoice?.(event.target.value)
                      }
                    >
                      <option value="ollama">{t("llm.ollama")}</option>
                      <option value="gemini" disabled={geminiDisabled}>
                        {t("llm.gemini")}
                      </option>
                    </select>
                    <SelectChevron />
                  </span>
                </label>

                {llm?.loaded && !llm.geminiKeyPresent && (
                  <p className="rail-setting-hint">{t("llm.noKeyHint")}</p>
                )}

                {llm?.provider === "gemini" && llm.models.length > 0 && (
                  <label className="rail-field">
                    <span className="rail-field__label">{t("llm.model")}</span>
                    <span className="select-wrap select-wrap--full">
                      <select
                        aria-label={t("llm.model")}
                        value={llm.geminiModel}
                        disabled={llmDisabled}
                        onChange={(event) =>
                          llm?.setModelChoice?.(event.target.value)
                        }
                      >
                        {llm.models.map((modelName) => (
                          <option key={modelName} value={modelName}>
                            {modelName}
                          </option>
                        ))}
                      </select>
                      <SelectChevron />
                    </span>
                  </label>
                )}

                {llm?.error && (
                  <div className="status-error rail-llm__error" role="alert">
                    {llm.error}
                  </div>
                )}
              </div>
            </RailCard>

            <RailCard
              cardId="appearance"
              index={2}
              icon={<AppearanceIcon />}
              title={t("appearance.cardTitle")}
              summary={appearanceSummary}
              tone="accent"
              className="rail-appearance-card"
            >
              <div className="rail-fields">
                <div className="rail-field">
                  <span className="rail-field__label">{t("app.theme")}</span>
                  <div
                    className="rail-segmented rail-segmented--3"
                    role="group"
                    aria-label={t("app.theme")}
                    style={{
                      "--seg-count": THEME_MODES.length,
                      "--seg-index": Math.max(0, THEME_MODES.indexOf(theme)),
                    }}
                  >
                    <span className="rail-segmented__thumb" aria-hidden="true" />
                    {THEME_MODES.map((option) => {
                      const active = theme === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          className={`rail-segmented__btn${active ? " rail-segmented__btn--active" : ""}`}
                          aria-pressed={active}
                          onClick={(event) =>
                            onThemeChange?.(option, event.currentTarget)
                          }
                        >
                          {t(`themeOptions.${option}`)}
                        </button>
                      );
                    })}
                  </div>
                  {theme === "system" && (
                    <p className="rail-setting-hint">
                      {t("appearance.systemHint", {
                        mode: t(`themeOptions.${effectiveTheme}`),
                      })}
                    </p>
                  )}
                </div>

                <div className="rail-field">
                  <span className="rail-field__label">{t("app.language")}</span>
                  <div
                    className="rail-segmented rail-segmented--2"
                    role="group"
                    aria-label={t("app.language")}
                    style={{
                      "--seg-count": LANGUAGE_OPTIONS.length,
                      "--seg-index": Math.max(
                        0,
                        LANGUAGE_OPTIONS.findIndex(
                          (item) => item.code === activeLocale,
                        ),
                      ),
                    }}
                  >
                    <span className="rail-segmented__thumb" aria-hidden="true" />
                    {LANGUAGE_OPTIONS.map((option) => {
                      const active = activeLocale === option.code;
                      return (
                        <button
                          key={option.code}
                          type="button"
                          className={`rail-segmented__btn${active ? " rail-segmented__btn--active" : ""}`}
                          aria-pressed={active}
                          onClick={() => setLocale(option.code)}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </RailCard>

            <RailCard
              cardId="voice"
              index={3}
              icon={<VoiceIcon />}
              title={t("wake.sectionTitle")}
              summary={wakeSummary}
              tone={wakeTone}
              className="rail-voice-card"
            >
              <div className="rail-subgroups">
                {wake && (
                  <div className="rail-subgroup">
                    <h4 className="rail-subgroup__title">
                      {t("wake.groupToggle")}
                    </h4>

                    <div className="rail-field__toggle-row">
                      <span
                        className="rail-field__label"
                        title={wake.phrase}
                      >
                        {t("wake.toggleLabel")}
                      </span>
                      <Toggle
                        checked={wake.enabled}
                        onChange={(next) => wake.setEnabled(next)}
                        ariaLabel={t("wake.toggleLabel")}
                      />
                    </div>

                    {wake.enabled && !wakeErrorText && (
                      <p className="rail-setting-hint rail-wake-status">
                        {wake.status === "loading"
                          ? t("wake.statusLoading")
                          : wake.status === "paused"
                            ? t("wake.statusPaused")
                            : t("wake.statusListening", {
                                phrase: wake.phrase,
                              })}
                      </p>
                    )}

                    <p className="rail-setting-hint">{t("wake.privacyNote")}</p>

                    {wakeErrorText && (
                      <div className="status-error rail-llm__error" role="alert">
                        {wakeErrorText}
                      </div>
                    )}
                  </div>
                )}

                {wake && (
                  <div className="rail-subgroup">
                    <h4 className="rail-subgroup__title">
                      {t("wake.groupPhraseLang")}
                    </h4>

                    <label className="rail-field">
                      <span className="rail-field__label">
                        {t("wake.phraseLabel")}
                      </span>
                      <input
                        type="text"
                        className="rail-text-input rail-text-input--full"
                        aria-label={t("wake.phraseLabel")}
                        value={phraseDraft}
                        placeholder={t("wake.phrasePlaceholder")}
                        maxLength={160}
                        onChange={(event) => setPhraseDraft(event.target.value)}
                        onBlur={commitPhraseDraft}
                        onKeyDown={handlePhraseKeyDown}
                      />
                      <span className="rail-setting-hint">
                        {t("wake.phraseHint")}
                      </span>
                    </label>

                    <label className="rail-field">
                      <span className="rail-field__label">
                        {t("wake.langLabel")}
                      </span>
                      <span className="select-wrap select-wrap--full">
                        <select
                          aria-label={t("wake.langLabel")}
                          value={wake.lang}
                          onChange={(event) => wake.setLang(event.target.value)}
                        >
                          <option value="tr">{t("wake.langTr")}</option>
                          <option value="en">{t("wake.langEn")}</option>
                        </select>
                        <SelectChevron />
                      </span>
                    </label>
                  </div>
                )}

                {wake && hasWakeShortcut && (
                  <div className="rail-subgroup">
                    <h4 className="rail-subgroup__title">
                      {t("wake.groupShortcut")}
                    </h4>

                    <div className="rail-field">
                      <span className="rail-field__label">
                        {t("wake.shortcutLabel")}
                      </span>
                      <button
                        type="button"
                        className={`status-action rail-shortcut-btn rail-action-full${capturingShortcut ? " rail-shortcut-btn--capturing" : ""}`}
                        disabled={savingShortcut}
                        aria-pressed={capturingShortcut}
                        onClick={() => {
                          setShortcutErrorCode(null);
                          setCapturingShortcut((prev) => !prev);
                        }}
                        onBlur={() => {
                          if (capturingShortcut) {
                            setCapturingShortcut(false);
                          }
                        }}
                      >
                        {capturingShortcut
                          ? t("wake.shortcutCapture")
                          : formattedWakeShortcut || t("wake.shortcutOff")}
                      </button>
                      <span className="rail-setting-hint">
                        {t("wake.shortcutHint")}
                      </span>
                    </div>

                    {shortcutErrorText && (
                      <div className="status-error rail-llm__error" role="alert">
                        {shortcutErrorText}
                      </div>
                    )}
                  </div>
                )}

                <div className="rail-subgroup">
                  <h4 className="rail-subgroup__title">
                    {t("wake.groupLiveLang")}
                  </h4>

                  <label className="rail-field">
                    <span className="rail-field__label">
                      {t("voice.languageLabel")}
                    </span>
                    <span className="select-wrap select-wrap--full">
                      <select
                        aria-label={t("voice.languageLabel")}
                        value={voiceLanguage}
                        onChange={(event) =>
                          onVoiceLanguageChange?.(event.target.value)
                        }
                      >
                        {VOICE_LANGUAGES.map((entry) => (
                          <option key={entry.code} value={entry.code}>
                            {entry.nativeLabel || t("voice.languageAuto")}
                          </option>
                        ))}
                      </select>
                      <SelectChevron />
                    </span>
                  </label>
                </div>

                {wake && (
                  <div className="rail-subgroup">
                    <h4 className="rail-subgroup__title">
                      {t("wake.groupTest")}
                    </h4>

                    <div className="rail-field">
                      <button
                        type="button"
                        className={`status-action rail-wake-test-btn rail-action-full${wake.testState.running ? " rail-wake-test-btn--active" : ""}`}
                        onClick={() => {
                          if (wake.testState.running) {
                            wake.stopTest();
                          } else {
                            wake.startTest(phraseDraft);
                          }
                        }}
                      >
                        {wake.testState.running
                          ? t("wake.testStop")
                          : t("wake.testBtn")}
                      </button>
                      <span className="rail-setting-hint">
                        {t("wake.testHint")}
                      </span>
                    </div>

                    {(wake.testState.running ||
                      wake.testState.matched ||
                      wake.testState.finishedNoMatch ||
                      testErrorText) && (
                      <div
                        className="rail-wake-test-box"
                        role="status"
                        aria-live="polite"
                      >
                        {wake.testState.running && (
                          <p className="rail-wake-test-box__line">
                            {t("wake.testListening")}
                          </p>
                        )}
                        {(wake.testState.heard ||
                          wake.testState.finishedNoMatch) && (
                          <p className="rail-wake-test-box__heard">
                            {t("wake.testHeard", {
                              text:
                                wake.testState.heard ||
                                t("wake.testHeardNone"),
                            })}
                          </p>
                        )}
                        {wake.testState.matched && (
                          <span className="rail-wake-match-badge">
                            {t("wake.testMatched", {
                              phrase:
                                wake.testState.matchedPhrase ||
                                wake.testState.heard ||
                                wake.phrase,
                            })}
                          </span>
                        )}
                        {wake.testState.finishedNoMatch && (
                          <p className="rail-setting-hint">
                            {t("wake.testNoMatchHint")}
                          </p>
                        )}
                        {testErrorText && (
                          <div
                            className="status-error rail-llm__error"
                            role="alert"
                          >
                            {testErrorText}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </RailCard>

            {pluginsSlot}
            {pluginKeysSlot}
            {logsSlot}
            {children}
          </div>
        </RailAccordionContext.Provider>

        <div className="rail-footer" data-intro-stagger="" style={{ "--si": 5 }}>
          <label className="rail-footer__perf">
            <span className="rail-footer__label">{t("perf.label")}</span>
            <span className="select-wrap">
              <select
                aria-label={t("perf.label")}
                value={perfMode}
                onChange={(event) => onPerfModeChange?.(event.target.value)}
              >
                {PERF_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {t(`perf.${option}`)}
                  </option>
                ))}
              </select>
              <SelectChevron />
            </span>
          </label>
        </div>
      </aside>
    </>
  );
}
