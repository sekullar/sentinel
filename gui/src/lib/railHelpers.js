// Pure helpers for rail accordion state persistence and client-side plugin filtering.

export const RAIL_CARDS_STORAGE_KEY = "sentinel-rail-cards-v1";

export const DEFAULT_RAIL_CARDS = Object.freeze({
  status: true,
  llm: true,
  appearance: false,
  voice: false,
  plugins: false,
  pluginKeys: false,
  logs: false,
});

export const RAIL_CARD_IDS = Object.freeze(Object.keys(DEFAULT_RAIL_CARDS));

/**
 * Normalizes a parsed or partial accordion state object against known card IDs.
 * Unknown keys are dropped; missing or non-boolean keys fall back to defaults.
 */
export function normalizeRailCardState(raw) {
  const result = { ...DEFAULT_RAIL_CARDS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return result;
  }
  for (const id of RAIL_CARD_IDS) {
    if (typeof raw[id] === "boolean") {
      result[id] = raw[id];
    }
  }
  return result;
}

/**
 * Reads persisted accordion state from a Storage-like object safely.
 */
export function readRailCardState(storage) {
  if (!storage || typeof storage.getItem !== "function") {
    return { ...DEFAULT_RAIL_CARDS };
  }
  try {
    const raw = storage.getItem(RAIL_CARDS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_RAIL_CARDS };
    return normalizeRailCardState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_RAIL_CARDS };
  }
}

/**
 * Writes accordion state to a Storage-like object safely.
 */
export function writeRailCardState(storage, state) {
  if (!storage || typeof storage.setItem !== "function") return false;
  try {
    storage.setItem(
      RAIL_CARDS_STORAGE_KEY,
      JSON.stringify(normalizeRailCardState(state)),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Toggles a single card ID cleanly without mutating the input object.
 */
export function toggleRailCard(state, cardId) {
  const base = normalizeRailCardState(state);
  if (!RAIL_CARD_IDS.includes(cardId)) return base;
  return { ...base, [cardId]: !base[cardId] };
}

function normalizeSearchText(value, locale = "tr") {
  if (typeof value !== "string") return "";
  try {
    return value.toLocaleLowerCase(locale).trim();
  } catch {
    return value.toLowerCase().trim();
  }
}

/**
 * Filters a plugin list on the client by matching query tokens against
 * plugin id/name, localized label, localized description, and optional group label.
 *
 * @param {Array<{name: string}>} plugins
 * @param {string} query
 * @param {Object} [options]
 * @param {string} [options.locale="tr"]
 * @param {(name: string) => [string, string]} [options.getMeta]
 * @param {(name: string) => string} [options.getGroupLabel]
 */
export function filterPlugins(plugins, query, options = {}) {
  const list = Array.isArray(plugins) ? plugins : [];
  const locale = options.locale || "tr";
  const normalizedQuery = normalizeSearchText(query, locale);
  if (!normalizedQuery) return list;

  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return list;

  const getMeta = options.getMeta;
  const getGroupLabel = options.getGroupLabel;

  return list.filter((plugin) => {
    const name = typeof plugin?.name === "string" ? plugin.name : "";
    const meta = typeof getMeta === "function" ? getMeta(name) : null;
    const label = Array.isArray(meta) && typeof meta[0] === "string" ? meta[0] : "";
    const desc = Array.isArray(meta) && typeof meta[1] === "string" ? meta[1] : "";
    const groupLabel =
      typeof getGroupLabel === "function" ? getGroupLabel(name) : "";

    const haystack = normalizeSearchText(
      `${name} ${label} ${desc} ${groupLabel}`,
      locale,
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

export const FLIP_MAX_ROWS = 20;

/**
 * Guards FLIP list animations so large lists (>20 rows) skip layout FLIP.
 */
export function shouldFlipRows(rowCount) {
  const n = Number(rowCount);
  return Number.isFinite(n) && n > 0 && n <= FLIP_MAX_ROWS;
}

/**
 * Computes added, removed, and surviving keys between two ordered lists.
 */
export function diffKeyedList(prevKeys, nextKeys) {
  const prev = Array.isArray(prevKeys) ? prevKeys : [];
  const next = Array.isArray(nextKeys) ? nextKeys : [];
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const added = [];
  const kept = [];
  const removed = [];

  for (const k of next) {
    if (prevSet.has(k)) kept.push(k);
    else added.push(k);
  }
  for (const k of prev) {
    if (!nextSet.has(k)) removed.push(k);
  }
  return { added, removed, kept };
}
