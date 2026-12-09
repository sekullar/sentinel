import assert from "node:assert/strict";
import {
  DEFAULT_RAIL_CARDS,
  FLIP_MAX_ROWS,
  RAIL_CARDS_STORAGE_KEY,
  diffKeyedList,
  filterPlugins,
  normalizeRailCardState,
  readRailCardState,
  shouldFlipRows,
  toggleRailCard,
  writeRailCardState,
} from "../src/lib/railHelpers.js";

// 1. Default open/closed state: only status and llm open
assert.deepEqual(DEFAULT_RAIL_CARDS, {
  status: true,
  llm: true,
  appearance: false,
  voice: false,
  plugins: false,
  pluginKeys: false,
  logs: false,
});

// 2. Normalization ignores unknown keys and bad types
assert.deepEqual(
  normalizeRailCardState({ status: false, voice: true, extra: true, logs: "yes" }),
  {
    status: false,
    llm: true,
    appearance: false,
    voice: true,
    plugins: false,
    pluginKeys: false,
    logs: false,
  },
);
assert.deepEqual(normalizeRailCardState(null), DEFAULT_RAIL_CARDS);
assert.deepEqual(normalizeRailCardState([]), DEFAULT_RAIL_CARDS);

// 3. Toggle helper is immutable and ignores unknown ids
const toggled = toggleRailCard(DEFAULT_RAIL_CARDS, "plugins");
assert.equal(toggled.plugins, true);
assert.equal(DEFAULT_RAIL_CARDS.plugins, false);
assert.deepEqual(toggleRailCard(toggled, "unknown"), toggled);

// 4. Safe storage read/write including throwing storage
const mem = new Map();
const mockStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
};
assert.equal(writeRailCardState(mockStorage, toggled), true);
assert.equal(mem.has(RAIL_CARDS_STORAGE_KEY), true);
assert.deepEqual(readRailCardState(mockStorage), toggled);

const corruptStorage = { getItem: () => "{not-json" };
assert.deepEqual(readRailCardState(corruptStorage), DEFAULT_RAIL_CARDS);

const throwingStorage = {
  getItem: () => {
    throw new Error("denied");
  },
  setItem: () => {
    throw new Error("quota");
  },
};
assert.deepEqual(readRailCardState(throwingStorage), DEFAULT_RAIL_CARDS);
assert.equal(writeRailCardState(throwingStorage, toggled), false);

// 5. Client-side plugin filtering (name, localized label, desc, group, multi-token, Turkish case)
const samplePlugins = [
  { name: "web_search", enabled: true },
  { name: "spotify", enabled: true },
  { name: "calendar_list", enabled: false },
  { name: "image_gen", enabled: true },
];
const metaMap = {
  web_search: ["Web araması", "İnternette bilgi arar."],
  spotify: ["Spotify", "Müzik çalar ve kontrol eder."],
  calendar_list: ["Takvimi listele", "Takvim etkinliklerini gösterir."],
  image_gen: ["Görsel oluştur", "Yeni görseller üretir."],
};
const groupMap = {
  web_search: "Web",
  spotify: "Medya",
  calendar_list: "Takvim",
  image_gen: "Görsel",
};
const opts = {
  locale: "tr",
  getMeta: (name) => metaMap[name] || [name, ""],
  getGroupLabel: (name) => groupMap[name] || "",
};

assert.equal(filterPlugins(samplePlugins, "", opts).length, 4);
assert.equal(filterPlugins(samplePlugins, "   ", opts).length, 4);
assert.deepEqual(
  filterPlugins(samplePlugins, "müzik", opts).map((p) => p.name),
  ["spotify"],
);
assert.deepEqual(
  filterPlugins(samplePlugins, "İNTERNET bilgi", opts).map((p) => p.name),
  ["web_search"],
);
assert.deepEqual(
  filterPlugins(samplePlugins, "takvim", opts).map((p) => p.name),
  ["calendar_list"],
);
assert.deepEqual(
  filterPlugins(samplePlugins, "medya", opts).map((p) => p.name),
  ["spotify"],
);
assert.deepEqual(
  filterPlugins(samplePlugins, "olmayan_eklenti", opts),
  [],
);

// 6. FLIP row threshold (<= 20) & keyed list diffing
assert.equal(FLIP_MAX_ROWS, 20);
assert.equal(shouldFlipRows(0), false);
assert.equal(shouldFlipRows(1), true);
assert.equal(shouldFlipRows(20), true);
assert.equal(shouldFlipRows(21), false);
assert.equal(shouldFlipRows(Number.NaN), false);

assert.deepEqual(diffKeyedList(["a", "b", "c"], ["b", "c", "d"]), {
  added: ["d"],
  removed: ["a"],
  kept: ["b", "c"],
});

console.log("railHelpers test OK");
