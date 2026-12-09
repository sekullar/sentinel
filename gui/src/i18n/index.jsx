import { createContext, useContext, useMemo } from "react";
import tr from "./tr.js";
import en from "./en.js";

const DICTS = { tr, en };

export const SUPPORTED_LOCALES = ["tr", "en"];

function createTranslator(locale) {
  const dict = DICTS[locale] || tr;
  return (key, params = {}) => {
    const value = key
      .split(".")
      .reduce((acc, part) => (acc == null ? undefined : acc[part]), dict);
    if (typeof value !== "string") return key;
    return value.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? "");
  };
}

const I18nContext = createContext({
  locale: "tr",
  setLocale: () => {},
  t: createTranslator("tr"),
});

export function I18nProvider({ locale = "tr", onLocaleChange, children }) {
  const safeLocale = DICTS[locale] ? locale : "tr";
  const value = useMemo(
    () => ({
      locale: safeLocale,
      setLocale: onLocaleChange ?? (() => {}),
      t: createTranslator(safeLocale),
    }),
    [safeLocale, onLocaleChange],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useT() {
  return useContext(I18nContext).t;
}

export function useLocale() {
  return useContext(I18nContext).locale;
}

export function useSetLocale() {
  return useContext(I18nContext).setLocale;
}

export function getPluginMeta(name, locale = "tr") {
  return DICTS[locale]?.plugin?.[name] || DICTS.tr.plugin[name] || [name, ""];
}

const TOOL_PLUGIN_ALIASES = {
  battery_status: "system_monitor",
  spotify_play: "spotify",
  launch_game: "steam",
  list_games: "steam",
  check_mail: "mail_check",
  send_mail: "mail_send",
  toggle_away_mode: "away_toggle",
  lock_computer: "power_lock",
  request_shutdown: "power_shutdown",
  cancel_shutdown: "power_cancel_shutdown",
  generate_image: "image_gen",
  send_image_telegram: "image_send",
  whatsapp_status: "whatsapp",
};

export function getToolLabel(toolName, locale = "tr") {
  const safe = String(toolName || "").trim();
  if (!safe) return "";
  const dict = DICTS[locale] || tr;
  const directPlugin = dict.plugin?.[safe] || tr.plugin?.[safe];
  if (Array.isArray(directPlugin) && directPlugin[0]) {
    return directPlugin[0];
  }
  let mapped = TOOL_PLUGIN_ALIASES[safe];
  if (!mapped) {
    if (safe.startsWith("file_") && safe !== "file_send") {
      mapped = "file_explorer";
    } else if (safe.startsWith("photoshop")) {
      mapped = "photoshop";
    }
  }
  if (mapped) {
    const mappedPlugin = dict.plugin?.[mapped] || tr.plugin?.[mapped];
    if (Array.isArray(mappedPlugin) && mappedPlugin[0]) {
      return mappedPlugin[0];
    }
  }
  const extra = dict.voice?.toolNames?.[safe] || tr.voice?.toolNames?.[safe];
  if (extra) return extra;
  return safe.replace(/_/g, " ");
}
