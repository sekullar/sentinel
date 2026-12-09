import assert from "node:assert/strict";
import {
  buildSaveBody,
  getDirtyGroups,
  getSavedGroups,
  groupFields,
  isDirty,
  summarizePluginKeys,
} from "../src/lib/pluginKeys.js";
assert.deepEqual(buildSaveBody({ A: " x ", B: "  ", C: "" }, new Set(["D", "A"])), { values: { A: "x" }, clear: ["D"] });
assert.equal(isDirty({}, new Set()), false);
assert.equal(isDirty({ A: "" }, new Set()), false);
assert.equal(isDirty({ A: "1" }, new Set()), true);
assert.equal(isDirty({}, new Set(["A"])), true);
const sampleFields = [
  { key: "a", group: "s", group_tr: "S", group_en: "S", set: true },
  { key: "b", group: "s", set: false },
  { key: "c", group: "t", group_tr: "T", group_en: "T", set: true },
];
const g = groupFields(sampleFields);
assert.equal(g.length, 2);
assert.equal(g[0].fields.length, 2);

// Unsaved summary & affected group tracking
assert.deepEqual(getDirtyGroups(sampleFields, { b: "  " }, new Set()), []);
assert.deepEqual(getDirtyGroups(sampleFields, { b: "secret" }, new Set()), ["s"]);
assert.deepEqual(getDirtyGroups(sampleFields, {}, new Set(["c"])), ["t"]);
assert.deepEqual(getDirtyGroups(sampleFields, { b: "1" }, new Set(["c"])), ["s", "t"]);

const body = buildSaveBody({ b: "123" }, new Set(["c"]));
assert.deepEqual(getSavedGroups(sampleFields, body), ["s", "t"]);

assert.deepEqual(summarizePluginKeys(sampleFields, {}, new Set()), {
  set: 2,
  total: 3,
  dirty: false,
  dirtyGroups: [],
  hasUnsaved: false,
});
assert.deepEqual(summarizePluginKeys(sampleFields, { b: "val" }, new Set()), {
  set: 2,
  total: 3,
  dirty: true,
  dirtyGroups: ["s"],
  hasUnsaved: true,
});
console.log("pluginkeys test OK");
