import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useExitPhase } from "../../hooks/useExitPhase.js";
import { useLocale, useT } from "../../i18n/index.jsx";
import { fetchJsonWithDetail } from "../../lib/api.js";
import {
  buildSaveBody,
  getSavedGroups,
  groupFields,
  summarizePluginKeys,
} from "../../lib/pluginKeys.js";
import GmailAccounts from "./GmailAccounts.jsx";

const UNSAVED_EXIT_MS = 180;

function EyeIcon({ visible }) {
  if (visible) {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M2.25 2.25L13.75 13.75M6.5 6.65C6.18 7 6 7.48 6 8C6 9.1 6.9 10 8 10C8.52 10 9 9.82 9.35 9.5M4.3 4.55C2.95 5.45 2 6.8 1.65 8C2.45 10.6 4.95 12.25 8 12.25C9.22 12.25 10.35 11.95 11.35 11.42M13.2 10.1C13.75 9.48 14.15 8.78 14.35 8C13.55 5.4 11.05 3.75 8 3.75C7.42 3.75 6.86 3.82 6.32 3.94"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.65 8C2.45 5.4 4.95 3.75 8 3.75C11.05 3.75 13.55 5.4 14.35 8C13.55 10.6 11.05 12.25 8 12.25C4.95 12.25 2.45 10.6 1.65 8Z"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.75 4.25H13.25M6 4.25V3C6 2.45 6.45 2 7 2H9C9.55 2 10 2.45 10 3V4.25M4.25 4.25L4.85 12.6C4.9 13.38 5.55 14 6.33 14H9.67C10.45 14 11.1 13.38 11.15 12.6L11.75 4.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GroupUnsavedTag({ dirty, label }) {
  const exit = useExitPhase(dirty, UNSAVED_EXIT_MS);
  if (!dirty && !exit.mounted) return null;
  const exiting = !dirty && exit.mounted;
  return (
    <span
      className={`pkeys-group-header__unsaved${exiting ? " pkeys-group-header__unsaved--exiting" : ""}`}
      aria-hidden={exiting || undefined}
    >
      {label}
    </span>
  );
}

// Gizli değerler yalnız bu bileşenin bellekteki taslağında yaşar; depoya/log'a yazılmaz.
export default function PluginKeys({ onStatusChange }) {
  const t = useT();
  const locale = useLocale();
  const [fields, setFields] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState({});
  const [clearSet, setClearSet] = useState(() => new Set());
  const [shown, setShown] = useState({});
  const [openGroups, setOpenGroups] = useState({});
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState(null);
  const [warn, setWarn] = useState(null);
  // Tracks the latest save seal per affected group: { nonce: number, groups: Set<string> }
  const [sealState, setSealState] = useState({ nonce: 0, groups: new Set() });
  const mounted = useRef(true);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const load = useCallback(async () => {
    try {
      const data = await fetchJsonWithDetail("/api/plugin-settings");
      if (!mounted.current) return;
      const list = Array.isArray(data?.fields) ? data.fields : [];
      setFields(list);
      setLoaded(true);
      setDraft({});
      setClearSet(new Set());
    } catch (err) {
      if (mounted.current) {
        setMsg({ kind: "err", text: String(err?.message || err) });
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const groups = useMemo(() => groupFields(fields), [fields]);
  const summaryMeta = useMemo(
    () => summarizePluginKeys(fields, draft, clearSet),
    [fields, draft, clearSet],
  );
  const dirtyGroupSet = useMemo(
    () => new Set(summaryMeta.dirtyGroups),
    [summaryMeta.dirtyGroups],
  );
  const dirty = summaryMeta.dirty;

  useEffect(() => {
    if (!loaded) return;
    onStatusChangeRef.current?.({
      loaded: true,
      set: summaryMeta.set,
      total: summaryMeta.total,
      dirty: summaryMeta.dirty,
      hasError: msg?.kind === "err",
    });
  }, [loaded, summaryMeta, msg]);

  function toggleGroup(groupId) {
    setOpenGroups((prev) => ({
      ...prev,
      [groupId]: !isGroupOpen(groupId, prev),
    }));
  }

  function isGroupOpen(groupId, stateMap = openGroups) {
    if (groupId in stateMap) return Boolean(stateMap[groupId]);
    return groups.length === 1;
  }

  function setValue(key, value) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (value) {
      setClearSet((s) => {
        if (!s.has(key)) return s;
        const n = new Set(s);
        n.delete(key);
        return n;
      });
    }
  }

  function markClear(key) {
    setDraft((d) => {
      const n = { ...d };
      delete n[key];
      return n;
    });
    setClearSet((s) => new Set(s).add(key));
  }

  async function save() {
    setSaving(true);
    setMsg(null);
    setWarn(null);
    const body = buildSaveBody(draft, clearSet);
    const affectedGroups = getSavedGroups(fields, body);
    try {
      const result = await fetchJsonWithDetail("/api/plugin-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!mounted.current) return;
      const restart = result?.restart_required || [];
      setMsg({
        kind: "ok",
        text: restart.length
          ? t("pluginKeys.savedRestart", { keys: restart.join(", ") })
          : t("pluginKeys.saved"),
      });
      const w = Object.entries(result?.warnings || {});
      if (w.length) {
        setWarn(
          w.map(
            ([k, paths]) =>
              `${k}: ${t("pluginKeys.notFound")} ${paths.join(", ")}`,
          ),
        );
      }
      await load();
      if (mounted.current && affectedGroups.length > 0) {
        setSealState((prev) => ({
          nonce: prev.nonce + 1,
          groups: new Set(affectedGroups),
        }));
      }
    } catch (err) {
      if (mounted.current) {
        setMsg({ kind: "err", text: String(err?.message || err) });
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <div className="pkeys" aria-label={t("pluginKeys.title")}>
      <p className="rail-setting-hint pkeys-intro">{t("pluginKeys.intro")}</p>

      <div className="pkeys-groups">
        {loaded && groups.length === 0 ? (
          <p className="rail-setting-hint">{t("pluginKeys.empty")}</p>
        ) : (
          groups.map((g) => {
            const expanded = isGroupOpen(g.group);
            const setInGroup = g.fields.reduce(
              (acc, f) => acc + (f.set ? 1 : 0),
              0,
            );
            const groupTitle = locale === "tr" ? g.tr : g.en;
            const groupDirty = dirtyGroupSet.has(g.group);
            const isSealed = sealState.nonce > 0 && sealState.groups.has(g.group);
            const metaKey = isSealed ? `${g.group}-seal-${sealState.nonce}` : g.group;

            return (
              <section
                className={`pkeys-group-card${expanded ? " pkeys-group-card--open" : ""}`}
                key={g.group}
                data-group={g.group}
              >
                <button
                  type="button"
                  className="pkeys-group-header"
                  aria-expanded={expanded}
                  onClick={() => toggleGroup(g.group)}
                >
                  <span className="pkeys-group-header__title">{groupTitle}</span>
                  <GroupUnsavedTag
                    dirty={groupDirty}
                    label={t("pluginKeys.unsaved")}
                  />
                  <span
                    key={metaKey}
                    className={`pkeys-group-header__meta tabular-nums${isSealed ? " pkeys-group-header__meta--locked" : ""}`}
                  >
                    {setInGroup > 0 && (
                      <span
                        className={`pkeys-group-header__seal${isSealed ? " pkeys-group-header__seal--stamped" : ""}`}
                        aria-hidden="true"
                      />
                    )}
                    <span>
                      {setInGroup}/{g.fields.length}
                    </span>
                  </span>
                  <svg
                    className="pkeys-group-header__chevron"
                    width="11"
                    height="11"
                    viewBox="0 0 12 12"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M4 2.25L8 6L4 9.75"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>

                {expanded && (
                  <div className="pkeys-group-body">
                    {g.fields.map((f) => {
                      const label = locale === "tr" ? f.label_tr : f.label_en;
                      const cleared = clearSet.has(f.key);
                      const id = `pk-${f.key}`;
                      const val = draft[f.key] ?? (cleared ? "" : f.value || "");
                      const placeholder = f.hint || "";
                      const isShown = Boolean(shown[f.key]);
                      const hasShowBtn = Boolean(f.secret);
                      const hasClearBtn = Boolean(f.set && !cleared);

                      return (
                        <div className="pkeys-row" key={f.key}>
                          <label className="pkeys-row__label" htmlFor={id}>
                            {label}
                          </label>
                          <div className="pkeys-input">
                            <input
                              id={id}
                              name={id}
                              type={f.secret && !isShown ? "password" : "text"}
                              autoComplete={f.secret ? "new-password" : "off"}
                              spellCheck={false}
                              value={val}
                              placeholder={placeholder}
                              onChange={(e) => setValue(f.key, e.target.value)}
                            />
                            {(hasShowBtn || hasClearBtn) && (
                              <div className="pkeys-input__actions">
                                {hasShowBtn && (
                                  <button
                                    type="button"
                                    className="pkeys-icon-btn"
                                    onClick={() =>
                                      setShown((s) => ({
                                        ...s,
                                        [f.key]: !s[f.key],
                                      }))
                                    }
                                    aria-label={t(
                                      isShown
                                        ? "pluginKeys.hide"
                                        : "pluginKeys.show",
                                    )}
                                    aria-pressed={isShown}
                                    title={t(
                                      isShown
                                        ? "pluginKeys.hide"
                                        : "pluginKeys.show",
                                    )}
                                  >
                                    <EyeIcon visible={isShown} />
                                  </button>
                                )}
                                {hasClearBtn && (
                                  <button
                                    type="button"
                                    className="pkeys-icon-btn pkeys-icon-btn--danger"
                                    onClick={() => markClear(f.key)}
                                    aria-label={t("pluginKeys.clear")}
                                    title={t("pluginKeys.clear")}
                                  >
                                    <TrashIcon />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                          {cleared && (
                            <small className="rail-setting-hint pkeys-cleared">
                              {t("pluginKeys.willClear")}
                            </small>
                          )}
                        </div>
                      );
                    })}
                    {g.group === "gmail" && (
                      <GmailAccounts
                        credsReady={
                          fields.filter((f) => f.group === "gmail" && f.set)
                            .length
                        }
                      />
                    )}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>

      {msg && (
        <div
          className={
            msg.kind === "err"
              ? "status-error pkeys-feedback"
              : "rail-setting-hint plugin-message pkeys-feedback"
          }
          role="status"
        >
          {msg.text}
        </div>
      )}

      {warn && (
        <div className="rail-setting-hint pkeys-warn" role="status">
          {warn.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      )}

      <div className="pkeys-footer">
        <button
          type="button"
          className="plugins-save pkeys-save-btn"
          disabled={!dirty || saving}
          onClick={save}
        >
          {t(saving ? "plugins.saving" : "plugins.save")}
        </button>
      </div>
    </div>
  );
}
