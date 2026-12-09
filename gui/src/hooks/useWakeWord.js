import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isWakeLang,
  normalizeWakePhrase,
  parseWakePhrases,
  resolveWakeLang,
  WAKE_DEFAULT_PHRASE,
  WAKE_STORAGE_KEYS,
} from "../lib/wakeConfig.js";

function readStorage(key) {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota/private mode errors
  }
}

const INITIAL_TEST_STATE = {
  running: false,
  heard: "",
  matched: false,
  matchedPhrase: "",
  finishedNoMatch: false,
  errorCode: null,
};

export function useWakeWord({
  locale = "tr",
  isLite = false,
  voiceOpen = false,
  connected = false,
  onTrigger = null,
  onStartError = null,
} = {}) {
  const [enabled, setEnabledState] = useState(
    () => readStorage(WAKE_STORAGE_KEYS.enabled) === "on",
  );

  // If user never picked a wake language, follow UI locale; once picked, persist it.
  const [explicitLang, setExplicitLang] = useState(() => {
    const stored = readStorage(WAKE_STORAGE_KEYS.lang);
    return isWakeLang(stored) ? stored : null;
  });
  const lang = resolveWakeLang(explicitLang, locale);

  const [phrase, setPhraseState] = useState(() => {
    const stored = readStorage(WAKE_STORAGE_KEYS.phrase);
    if (!stored) return WAKE_DEFAULT_PHRASE;
    return normalizeWakePhrase(stored, lang);
  });

  const phrases = useMemo(() => parseWakePhrases(phrase, lang), [phrase, lang]);

  const [status, setStatus] = useState("off"); // "off" | "loading" | "listening" | "paused" | "error"
  const [errorCode, setErrorCode] = useState(null);
  const [flashing, setFlashing] = useState(false);
  const [testState, setTestState] = useState(INITIAL_TEST_STATE);

  const listenerRef = useRef(null);
  const testerRef = useRef(null);
  const flashTimerRef = useRef(null);
  const lastTestHeardRef = useRef("");
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;
  const onStartErrorRef = useRef(onStartError);
  onStartErrorRef.current = onStartError;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const isLiteRef = useRef(isLite);
  isLiteRef.current = isLite;

  const setEnabled = useCallback((nextOn) => {
    const bool = Boolean(nextOn);
    setEnabledState(bool);
    writeStorage(WAKE_STORAGE_KEYS.enabled, bool ? "on" : "off");
    setErrorCode(null);
    if (!bool) {
      setStatus("off");
    }
  }, []);

  const setPhrase = useCallback(
    (rawPhrase) => {
      const normalized = normalizeWakePhrase(rawPhrase, lang);
      setPhraseState(normalized);
      writeStorage(WAKE_STORAGE_KEYS.phrase, normalized);
      setTestState(INITIAL_TEST_STATE);
      return normalized;
    },
    [lang],
  );

  const setLang = useCallback(
    (nextLang) => {
      const safe = resolveWakeLang(nextLang, locale);
      setExplicitLang(safe);
      writeStorage(WAKE_STORAGE_KEYS.lang, safe);
      setErrorCode(null);
      setTestState(INITIAL_TEST_STATE);
    },
    [locale],
  );

  const triggerFlash = useCallback(() => {
    setFlashing(true);
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setFlashing(false);
    }, 950);
  }, []);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current);
      }
      if (testerRef.current) {
        testerRef.current.stop();
        testerRef.current = null;
      }
    };
  }, []);

  // Update Lite threshold dynamically in controller + worklet without restarting mic/model
  useEffect(() => {
    listenerRef.current?.setLite?.(isLite);
  }, [isLite]);

  // Continuous local wake listener lifecycle (lazy-loaded ONLY when enabled).
  // Never calls setState on audio frames or partial results — only on status, trigger, or error.
  useEffect(() => {
    if (!enabled) {
      setStatus((prev) => (prev === "error" ? prev : "off"));
      return undefined;
    }

    // Pause and release mic while Live voice session or Settings tester is active
    if (voiceOpen || testState.running) {
      setStatus("paused");
      return undefined;
    }

    let cancelled = false;
    setErrorCode(null);
    setStatus("loading");

    function handleListenerError(err) {
      if (cancelled) return;
      const code = err?.code || "engineError";
      setErrorCode(code);
      setStatus("error");
      setEnabledState(false);
      writeStorage(WAKE_STORAGE_KEYS.enabled, "off");
      onStartErrorRef.current?.(code);
    }

    import("../lib/wakeService.js")
      .then(({ createWakeListener }) => {
        if (cancelled) return;
        const listener = createWakeListener({
          phrase,
          lang,
          isLite: isLiteRef.current,
          onTrigger: (info) => {
            if (cancelled) return;
            triggerFlash();
            if (connectedRef.current) {
              onTriggerRef.current?.(info);
            }
          },
          onStatus: (nextStatus) => {
            if (!cancelled) setStatus(nextStatus);
          },
          onError: handleListenerError,
        });
        listenerRef.current = listener;
        listener.start();
      })
      .catch(() => {
        handleListenerError({ code: "engineError" });
      });

    return () => {
      cancelled = true;
      if (listenerRef.current) {
        listenerRef.current.stop();
        listenerRef.current = null;
      }
    };
  }, [enabled, voiceOpen, testState.running, phrase, lang, triggerFlash]);

  const stopTest = useCallback(() => {
    if (testerRef.current) {
      testerRef.current.stop();
      testerRef.current = null;
    }
    setTestState((prev) => (prev.running ? { ...prev, running: false } : prev));
  }, []);

  const startTest = useCallback(
    (overridePhrase) => {
      if (testerRef.current) {
        testerRef.current.stop();
        testerRef.current = null;
      }
      const targetPhrase = normalizeWakePhrase(
        overridePhrase !== undefined ? overridePhrase : phrase,
        lang,
      );
      if (overridePhrase !== undefined && targetPhrase !== phrase) {
        setPhraseState(targetPhrase);
        writeStorage(WAKE_STORAGE_KEYS.phrase, targetPhrase);
      }

      lastTestHeardRef.current = "";
      setTestState({
        running: true,
        heard: "",
        matched: false,
        matchedPhrase: "",
        finishedNoMatch: false,
        errorCode: null,
      });

      import("../lib/wakeService.js")
        .then(({ createWakeTester }) => {
          const tester = createWakeTester({
            phrase: targetPhrase,
            lang,
            onHeard: (text) => {
              if (text === lastTestHeardRef.current) return;
              lastTestHeardRef.current = text;
              setTestState((prev) => ({ ...prev, heard: text }));
            },
            onMatched: ({ heard, matchedPhrase }) => {
              triggerFlash();
              lastTestHeardRef.current = heard || matchedPhrase || "";
              setTestState({
                running: false,
                heard: heard || matchedPhrase || "",
                matched: true,
                matchedPhrase: matchedPhrase || heard || "",
                finishedNoMatch: false,
                errorCode: null,
              });
            },
            onDone: ({ matched, heard }) => {
              testerRef.current = null;
              if (!matched) {
                const finalHeard = heard || lastTestHeardRef.current || "";
                setTestState((prev) => ({
                  ...prev,
                  running: false,
                  heard: finalHeard,
                  matched: false,
                  matchedPhrase: "",
                  finishedNoMatch: true,
                }));
              }
            },
            onError: (err) => {
              testerRef.current = null;
              setTestState({
                running: false,
                heard: "",
                matched: false,
                matchedPhrase: "",
                finishedNoMatch: false,
                errorCode: err?.code || "engineError",
              });
            },
          });
          testerRef.current = tester;
          tester.start();
        })
        .catch(() => {
          setTestState({
            running: false,
            heard: "",
            matched: false,
            matchedPhrase: "",
            finishedNoMatch: false,
            errorCode: "engineError",
          });
        });
    },
    [phrase, lang, triggerFlash],
  );

  return {
    enabled,
    setEnabled,
    phrase,
    phrases,
    setPhrase,
    lang,
    setLang,
    status,
    errorCode,
    flashing,
    testState,
    startTest,
    stopTest,
  };
}
