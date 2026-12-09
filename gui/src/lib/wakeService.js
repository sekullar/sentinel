/**
 * Lazy-loaded local wake-word runtime (vosk-browser WASM in Web Worker).
 * Never imported by the main bundle until the user explicitly enables wake word
 * or clicks "Test" in settings.
 *
 * Low-CPU architecture:
 * - Requests a 16 kHz AudioContext when supported (avoids resampling altogether);
 *   falls back cleanly to default hardware rate with speech-only downsampling.
 * - Uses dedicated `/wake-gate-worklet.js` with in-worklet adaptive RMS gate,
 *   300 ms raw pre-roll, 120 ms attack, 700 ms hangover, and >20 s duty-cycle.
 * - Emits ZERO postMessages and ZERO Vosk calls during silence.
 * - Configures KaldiRecognizer with `setWords(false)` (and `setMaxAlternatives(0)` if supported),
 *   throttles partials to 250 ms, and calls `retrieveFinalResult()` on `speech_end`.
 */
import {
  buildWakeGateConfig,
  buildWakeGrammar,
  findMatchedWakePhrase,
  getWakeModelInfo,
  normalizeWakePhrase,
  resolveWakeLang,
  WAKE_PARTIAL_THROTTLE_MS,
  WAKE_TARGET_SAMPLE_RATE,
  WAKE_TEST_DURATION_MS,
} from "./wakeConfig.js";
import { createWakeController } from "./wakeEngine.js";

const WAKE_WORKLET_URL = "/wake-gate-worklet.js";

let cachedModel = null; // { lang, url, model }
let loadingPromise = null;

function mapMicErrorCode(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "micDenied";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "micNotFound";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "micBusy";
  }
  return "micError";
}

function configureRecognizer(recognizer) {
  if (!recognizer) return;
  try {
    if (typeof recognizer.setWords === "function") {
      recognizer.setWords(false);
    }
    if (typeof recognizer.setMaxAlternatives === "function") {
      recognizer.setMaxAlternatives(0);
    }
  } catch {
    // Ignore optional recognizer config errors
  }
}

async function checkModelExists(url) {
  try {
    const resp = await fetch(url, { method: "HEAD", cache: "no-store" });
    if (!resp.ok) return false;
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    // StaticFiles(html=True) fallback returns text/html for missing files
    if (ct.includes("text/html")) return false;
    const cl = Number(resp.headers.get("content-length") || "0");
    if (Number.isFinite(cl) && cl > 0 && cl < 1024) return false;
    return true;
  } catch {
    return false;
  }
}

async function ensureVoskModel(lang) {
  const safeLang = resolveWakeLang(lang, "en");
  const info = getWakeModelInfo(safeLang);

  if (cachedModel && cachedModel.lang === safeLang && cachedModel.model) {
    return cachedModel.model;
  }

  if (loadingPromise && loadingPromise.lang === safeLang) {
    return loadingPromise.promise;
  }

  // Terminate previous language model to free worker memory
  if (cachedModel && cachedModel.model) {
    try {
      cachedModel.model.terminate();
    } catch {
      // Ignore
    }
    cachedModel = null;
  }

  const promise = (async () => {
    const exists = await checkModelExists(info.url);
    if (!exists) {
      const err = new Error(`Wake model not found: ${info.file}`);
      err.code = "modelMissing";
      throw err;
    }

    const vosk = await import("vosk-browser");
    const createModel = vosk.createModel || vosk.default?.createModel;
    if (typeof createModel !== "function") {
      const err = new Error("vosk-browser createModel unavailable");
      err.code = "engineError";
      throw err;
    }

    // logLevel = -2 silences verbose Kaldi console spam
    const model = await createModel(info.url, -2);
    cachedModel = { lang: safeLang, url: info.url, model };
    return model;
  })();

  loadingPromise = { lang: safeLang, promise };
  try {
    return await promise;
  } finally {
    if (loadingPromise && loadingPromise.promise === promise) {
      loadingPromise = null;
    }
  }
}

function createPreferredAudioContext(AudioContextCtor) {
  // Prefer 16 kHz directly so the AudioWorklet can skip downsampling completely
  try {
    return new AudioContextCtor({ sampleRate: WAKE_TARGET_SAMPLE_RATE });
  } catch {
    return new AudioContextCtor();
  }
}

