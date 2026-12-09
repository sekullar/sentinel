import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Fragment,
} from "react";
import { getPluginMeta, useLocale, useT } from "../../i18n/index.jsx";
import { fetchJson } from "../../lib/api.js";
import ApprovalSettings from "./ApprovalSettings.jsx";
import {
  DUR,
  EASE,
  flip,
  isLiteMode,
  prefersReducedMotion,
} from "../../lib/motion.js";
import { groupPlugins } from "../../lib/pluginGroups.js";
import {
  diffKeyedList,
  filterPlugins,
  shouldFlipRows,
} from "../../lib/railHelpers.js";
import Toggle from "../Toggle.jsx";

const FILTER_ROW_EXIT_MS = 180;

export default function PluginsPanel({ onCountChange, onStatsChange }) {
  const t = useT();
  const locale = useLocale();
  const [plugins, setPlugins] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState({});
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const [pyramidCheck, setPyramidCheck] = useState(null); // derin denetim sonucu
  const [exitingPlugins, setExitingPlugins] = useState([]); // departing rows during filter exit phase
  const [enteringNames, setEnteringNames] = useState(() => new Set());
  const mountedRef = useRef(true);
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const rowNodesRef = useRef(new Map());
  const prevRowRectsRef = useRef(new Map());
  const prevFilteredRef = useRef(null);
  const exitTimerRef = useRef(null);
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const onStatsChangeRef = useRef(onStatsChange);
  onStatsChangeRef.current = onStatsChange;

  const loadPlugins = useCallback(async () => {
    try {
      const data = await fetchJson("/api/plugins");
      const list = Array.isArray(data.plugins) ? data.plugins : [];
      const deduped = Array.from(
        new Map(list.map((item) => [item.name, item])).values(),
      );
      if (!mountedRef.current) return;
      setPlugins(deduped);
      setLoaded(true);
      setDraft({});
      onCountChangeRef.current?.(deduped.length);
    } catch (err) {
      if (mountedRef.current) {
        setMessage(String(err));
      }
    }
  }, []);

  // Pyramid hazır görünüyorsa sunucuyu gerçekten dene (yavaş olabilir; arayüzü bekletmez).
  useEffect(() => {
    const py = plugins.find((x) => x.name === "pyramid");
    if (!py || py.status?.state !== "ready") return undefined;
    let cancelled = false;
    fetchJson("/api/pyramid/status?check=1")
      .then((st) => {
        if (!cancelled && mountedRef.current) setPyramidCheck(st);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [plugins]);

  useEffect(() => {
    mountedRef.current = true;
    loadPlugins();
    return () => {
      mountedRef.current = false;
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [loadPlugins]);

  const isEnabled = useCallback(
    (plugin) =>
      plugin.name in draft ? draft[plugin.name] : Boolean(plugin.enabled),
    [draft],
  );

  const dirty = Object.keys(draft).length > 0;

  useEffect(() => {
    if (!loaded) return;
    const active = plugins.reduce(
      (acc, item) => acc + (isEnabled(item) ? 1 : 0),
      0,
    );
    onStatsChangeRef.current?.({
      loaded: true,
      active,
      total: plugins.length,
      dirty,
    });
  }, [loaded, plugins, isEnabled, dirty]);

  function handleToggle(plugin, nextValue) {
    setDraft((prev) => {
      const next = { ...prev };
      if (nextValue === Boolean(plugin.enabled)) {
        delete next[plugin.name];
      } else {
        next[plugin.name] = nextValue;
      }
      return next;
    });
  }

  function handleSelectPlugin(pluginName) {
    if (selected === pluginName) {
      setSelected(null);
      setPromptOpen(false);
    } else {
      setSelected(pluginName);
      setPromptOpen(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setMessage(null);
    try {
      const enabledNames = [
        ...new Set(plugins.filter(isEnabled).map((item) => item.name)),
      ];
      const result = await fetchJson("/api/plugins/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: enabledNames }),
      });
      if (!mountedRef.current) return;
      const activeList = Array.isArray(result.active) ? result.active : [];
      const names =
        activeList.map((item) => item.name).join(", ") || t("plugins.none");
      setMessage(t("plugins.saved", { names }));
      await loadPlugins();
    } catch (err) {
      if (mountedRef.current) {
        setMessage(String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  const groupLabelByName = useMemo(() => {
    const map = new Map();
    const allGrouped = groupPlugins(plugins);
    for (const [groupKey, items] of Object.entries(allGrouped)) {
      const label = t(`plugins.groups.${groupKey}`);
      for (const item of items) {
        map.set(item.name, label);
      }
    }
    return map;
  }, [plugins, t]);

  const filteredPlugins = useMemo(
    () =>
      filterPlugins(plugins, query, {
        locale,
        getMeta: (name) => getPluginMeta(name, locale),
        getGroupLabel: (name) => groupLabelByName.get(name) || "",
      }),
    [plugins, query, locale, groupLabelByName],
  );

  // Track departing/entering rows on filter changes (only when total <= 20 rows)
  useEffect(() => {
    if (!loaded) return;
    if (prevFilteredRef.current === null) {
      prevFilteredRef.current = filteredPlugins;
      return;
    }

    const prevList = prevFilteredRef.current;
    prevFilteredRef.current = filteredPlugins;

    const prevKeys = prevList.map((p) => p.name);
    const nextKeys = filteredPlugins.map((p) => p.name);
    const { added, removed } = diffKeyedList(prevKeys, nextKeys);

    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }

    const totalTouched = filteredPlugins.length + removed.length;
    const canAnimate =
      shouldFlipRows(totalTouched) &&
      !isLiteMode(rootRef.current) &&
      !prefersReducedMotion();

    if (!canAnimate) {
      setExitingPlugins([]);
      setEnteringNames(new Set());
      return;
    }

    setEnteringNames(new Set(added));

    if (removed.length > 0) {
      const prevMap = new Map(prevList.map((p) => [p.name, p]));
      const departing = removed.map((name) => prevMap.get(name)).filter(Boolean);
      setExitingPlugins(departing);
      exitTimerRef.current = window.setTimeout(() => {
        exitTimerRef.current = null;
        if (mountedRef.current) {
          setExitingPlugins([]);
        }
      }, FILTER_ROW_EXIT_MS);
    } else {
      setExitingPlugins([]);
    }
  }, [filteredPlugins, loaded]);

  const exitingNameSet = useMemo(
    () => new Set(exitingPlugins.map((p) => p.name)),
    [exitingPlugins],
  );

  const displayPlugins = useMemo(() => {
    if (exitingPlugins.length === 0) return filteredPlugins;
    const activeNames = new Set(filteredPlugins.map((p) => p.name));
    const merged = [...filteredPlugins];
    for (const p of exitingPlugins) {
      if (!activeNames.has(p.name)) merged.push(p);
    }
    return merged;
  }, [filteredPlugins, exitingPlugins]);

  const grouped = useMemo(
    () => groupPlugins(displayPlugins),
    [displayPlugins],
  );

  // FLIP surviving rows on filter changes (<= 20 rows, transform only, StrictMode-safe)
  // Coordinates are measured relative to listRef scroll space so rail scrolling never injects false deltas.
  useLayoutEffect(() => {
    const listEl = listRef.current;
    if (!listEl) return undefined;

    const canAnimate =
      shouldFlipRows(displayPlugins.length) &&
      !isLiteMode(rootRef.current) &&
      !prefersReducedMotion();

    // 1. READ list-relative rects
    const listRect = listEl.getBoundingClientRect();
    const scrollTop = listEl.scrollTop;
    const curRects = new Map();
    for (const plugin of displayPlugins) {
      const node = rowNodesRef.current.get(plugin.name);
      if (node) {
        const r = node.getBoundingClientRect();
        curRects.set(plugin.name, {
          left: r.left - listRect.left,
          top: r.top - listRect.top + scrollTop,
          width: r.width,
          height: r.height,
        });
      }
    }

    const prevRects = prevRowRectsRef.current;
    prevRowRectsRef.current = curRects;

    if (!canAnimate || prevRects.size === 0) return undefined;

    // 2. COMPUTE + 3. WRITE (pure vertical translate FLIP)
    const ac = new AbortController();
    const handles = [];

    for (const plugin of displayPlugins) {
      if (enteringNames.has(plugin.name) || exitingNameSet.has(plugin.name)) {
        continue;
      }
      const from = prevRects.get(plugin.name);
      const to = curRects.get(plugin.name);
      const node = rowNodesRef.current.get(plugin.name);
      if (from && to && node && Math.abs(from.top - to.top) >= 0.5) {
        handles.push(
          flip(node, {
            from: {
              left: to.left,
              top: from.top,
              width: to.width,
              height: to.height,
            },
            to,
            duration: DUR.lock,
            easing: EASE.compass,
            signal: ac.signal,
          }),
        );
      }
    }

    return () => {
      ac.abort();
      for (const h of handles) h.cancel();
    };
  }, [displayPlugins, enteringNames, exitingNameSet]);

  const selectedPlugin = useMemo(
    () =>
      selected ? plugins.find((item) => item.name === selected) ?? null : null,
    [plugins, selected],
  );

  const selectedLabel = selectedPlugin
    ? getPluginMeta(selectedPlugin.name, locale)[0]
    : "";

  return (
    <div ref={rootRef} className="plugins-body">
      <div className="plugins-search">
        <svg
          className="plugins-search__icon"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M10.8 10.8L14 14"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
        <input
          type="search"
          className="plugins-search__input"
          value={query}
          placeholder={t("plugins.searchPlaceholder")}
          aria-label={t("plugins.searchPlaceholder")}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query && (
          <button
            type="button"
            className="plugins-search__clear"
            aria-label={t("plugins.searchClear")}
            onClick={() => setQuery("")}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path
                d="M3 3L9 9M9 3L3 9"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
          </button>
        )}
      </div>

      <div ref={listRef} className="plugins-list">
        {Object.keys(grouped).length === 0 ? (
          <p className="rail-setting-hint plugins-empty">
            {t("plugins.noMatches")}
          </p>
        ) : (
          Object.entries(grouped).map(([groupKey, items]) => {
            const visibleCount = items.reduce(
              (acc, item) => acc + (exitingNameSet.has(item.name) ? 0 : 1),
              0,
            );
            const groupExiting = visibleCount === 0;
            return (
              <section
                className={`plugin-group${groupExiting ? " plugin-group--exiting" : ""}`}
                key={groupKey}
                aria-hidden={groupExiting || undefined}
              >
                <div className="plugin-group__header">
                  <h3>{t(`plugins.groups.${groupKey}`)}</h3>
                  <span className="plugin-group__count tabular-nums">
                    {groupExiting ? items.length : visibleCount}
                  </span>
                </div>
                {items.map((plugin) => {
                  const [label, desc] = getPluginMeta(plugin.name, locale);
                  const isSelected = selected === plugin.name;
                  const checked = isEnabled(plugin);
                  const isExiting = exitingNameSet.has(plugin.name);
                  const isEntering =
                    !isExiting && enteringNames.has(plugin.name);

                  const pyState =
                    plugin.name === "pyramid"
                      ? (pyramidCheck || plugin.status)?.state
                      : null;
                  const pyWarn = pyState && pyState !== "ready";

                  return (
                    <Fragment key={plugin.name}>
                    <div
                      ref={(node) => {
                        if (node) rowNodesRef.current.set(plugin.name, node);
                        else rowNodesRef.current.delete(plugin.name);
                      }}
                      className={`plugin-row${checked ? " plugin-row--active" : ""}${isSelected ? " plugin-row--selected" : ""}${isEntering ? " plugin-row--enter" : ""}${isExiting ? " plugin-row--exiting" : ""}`}
                      aria-hidden={isExiting || undefined}
                    >
                      <Toggle
                        checked={checked}
                        disabled={isExiting}
                        onChange={(val) => handleToggle(plugin, val)}
                        ariaLabel={label}
                      />
                      <button
                        type="button"
                        className="plugin-name"
                        disabled={isExiting}
                        aria-pressed={isSelected}
                        onClick={() => handleSelectPlugin(plugin.name)}
                      >
                        <span className="plugin-name__title">{label}</span>
                        {desc && (
                          <small className="plugin-name__desc" title={desc}>
                            {desc}
                          </small>
                        )}
                      </button>
                    </div>
                    {pyWarn && !isExiting && (
                      <p className="plugin-row__warn" role="status">
                        {t(`pyramidStatus.${pyState}`)}
                      </p>
                    )}
                    </Fragment>
                  );
                })}
              </section>
            );
          })
        )}
      </div>

      <ApprovalSettings />

      {selectedPlugin && (
        <div className="plugin-prompt-box">
          <button
            type="button"
            className="plugin-prompt-toggle"
            aria-expanded={promptOpen}
            onClick={() => setPromptOpen((prev) => !prev)}
          >
            <span className="plugin-prompt-toggle__label">
              {t("plugins.promptPreview")} · {selectedLabel}
            </span>
            <svg
              className="plugin-prompt-toggle__chevron"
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

          {promptOpen && (
            <pre className="plugin-prompt">
              {selectedPlugin.prompt || t("plugins.promptEmpty")}
            </pre>
          )}
        </div>
      )}

      <div className="plugins-actions">
        <button
          type="button"
          className="plugins-save"
          disabled={!dirty || saving}
          onClick={handleSave}
        >
          {t(saving ? "plugins.saving" : "plugins.save")}
        </button>
      </div>

      {message && (
        <div className="rail-setting-hint plugin-message" role="status">
          {message}
        </div>
      )}
    </div>
  );
}
