/**
 * Wake word configuration & tuning constants (single source of truth).
 * All thresholds, adaptive noise-floor tuning, duty-cycle limits, cooldowns,
 * model paths, word spelling variants, and multi-phrase grammar helpers live here.
 */

export const WAKE_STORAGE_KEYS = Object.freeze({
  enabled: "sentinel-wake",
  phrase: "sentinel-wake-phrase",
  lang: "sentinel-wake-lang",
});

export const WAKE_DEFAULT_PHRASE = "hey sentinel";
export const WAKE_MIN_WORDS = 1;
export const WAKE_MAX_WORDS = 4;
export const WAKE_MAX_PHRASES = 5;

// Trigger & session guard timings
export const WAKE_COOLDOWN_MS = 3000;
export const WAKE_NO_SPEECH_TIMEOUT_MS = 10_000;
export const WAKE_TEST_DURATION_MS = 7000;
export const WAKE_PARTIAL_THROTTLE_MS = 250;

// Worklet audio capture & energy gate timings
export const WAKE_TARGET_SAMPLE_RATE = 16000;
export const WAKE_PRE_ROLL_MS = 300;
export const WAKE_SPEECH_ATTACK_MS = 120;
export const WAKE_SILENCE_HANGOVER_MS = 700;
export const WAKE_CHUNK_MS = 100;

// Adaptive noise-floor & energy gate thresholds (RMS 0..1)
// Effective threshold = max(minFloor, noiseFloor * multiplier).
// Silence below threshold produces ZERO worklet postMessages and ZERO Vosk decoding.
export const WAKE_CALIBRATION_MS = 1000;
export const WAKE_NOISE_FLOOR_INIT = 0.005;
export const WAKE_NOISE_FLOOR_MIN = 0.003;
export const WAKE_NOISE_FLOOR_MAX = 0.08;
export const WAKE_NOISE_FLOOR_ALPHA_UP = 0.015;
export const WAKE_NOISE_FLOOR_ALPHA_DOWN = 0.08;
export const WAKE_THRESHOLD_MULT_NORMAL = 2.6;
export const WAKE_THRESHOLD_MULT_LITE = 3.8;
export const WAKE_ENERGY_THRESHOLD_NORMAL = 0.014;
export const WAKE_ENERGY_THRESHOLD_LITE = 0.028;
export const WAKE_SPEECH_ACTIVITY_RMS = 0.032;

// Continuous noise (TV/music) battery & game-friendly duty-cycle protection:
// If uninterrupted "speech" lasts longer than WAKE_CONTINUOUS_SPEECH_LIMIT_MS,
// the gate sleeps most of the time, only opening for WAKE_DUTY_CYCLE_WINDOW_MS
// once every WAKE_DUTY_CYCLE_PERIOD_MS with a boosted threshold.
export const WAKE_CONTINUOUS_SPEECH_LIMIT_MS = 20_000;
export const WAKE_DUTY_CYCLE_PERIOD_MS = 5000;
export const WAKE_DUTY_CYCLE_WINDOW_MS = 1500;
export const WAKE_DUTY_CYCLE_THRESHOLD_BOOST = 1.6;
export const WAKE_DUTY_CYCLE_RECOVERY_SILENCE_MS = 2500;

export const WAKE_SUPPORTED_LANGS = Object.freeze(["tr", "en"]);

export const WAKE_MODELS = Object.freeze({
  en: Object.freeze({
    lang: "en",
    file: "vosk-model-small-en-us-0.15.tar.gz",
    url: "/models/vosk-model-small-en-us-0.15.tar.gz",
  }),
  tr: Object.freeze({
    lang: "tr",
    file: "vosk-model-small-tr-0.3.tar.gz",
    url: "/models/vosk-model-small-tr-0.3.tar.gz",
  }),
});