async function openWakeMicCapture({
  isLite = false,
  bypassGate = false,
  onAudio,
  onSpeechEnd,
}) {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    const err = new Error("Microphone unsupported");
    err.code = "micUnsupported";
    throw err;
  }

  const AudioContextCtor =
    typeof window !== "undefined" &&
    (window.AudioContext || window.webkitAudioContext);
  if (!AudioContextCtor) {
    const err = new Error("AudioContext unsupported");
    err.code = "audioUnsupported";
    throw err;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    const wrapped = new Error(err?.message || "Mic error");
    wrapped.code = mapMicErrorCode(err);
    throw wrapped;
  }

  const audioCtx = createPreferredAudioContext(AudioContextCtor);
  try {
    if (audioCtx.state === "suspended") {
      await audioCtx.resume();
    }
    if (!audioCtx.audioWorklet) {
      throw new Error("AudioWorklet unsupported");
    }
    await audioCtx.audioWorklet.addModule(WAKE_WORKLET_URL);
  } catch {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // Ignore
      }
    });
    audioCtx.close().catch(() => {});
    const wrapped = new Error("AudioWorklet unsupported");
    wrapped.code = "audioUnsupported";
    throw wrapped;
  }

  const sourceNode = audioCtx.createMediaStreamSource(stream);
  const workletNode = new AudioWorkletNode(audioCtx, "sentinel-wake-gate", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    processorOptions: {
      ...buildWakeGateConfig(isLite),
      bypassGate: Boolean(bypassGate),
    },
  });
  const sinkGain = audioCtx.createGain();
  sinkGain.gain.value = 0;

  sourceNode.connect(workletNode);
  workletNode.connect(sinkGain);
  sinkGain.connect(audioCtx.destination);

  workletNode.port.onmessage = (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === "audio" && data.samples) {
      onAudio?.(data.samples);
    } else if (data.type === "speech_end") {
      onSpeechEnd?.();
    }
  };

  return {
    setLite(nextLite) {
      try {
        workletNode.port.postMessage({
          type: "config",
          isLite: Boolean(nextLite),
        });
      } catch {
        // Ignore if port closed
      }
    },
    stop() {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch {
        // Ignore
      }
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore
      }
      try {
        sinkGain.disconnect();
      } catch {
        // Ignore
      }
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      });
      audioCtx.close().catch(() => {});
    },
  };
}

/**
 * Starts continuous local wake-word listening.
 * Continues running when document.hidden === true (Electron tray / background window),
 * while remaining near-zero CPU in silence via the in-worklet energy gate.
 */
export function createWakeListener({
  phrase,
  lang,
  isLite = false,
  onTrigger,
  onStatus,
  onError,
}) {
  let disposed = false;
  let currentLite = Boolean(isLite);
  let capture = null;
  let recognizer = null;

  const controller = createWakeController({
    phrase,
    lang,
    isLite: currentLite,
    onTrigger: (info) => {
      if (!disposed) {
        onTrigger?.(info);
      }
    },
  });

  async function start() {
    if (disposed) return;
    onStatus?.("loading");
    try {
      const model = await ensureVoskModel(controller.getLang());
      if (disposed) return;

      const grammarJson = JSON.stringify(controller.getGrammar());
      recognizer = new model.KaldiRecognizer(
        WAKE_TARGET_SAMPLE_RATE,
        grammarJson,
      );
      configureRecognizer(recognizer);

      recognizer.on("result", (msg) => {
        if (disposed) return;
        controller.handleRecognitionText(msg?.result?.text || "", {
          isPartial: false,
        });
      });
      recognizer.on("partialresult", (msg) => {
        if (disposed) return;
        controller.handleRecognitionText(msg?.result?.partial || "", {
          isPartial: true,
        });
      });
      controller.attachRecognizer(recognizer);

      capture = await openWakeMicCapture({
        isLite: currentLite,
        bypassGate: false,
        onAudio: (samples) => {
          if (disposed) return;
          controller.feedGatedAudio(samples, WAKE_TARGET_SAMPLE_RATE);
        },
        onSpeechEnd: () => {
          if (disposed) return;
          controller.flushSpeechEnd();
        },
      });

      if (disposed) {
        stop();
        return;
      }
      onStatus?.("listening");
    } catch (err) {
      if (disposed) return;
      onStatus?.("error");
      onError?.({ code: err?.code || "engineError", message: err?.message });
    }
  }

  function setLite(nextLite) {
    currentLite = Boolean(nextLite);
    controller.setLite(currentLite);
    capture?.setLite(currentLite);
  }

  function stop() {
    if (disposed) return;
    disposed = true;
    controller.setPaused(true);
    controller.detachRecognizer();
    if (capture) {
      capture.stop();
      capture = null;
    }
    if (recognizer) {
      try {
        recognizer.remove();
      } catch {
        // Ignore
      }
      recognizer = null;
    }
    onStatus?.("off");
  }

  return {
    start,
    stop,
    setLite,
  };
}

/**
 * Short microphone test session for the settings "Test" button.
 * Runs the real grammar recognizer to report which phrase/variant matched
 * ("Eşleşti: hey sentinal") alongside an optional free-vocabulary recognizer
 * so when nothing matches, "Duyduğum:" shows what the model actually heard
 * (helping the user add an effective custom wake phrase).
 */
