import {
  buildWakeGrammar,
  findMatchedWakePhrase,
  getWakeEnergyThreshold,
  normalizeWakePhrase,
  parseWakePhrases,
  resolveWakeLang,
  WAKE_COOLDOWN_MS,
  WAKE_PARTIAL_THROTTLE_MS,
  WAKE_SILENCE_HANGOVER_MS,
  WAKE_TARGET_SAMPLE_RATE,
} from "./wakeConfig.js";

/**
 * Pure wake-word controller (no browser globals required; fully testable in Node).
 * Manages:
 * - multi-phrase + spelling-variant grammar generation
 * - worklet-gated audio feeding + speech-end finalization (Vosk sleeps in silence)
 * - legacy RMS energy gate + hangover fallback (for direct non-worklet callers/tests)
 * - partial result throttling (at most once per WAKE_PARTIAL_THROTTLE_MS)
 * - Lite mode threshold scaling
 * - 3 s post-trigger cooldown
 * - pausing while a Live voice session is open (prevents mic conflicts / self-triggers)
 */
export function createWakeController({
  phrase = "hey sentinel",
  lang = "en",
  isLite = false,
  cooldownMs = WAKE_COOLDOWN_MS,
  hangoverMs = WAKE_SILENCE_HANGOVER_MS,
  partialThrottleMs = WAKE_PARTIAL_THROTTLE_MS,
  energyThreshold = null,
  now = () => Date.now(),
  onTrigger = null,
  onHeard = null,
} = {}) {
  let currentLang = resolveWakeLang(lang, "en");
  let currentPhrase = normalizeWakePhrase(phrase, currentLang);
  let liteMode = Boolean(isLite);
  let paused = false;
  let speaking = false;
  let recognizer = null;
  let lastTriggerAt = -Infinity;
  let lastSpeechAt = -Infinity;
  let lastPartialAt = -Infinity;
  let lastPartialText = "";

  function getThreshold() {
    if (typeof energyThreshold === "number" && Number.isFinite(energyThreshold)) {
      return energyThreshold;
    }
    return getWakeEnergyThreshold(liteMode);
  }

  function getPhrases() {
    return parseWakePhrases(currentPhrase, currentLang);
  }

  function getGrammar() {
    return buildWakeGrammar(currentPhrase, currentLang);
  }

  function attachRecognizer(rec) {
    recognizer = rec || null;
  }

  function detachRecognizer() {
    recognizer = null;
    speaking = false;
    lastPartialText = "";
  }

  function setPaused(nextPaused) {
    paused = Boolean(nextPaused);
    if (paused) {
      lastSpeechAt = -Infinity;
      speaking = false;
      lastPartialText = "";
    }
  }

  function isPaused() {
    return paused;
  }

  function isSpeaking() {
    return speaking;
  }

  function setLite(nextLite) {
    liteMode = Boolean(nextLite);
  }

  function updateConfig({ phrase: nextPhrase, lang: nextLang } = {}) {
    if (nextLang !== undefined) {
      currentLang = resolveWakeLang(nextLang, currentLang);
    }
    if (nextPhrase !== undefined) {
      currentPhrase = normalizeWakePhrase(nextPhrase, currentLang);
    }
  }

  function shouldAcceptRms(rms) {
    if (paused || !recognizer) return false;
    const t = now();
    const numericRms = Number(rms) || 0;
    if (numericRms >= getThreshold()) {
      lastSpeechAt = t;
      return true;
    }
    return t - lastSpeechAt <= hangoverMs;
  }

  /**
   * Feeds pre-gated 16 kHz float samples emitted by the AudioWorklet energy gate.
   * No RMS re-evaluation needed; worklet only sends frames while speech is active.
   */
  function feedGatedAudio(floatSamples, sampleRate = WAKE_TARGET_SAMPLE_RATE) {
    if (paused || !recognizer || !floatSamples || floatSamples.length === 0) {
      return false;
    }
    if (typeof recognizer.acceptWaveformFloat === "function") {
      speaking = true;
      recognizer.acceptWaveformFloat(floatSamples, sampleRate);
      return true;
    }
    return false;
  }

  /**
   * Called when the AudioWorklet signals trailing silence after speech.
   * Flushes final decoder state via retrieveFinalResult() so Vosk worker sleeps idle.
   */
  function flushSpeechEnd() {
    if (!speaking) {
      return false;
    }
    speaking = false;
    lastPartialText = "";
    if (
      !paused &&
      recognizer &&
      typeof recognizer.retrieveFinalResult === "function"
    ) {
      recognizer.retrieveFinalResult();
      return true;
    }
    return false;
  }

  /**
   * Legacy RMS-gated audio feeder (kept for compatibility and direct unit tests).
   */
  function feedAudio(
    floatSamples,
    rms,
    sampleRate = WAKE_TARGET_SAMPLE_RATE,
  ) {
    if (!floatSamples || floatSamples.length === 0) {
      return false;
    }
    if (!shouldAcceptRms(rms)) {
      return false;
    }

    if (typeof recognizer.acceptWaveformFloat === "function") {
      speaking = true;
      recognizer.acceptWaveformFloat(floatSamples, sampleRate);
      return true;
    }
    return false;
  }

  function handleRecognitionText(rawText, { isPartial = false } = {}) {
    const text = String(rawText ?? "").trim();
    if (!text) {
      return false;
    }

    const t = now();
    if (isPartial) {
      if (t - lastPartialAt < partialThrottleMs) {
        return false;
      }
      if (text === lastPartialText) {
        return false;
      }
      lastPartialAt = t;
      lastPartialText = text;
    } else {
      lastPartialText = "";
    }

    onHeard?.(text, { isPartial });

    if (paused) {
      return false;
    }

    const matchedPhrase = findMatchedWakePhrase(text, currentPhrase, currentLang);
    if (!matchedPhrase) {
      return false;
    }

    if (t - lastTriggerAt < cooldownMs) {
      return false;
    }

    lastTriggerAt = t;
    onTrigger?.({
      phrase: currentPhrase,
      matchedPhrase,
      lang: currentLang,
      heard: text,
      isPartial,
    });
    return true;
  }

  function resetCooldown() {
    lastTriggerAt = -Infinity;
  }

  return {
    getGrammar,
    getThreshold,
    getPhrase: () => currentPhrase,
    getPhrases,
    getLang: () => currentLang,
    attachRecognizer,
    detachRecognizer,
    setPaused,
    isPaused,
    isSpeaking,
    setLite,
    updateConfig,
    shouldAcceptRms,
    feedGatedAudio,
    flushSpeechEnd,
    feedAudio,
    handleRecognitionText,
    resetCooldown,
  };
}
