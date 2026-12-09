import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../i18n/index.jsx";
import { fetchJson } from "../../lib/api.js";
import Toggle from "../Toggle.jsx";

// Seçilmiş eylemler için onayı kapatma (örn. uzaktayken "bilgisayarı kapat"). Her anahtar anında kaydedilir.
// Dış içerik okunduktan sonraki eylemler bu ayardan bağımsız her zaman onay ister (sunucu kuralı).
export default function ApprovalSettings() {
  const t = useT();
  const locale = useLocale();
  const [items, setItems] = useState([]);
  const [err, setErr] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    fetchJson("/api/approvals")
      .then((d) => {
        if (mounted.current) setItems(Array.isArray(d.items) ? d.items : []);
      })
      .catch((e) => {
        if (mounted.current) setErr(String(e));
      });
    return () => {
      mounted.current = false;
    };
  }, []);

  const toggle = useCallback(
    async (name, skip) => {
      const next = items.map((i) => (i.name === name ? { ...i, skip } : i));
      setItems(next);
      setErr("");
      try {
        await fetchJson("/api/approvals/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ skip: next.filter((i) => i.skip).map((i) => i.name) }),
        });
      } catch (e) {
        if (mounted.current) {
          setItems(items);
          setErr(String(e));
        }
      }
    },
    [items],
  );

  if (!items.length && !err) return null;
  const lang = locale === "en" ? "en" : "tr";
  return (
    <section className="approval-box" aria-label={t("approvals.title")}>
      <h3 className="approval-box__title">{t("approvals.title")}</h3>
      <p className="approval-box__hint">{t("approvals.hint")}</p>
      {items.map((i) => (
        <div className="approval-row" key={i.name}>
          <Toggle
            checked={i.skip}
            onChange={(v) => toggle(i.name, v)}
            ariaLabel={i.label?.[lang] || i.name}
          />
          <span className="approval-row__label">{i.label?.[lang] || i.name}</span>
          <small className="approval-row__state">
            {i.skip ? t("approvals.noAsk") : t("approvals.ask")}
          </small>
        </div>
      ))}
      {err && <p className="plugin-row__warn" role="alert">{err}</p>}
    </section>
  );
}