export function createWakeTester({
  phrase,
  lang,
  durationMs = WAKE_TEST_DURATION_MS,
  onHeard,
  onMatched,
  onDone,
  onError,
}) {
  let disposed = false;
  let matched = false;
  let capture = null;
  let grammarRecognizer = null;
  let freeRecognizer = null;
  let timerId = null;
  let flushTimerId = null;
  let lastFreeHeard = "";
  let lastGrammarHeard = "";
  let lastEmittedHeard = "";
  let lastPartialEmitAt = -Infinity;

  const safeLang = resolveWakeLang(lang, "en");
  const normalizedPhrase = normalizeWakePhrase(phrase, safeLang);
  const grammar = buildWakeGrammar(normalizedPhrase, safeLang);

  function emitHeard(text, isPartial) {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return;
    const nowMs = Date.now();
    if (isPartial && nowMs - lastPartialEmitAt < WAKE_PARTIAL_THROTTLE_MS) {
      return;
    }
    if (trimmed === lastEmittedHeard) return;
    lastEmittedHeard = trimmed;
    if (isPartial) {
      lastPartialEmitAt = nowMs;
    }
    onHeard?.(trimmed);
  }

  function cleanup() {
    if (flushTimerId !== null) {
      clearTimeout(flushTimerId);
      flushTimerId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (capture) {
      capture.stop();
      capture = null;
    }
    if (grammarRecognizer) {
      try {
        grammarRecognizer.remove();
      } catch {
        // Ignore
      }
      grammarRecognizer = null;
    }
    if (freeRecognizer) {
      try {
        freeRecognizer.remove();
      } catch {
        // Ignore
      }
      freeRecognizer = null;
    }
  }

  function stop() {
    if (disposed) return;
    disposed = true;
    cleanup();
  }

  async function start() {
    if (disposed) return;
    try {
      const model = await ensureVoskModel(safeLang);
      if (disposed) return;

      grammarRecognizer = new model.KaldiRecognizer(
        WAKE_TARGET_SAMPLE_RATE,
        JSON.stringify(grammar),
      );
      configureRecognizer(grammarRecognizer);

      // Optional free-vocabulary recognizer so "Duyduğum:" displays actual recognized words
      // instead of only "[unk]" when a custom word is out-of-vocabulary.
      try {
        freeRecognizer = new model.KaldiRecognizer(WAKE_TARGET_SAMPLE_RATE);
        configureRecognizer(freeRecognizer);
      } catch {
        freeRecognizer = null;
      }

      const handleGrammarText = (rawText, isPartial) => {
        if (disposed || matched) return;
        const text = String(rawText ?? "").trim();
        if (!text) return;
        lastGrammarHeard = text;
        if (!lastFreeHeard) {
          emitHeard(text, isPartial);
        }
        const matchedPhrase = findMatchedWakePhrase(
          text,
          normalizedPhrase,
          safeLang,
        );
        if (matchedPhrase) {
          matched = true;
          const displayHeard = lastFreeHeard || text;
          onMatched?.({ heard: displayHeard, matchedPhrase });
          disposed = true;
          cleanup();
          onDone?.({ matched: true, heard: displayHeard, matchedPhrase });
        }
      };

      const handleFreeText = (rawText, isPartial) => {
        if (disposed || matched) return;
        const text = String(rawText ?? "").trim();
        if (!text) return;
        lastFreeHeard = text;
        emitHeard(text, isPartial);
      };

      grammarRecognizer.on("partialresult", (msg) =>
        handleGrammarText(msg?.result?.partial || "", true),
      );
      grammarRecognizer.on("result", (msg) =>
        handleGrammarText(msg?.result?.text || "", false),
      );

      if (freeRecognizer) {
        freeRecognizer.on("partialresult", (msg) =>
          handleFreeText(msg?.result?.partial || "", true),
        );
        freeRecognizer.on("result", (msg) =>
          handleFreeText(msg?.result?.text || "", false),
        );
      }

      capture = await openWakeMicCapture({
        bypassGate: true,
        onAudio: (samples) => {
          if (disposed) return;
          if (grammarRecognizer) {
            grammarRecognizer.acceptWaveformFloat(
              samples,
              WAKE_TARGET_SAMPLE_RATE,
            );
          }
          if (freeRecognizer) {
            freeRecognizer.acceptWaveformFloat(
              samples,
              WAKE_TARGET_SAMPLE_RATE,
            );
          }
        },
      });

      if (disposed) {
        cleanup();
        return;
      }

      // Flush final results shortly before timeout so trailing words appear in "Duyduğum:"
      if (durationMs > 500) {
        flushTimerId = setTimeout(() => {
          if (disposed || matched) return;
          try {
            grammarRecognizer?.retrieveFinalResult?.();
            freeRecognizer?.retrieveFinalResult?.();
          } catch {
            // Ignore
          }
        }, durationMs - 250);
      }

      timerId = setTimeout(() => {
        if (disposed) return;
        const finalHeard = lastFreeHeard || lastGrammarHeard;
        disposed = true;
        cleanup();
        onDone?.({ matched: false, heard: finalHeard });
      }, durationMs);
    } catch (err) {
      if (disposed) return;
      disposed = true;
      cleanup();
      onError?.({ code: err?.code || "engineError", message: err?.message });
    }
  }

  return { start, stop };
}
