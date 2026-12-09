import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n/index.jsx";
import { fetchJsonWithDetail } from "../../lib/api.js";
import {
  DUR,
  EASE,
  flip,
  isLiteMode,
  prefersReducedMotion,
} from "../../lib/motion.js";
import { diffKeyedList, shouldFlipRows } from "../../lib/railHelpers.js";

const ROW_EXIT_MS = 180;

// Gmail hesapları (en fazla 3): giriş tarayıcıda Google onayıyla yapılır, token sunucuda kalır.
export default function GmailAccounts({ credsReady }) {
  const t = useT();
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [renderedRows, setRenderedRows] = useState([]); // [{ account, phase: "steady"|"enter"|"exit" }]
  const mounted = useRef(true);
  const initializedRef = useRef(false);
  const prevAccountsRef = useRef([]);
  const exitTimersRef = useRef(new Map());
  const rowNodesRef = useRef(new Map());
  const prevRowRectsRef = useRef(new Map());
  const belowRef = useRef(null);
  const prevBelowRectRef = useRef(null);
  const rootRef = useRef(null);

  const refresh = useCallback(async () => {
    try {
      const data = await fetchJsonWithDetail("/api/gmail/status");
      if (mounted.current) setSt(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => {
      mounted.current = false;
      for (const timer of exitTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      exitTimersRef.current.clear();
    };
  }, [refresh, credsReady]);

  // Giriş beklenirken 2 sn'de bir yokla
  useEffect(() => {
    if (st?.state !== "pending") return undefined;
    const id = setInterval(refresh, 2000);
    return () => clearInterval(id);
  }, [st?.state, refresh]);

  // Reconcile incoming accounts with symmetric enter/exit phases
  const accounts = st?.accounts || [];
  useEffect(() => {
    if (!st) return;
    const nextList = Array.isArray(st.accounts) ? st.accounts : [];
    const nextMap = new Map(nextList.map((a) => [a.email, a]));
    const nextKeys = nextList.map((a) => a.email);

    if (!initializedRef.current) {
      initializedRef.current = true;
      prevAccountsRef.current = nextList;
      setRenderedRows(nextList.map((account) => ({ account, phase: "steady" })));
      return;
    }

    const prevList = prevAccountsRef.current;
    const prevKeys = prevList.map((a) => a.email);
    const prevMap = new Map(prevList.map((a) => [a.email, a]));
    const { added, removed } = diffKeyedList(prevKeys, nextKeys);
    prevAccountsRef.current = nextList;

    const addedSet = new Set(added);
    const instant =
      isLiteMode(rootRef.current) ||
      prefersReducedMotion() ||
      !shouldFlipRows(nextList.length + removed.length);

    // Cancel any pending exit timers for re-added emails
    for (const email of nextKeys) {
      if (exitTimersRef.current.has(email)) {
        window.clearTimeout(exitTimersRef.current.get(email));
        exitTimersRef.current.delete(email);
      }
    }

    setRenderedRows((current) => {
      const exitingByEmail = new Map();
      for (const row of current) {
        if (row.phase === "exit" && !nextMap.has(row.account.email)) {
          exitingByEmail.set(row.account.email, row);
        }
      }
      if (!instant) {
        for (const email of removed) {
          const acc = prevMap.get(email);
          if (acc) {
            exitingByEmail.set(email, { account: acc, phase: "exit" });
          }
        }
      }

      const activeRows = nextList.map((account) => ({
        account,
        phase: !instant && addedSet.has(account.email) ? "enter" : "steady",
      }));

      return [...activeRows, ...exitingByEmail.values()];
    });

    if (!instant && removed.length > 0) {
      for (const email of removed) {
        if (exitTimersRef.current.has(email)) {
          window.clearTimeout(exitTimersRef.current.get(email));
        }
        const timer = window.setTimeout(() => {
          exitTimersRef.current.delete(email);
          if (!mounted.current) return;
          setRenderedRows((rows) =>
            rows.filter((r) => !(r.phase === "exit" && r.account.email === email)),
          );
        }, ROW_EXIT_MS);
        exitTimersRef.current.set(email, timer);
      }
    }
  }, [st]);

  // FLIP surviving rows + below-list action area (<= 20 rows, transform only, StrictMode-safe)
  // Coordinates are measured relative to rootRef so scrolling .rail-sections never injects false deltas.
  useLayoutEffect(() => {
    const rootEl = rootRef.current;
    if (!rootEl) return undefined;

    const canAnimate =
      shouldFlipRows(renderedRows.length) &&
      !isLiteMode(rootEl) &&
      !prefersReducedMotion();

    // 1. READ container-relative rects
    const rootRect = rootEl.getBoundingClientRect();
    const relRect = (el) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - rootRect.left,
        top: r.top - rootRect.top,
        width: r.width,
        height: r.height,
      };
    };

    const curRects = new Map();
    for (const row of renderedRows) {
      const node = rowNodesRef.current.get(row.account.email);
      if (node) {
        curRects.set(row.account.email, relRect(node));
      }
    }
    const belowEl = belowRef.current;
    const curBelowRect = belowEl ? relRect(belowEl) : null;

    const prevRects = prevRowRectsRef.current;
    const prevBelowRect = prevBelowRectRef.current;
    prevRowRectsRef.current = curRects;
    prevBelowRectRef.current = curBelowRect;

    if (!canAnimate) return undefined;

    // 2. COMPUTE + 3. WRITE (pure vertical translate FLIP)
    const ac = new AbortController();
    const handles = [];

    for (const row of renderedRows) {
      if (row.phase === "enter") continue;
      const email = row.account.email;
      const from = prevRects.get(email);
      const to = curRects.get(email);
      const node = rowNodesRef.current.get(email);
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

    if (
      belowEl &&
      prevBelowRect &&
      curBelowRect &&
      Math.abs(prevBelowRect.top - curBelowRect.top) >= 0.5
    ) {
      handles.push(
        flip(belowEl, {
          from: {
            left: curBelowRect.left,
            top: prevBelowRect.top,
            width: curBelowRect.width,
            height: curBelowRect.height,
          },
          to: curBelowRect,
          duration: DUR.lock,
          easing: EASE.compass,
          signal: ac.signal,
        }),
      );
    }

    return () => {
      ac.abort();
      for (const h of handles) h.cancel();
    };
  }, [renderedRows]);

  async function add() {
    setBusy(true);
    setErr("");
    try {
      const r = await fetchJsonWithDetail("/api/gmail/login", { method: "POST" });
      if (r && r.ok === false) setErr(t("gmail.notConfigured"));
      await refresh();
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function remove(email) {
    setBusy(true);
    try {
      await fetchJsonWithDetail("/api/gmail/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      await refresh();
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (!st) return null;
  const full = accounts.length >= (st.max || 3);
  const pending = st.state === "pending";
  const loginErr =
    st.state === "error" && st.error
      ? st.error === "limit"
        ? t("gmail.limit")
        : t("gmail.failed")
      : "";

  return (
    <div ref={rootRef} className="gmail-accounts">
      <div className="gmail-accounts__head">
        <span className="pkeys-row__label">{t("gmail.accounts")}</span>
        <span className="pkeys-group-header__meta tabular-nums">
          {accounts.length}/{st.max || 3}
        </span>
      </div>
      {accounts.length === 0 && renderedRows.length === 0 && (
        <p className="rail-setting-hint">{t("gmail.none")}</p>
      )}
      <ul className="gmail-accounts__list">
        {renderedRows.map(({ account: a, phase }) => {
          const isExiting = phase === "exit";
          const isEntering = phase === "enter";
          return (
            <li
              key={a.email}
              ref={(node) => {
                if (node) rowNodesRef.current.set(a.email, node);
                else rowNodesRef.current.delete(a.email);
              }}
              className={`gmail-accounts__item${isEntering ? " gmail-accounts__item--enter" : ""}${isExiting ? " gmail-accounts__item--exiting" : ""}`}
              aria-hidden={isExiting || undefined}
            >
              <span
                className={`gmail-accounts__dot${a.ok ? " is-ok" : ""}`}
                aria-hidden="true"
              />
              <span className="gmail-accounts__email">{a.email}</span>
              {!a.ok && (
                <small className="rail-setting-hint">{t("gmail.expired")}</small>
              )}
              <button
                type="button"
                className="pkeys-icon-btn gmail-accounts__out"
                disabled={busy || isExiting}
                onClick={() => remove(a.email)}
                aria-label={`${t("gmail.signOut")}: ${a.email}`}
                title={t("gmail.signOut")}
              >
                ×
              </button>
            </li>
          );
        })}
      </ul>
      <div ref={belowRef} className="gmail-accounts__below">
        <button
          type="button"
          className="plugins-save"
          disabled={busy || pending || full || !st.configured}
          onClick={add}
        >
          {pending ? t("gmail.waiting") : full ? t("gmail.full") : t("gmail.add")}
        </button>
        {!st.configured && (
          <p className="rail-setting-hint">{t("gmail.notConfigured")}</p>
        )}
        {(err || loginErr) && (
          <p className="status-error" role="status">
            {err || loginErr}
          </p>
        )}
      </div>
    </div>
  );
}