/**
 * Extensible spelling/phonetic variant table for frequently misrecognized names.
 * Maps a normalized keyword -> list of grammar variants added automatically
 * (hidden from the user's input box, surfaced by "Test" when matched).
 */
export const WAKE_WORD_VARIANTS = Object.freeze({
  sentinel: Object.freeze(["sentinel", "sentinal", "sent in el", "sentenel"]),
});

export function isWakeLang(value) {
  return WAKE_SUPPORTED_LANGS.includes(value);
}

export function resolveWakeLang(rawLang, fallbackLocale = "tr") {
  if (isWakeLang(rawLang)) return rawLang;
  return isWakeLang(fallbackLocale) ? fallbackLocale : "tr";
}

export function getWakeModelInfo(lang) {
  return WAKE_MODELS[lang] || WAKE_MODELS.en;
}

/**
 * Normalizes a single wake phrase segment:
 * - lowercases according to language (Turkish I/İ safe)
 * - strips punctuation
 * - collapses whitespace
 * - clamps to 1..4 words (returns "" if empty)
 */
export function normalizeSingleWakePhrase(raw, lang = "tr") {
  const localeTag = lang === "tr" ? "tr-TR" : "en-US";
  const cleaned = String(raw ?? "")
    .toLocaleLowerCase(localeTag)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) {
    return "";
  }

  const words = cleaned.split(" ").filter(Boolean).slice(0, WAKE_MAX_WORDS);
  return words.length >= WAKE_MIN_WORDS ? words.join(" ") : "";
}

/**
 * Parses comma- or semicolon-separated wake phrases (max 5, 1..4 words each,
 * lowercased, punctuation stripped, deduplicated).
 * Backward-compatible with legacy single-phrase values; falls back to default if empty.
 */
export function parseWakePhrases(raw, lang = "tr") {
  const parts = Array.isArray(raw) ? raw : String(raw ?? "").split(/[,;]/);
  const seen = new Set();
  const result = [];

  for (const part of parts) {
    const normalized = normalizeSingleWakePhrase(part, lang);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= WAKE_MAX_PHRASES) break;
  }

  if (result.length === 0) {
    return [WAKE_DEFAULT_PHRASE];
  }
  return result;
}

/**
 * Normalizes a single or multi-phrase wake string into canonical comma-separated
 * storage format (e.g. "hey sentinel, hey sentinal, uyan").
 */
export function normalizeWakePhrase(raw, lang = "tr") {
  return parseWakePhrases(raw, lang).join(", ");
}

/**
 * Expands a single normalized wake phrase using WAKE_WORD_VARIANTS.
 * Always keeps the original phrase first and deduplicates results.
 */
export function expandWakePhraseVariants(
  singlePhrase,
  variantTable = WAKE_WORD_VARIANTS,
) {
  const words = String(singlePhrase ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];

  let combinations = [""];
  for (const word of words) {
    const replacements =
      Array.isArray(variantTable?.[word]) && variantTable[word].length > 0
        ? variantTable[word]
        : [word];
    const next = [];
    for (const prefix of combinations) {
      for (const rep of replacements) {
        const cleanedRep = String(rep).trim();
        if (!cleanedRep) continue;
        next.push(prefix ? `${prefix} ${cleanedRep}` : cleanedRep);
      }
    }
    combinations = next;
  }

  const seen = new Set();
  const ordered = [];
  // Ensure the exact user phrase comes first
  const exact = words.join(" ");
  seen.add(exact);
  ordered.push(exact);

  for (const candidate of combinations) {
    const normalized = candidate.replace(/\s+/g, " ").trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    ordered.push(normalized);
  }
  return ordered;
}

/**
 * Builds the Vosk KaldiRecognizer grammar array `[...allPhrasesAndVariants, "[unk]"]`.
 */
