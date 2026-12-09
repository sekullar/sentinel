// Eklenti anahtarları: saf yardımcılar (istek gövdesi ve gruplama).

/** Alanları gruplara böler, sırayı korur: [{group, label_tr, label_en, fields}] */
export function groupFields(fields) {
  const map = new Map();
  for (const f of fields || []) {
    if (!map.has(f.group)) {
      map.set(f.group, { group: f.group, tr: f.group_tr, en: f.group_en, fields: [] });
    }
    map.get(f.group).fields.push(f);
  }
  return [...map.values()];
}

/**
 * Kaydetme gövdesi. draft: {KEY: yazılan metin}; clearSet: silinecek anahtarlar.
 * Boş/boşluk değerler gönderilmez (sunucuda "değiştirme" anlamına gelir).
 */
export function buildSaveBody(draft, clearSet) {
  const values = {};
  for (const [k, v] of Object.entries(draft || {})) {
    if (typeof v === "string" && v.trim()) values[k] = v.trim();
  }
  const clear = [...(clearSet || [])].filter((k) => !(k in values));
  return { values, clear };
}

/** Kaydedilecek bir şey var mı? */
export function isDirty(draft, clearSet) {
  const { values, clear } = buildSaveBody(draft, clearSet);
  return Object.keys(values).length > 0 || clear.length > 0;
}

/**
 * Kaydedilmemiş değişiklik içeren grup kimliklerini sıra koruyarak döndürür.
 */
export function getDirtyGroups(fields, draft, clearSet) {
  const { values, clear } = buildSaveBody(draft, clearSet);
  const changedKeys = new Set([...Object.keys(values), ...clear]);
  if (changedKeys.size === 0) return [];
  const groups = new Set();
  for (const f of fields || []) {
    if (f && changedKeys.has(f.key) && f.group) {
      groups.add(f.group);
    }
  }
  return [...groups];
}

/**
 * Kaydetme gövdesinden ({ values, clear }) etkilenen grup kimliklerini döndürür.
 */
export function getSavedGroups(fields, saveBody) {
  const values = saveBody?.values || {};
  const clear = Array.isArray(saveBody?.clear) ? saveBody.clear : [];
  const changedKeys = new Set([...Object.keys(values), ...clear]);
  if (changedKeys.size === 0) return [];
  const groups = new Set();
  for (const f of fields || []) {
    if (f && changedKeys.has(f.key) && f.group) {
      groups.add(f.group);
    }
  }
  return [...groups];
}

/**
 * Kart ve grup özet satırı için saf durum özeti.
 */
export function summarizePluginKeys(fields, draft, clearSet) {
  const list = Array.isArray(fields) ? fields : [];
  const set = list.reduce((acc, f) => acc + (f?.set ? 1 : 0), 0);
  const dirtyGroups = getDirtyGroups(list, draft, clearSet);
  const dirty = isDirty(draft, clearSet);
  return {
    set,
    total: list.length,
    dirty,
    dirtyGroups,
    hasUnsaved: dirty,
  };
}