export function buildWakeGrammar(phrase, lang = "en") {
  const safeLang = resolveWakeLang(lang, "en");
  const phrases = parseWakePhrases(phrase, safeLang);
  const seen = new Set();
  const entries = [];

  for (const item of phrases) {
    const variants = expandWakePhraseVariants(item, WAKE_WORD_VARIANTS);
    for (const variant of variants) {
      if (seen.has(variant)) continue;
      seen.add(variant);
      entries.push(variant);
    }
  }

  if (!seen.has("[unk]")) {
    entries.push("[unk]");
  }
  return entries;
}

/**
 * Finds which configured phrase or automatic variant matched the recognizer text.
 * Returns the matched string (e.g. "hey sentinal") or null if no match.
 */
export function findMatchedWakePhrase(rawText, phrase, lang = "en") {
  const safeLang = resolveWakeLang(lang, "en");
  const localeTag = safeLang === "tr" ? "tr-TR" : "en-US";
  const stripped = String(rawText ?? "")
    .replace(/\[unk\]/gi, " ")
    .toLocaleLowerCase(localeTag)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped) return null;

  const padded = ` ${stripped} `;
  const candidates = buildWakeGrammar(phrase, safeLang).filter(
    (entry) => entry !== "[unk]",
  );
  // Check longer phrases first so multi-word phrases win over shorter substrings
  const bySpecificity = [...candidates].sort((a, b) => b.length - a.length);
  for (const candidate of bySpecificity) {
    if (padded.includes(` ${candidate} `)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Checks whether a recognizer text/partial result matches any configured wake phrase
 * or its automatic spelling variants.
 */
export function matchesWakePhrase(rawText, phrase, lang = "en") {
  return findMatchedWakePhrase(rawText, phrase, lang) !== null;
}

export function getWakeEnergyThreshold(isLite = false) {
  return isLite ? WAKE_ENERGY_THRESHOLD_LITE : WAKE_ENERGY_THRESHOLD_NORMAL;
}

export function getWakeThresholdMultiplier(isLite = false) {
  return isLite ? WAKE_THRESHOLD_MULT_LITE : WAKE_THRESHOLD_MULT_NORMAL;
}

/**
 * Serializable worklet configuration payload built from single-source constants.
 */
export function buildWakeGateConfig(isLite = false) {
  return {
    targetSampleRate: WAKE_TARGET_SAMPLE_RATE,
    preRollMs: WAKE_PRE_ROLL_MS,
    attackMs: WAKE_SPEECH_ATTACK_MS,
    hangoverMs: WAKE_SILENCE_HANGOVER_MS,
    chunkMs: WAKE_CHUNK_MS,
    calibrationMs: WAKE_CALIBRATION_MS,
    noiseFloorInit: WAKE_NOISE_FLOOR_INIT,
    noiseFloorMin: WAKE_NOISE_FLOOR_MIN,
    noiseFloorMax: WAKE_NOISE_FLOOR_MAX,
    noiseFloorAlphaUp: WAKE_NOISE_FLOOR_ALPHA_UP,
    noiseFloorAlphaDown: WAKE_NOISE_FLOOR_ALPHA_DOWN,
    thresholdMultNormal: WAKE_THRESHOLD_MULT_NORMAL,
    thresholdMultLite: WAKE_THRESHOLD_MULT_LITE,
    minThresholdNormal: WAKE_ENERGY_THRESHOLD_NORMAL,
    minThresholdLite: WAKE_ENERGY_THRESHOLD_LITE,
    continuousLimitMs: WAKE_CONTINUOUS_SPEECH_LIMIT_MS,
    dutyCyclePeriodMs: WAKE_DUTY_CYCLE_PERIOD_MS,
    dutyCycleWindowMs: WAKE_DUTY_CYCLE_WINDOW_MS,
    dutyCycleThresholdBoost: WAKE_DUTY_CYCLE_THRESHOLD_BOOST,
    dutyCycleRecoveryMs: WAKE_DUTY_CYCLE_RECOVERY_SILENCE_MS,
    isLite: Boolean(isLite),
  };
}
