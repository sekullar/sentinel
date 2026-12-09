import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n/index.jsx";
import { sharedMotionClock } from "../lib/motionClock.js";
import {
  applyToolStatusUpdate,
  applyTranscriptUpdate,
  clamp01,
  CONFIRM_TIMEOUT_MS,
  MAX_TRANSCRIPT_ENTRIES,
  normalizeVoiceLanguage,
  VALID_VOICE_STATES,
} from "../lib/voiceProtocol.js";
import { WAKE_NO_SPEECH_TIMEOUT_MS } from "../lib/wakeConfig.js";
import {
  WAKE_BRIDGE_PHASES,
  WAKE_BRIDGE_SUBPHASES,
  createWakeBridgeState,
  isVoiceLogicallyOpen,
  isWakeBridgeActive,
  transitionWakeBridge,
} from "../lib/wakeBridgeMachine.js";

const DEMO_IDLE_MS = 1500;
const DEMO_LISTENING_MS = 3000;
const DEMO_THINKING_MS = 2000;
const DEMO_SPEAKING_MS = 3500;

function hasVoiceDemoQuery() {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("voicedemo") === "1";
  } catch {
    return false;
  }
}

function prefersReducedMotion() {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
}

function resolveVoiceErrorMessage(err, t) {
  if (!err) return "";
  if (err.code === "server" && err.message) {
    return String(err.message);
  }
  switch (err.code) {
    case "micDenied":
      return t("voice.errorMicDenied");
    case "micNotFound":
      return t("voice.errorMicNotFound");
    case "micBusy":
      return t("voice.errorMicBusy");
    case "micUnsupported":
      return t("voice.errorMicUnsupported");
    case "audioUnsupported":
      return t("voice.errorAudioUnsupported");
    case "wsDisconnected":
      return t("voice.errorDisconnected");
    default:
      return err.message ? String(err.message) : t("voice.errorMicGeneric");
  }
}

export function useVoiceBridge({
  introDone = true,
  isLite = false,
  isPaused = false,
  voiceLanguage = "auto",
  onOpen = null,
  onWakeTimeout = null,
} = {}) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;

  const isLiteRef = useRef(isLite);
  isLiteRef.current = isLite;

  const isPausedRef = useRef(isPaused);
  isPausedRef.current = isPaused;

  const voiceLanguageRef = useRef(normalizeVoiceLanguage(voiceLanguage));
  voiceLanguageRef.current = normalizeVoiceLanguage(voiceLanguage);

  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  const onWakeTimeoutRef = useRef(onWakeTimeout);
  onWakeTimeoutRef.current = onWakeTimeout;

  const [bridgeState, setBridgeState] = useState(createWakeBridgeState);
  const bridgeStateRef = useRef(bridgeState);
  bridgeStateRef.current = bridgeState;

  const isOpen = isVoiceLogicallyOpen(bridgeState);
  const isBridgeActive = isWakeBridgeActive(bridgeState);

  const [isMinimized, setIsMinimized] = useState(false);
  const [sessionMode, setSessionMode] = useState("manual"); // "manual" | "demo" | "live"
  const [sessionNonce, setSessionNonce] = useState(0);
  const [voiceState, setVoiceState] = useState("idle");
  const [transcriptEntries, setTranscriptEntries] = useState([]);
  const [muted, setMuted] = useState(false);
  const [voiceError, setVoiceError] = useState(null); // { code, message? }
  const [pendingConfirm, setPendingConfirm] = useState(null); // { id, text, expiresAt }
  const [activeTools, setActiveTools] = useState([]); // running direct/agent tool names

  // Zero-render audio level pipeline:
  // - VoiceDial reads levelRef.current directly in canvas (zero DOM write / zero style recalc)
  // - VoiceDock leaf level ring (.voice-dock__dial-level, inherits: false) receives throttled DOM updates only when mounted
  const levelRef = useRef(0);
  const lastDockDomLevelRef = useRef(-1);
  const levelTargetsRef = useRef({ dock: null });
  const autoDemoStartedRef = useRef(false);
  const isOpenRef = useRef(false);
  isOpenRef.current = isOpen;
  const isMinimizedRef = useRef(false);
  isMinimizedRef.current = isMinimized;
  const sessionModeRef = useRef("manual");
  sessionModeRef.current = sessionMode;
  const voiceStateRef = useRef("idle");
  voiceStateRef.current = voiceState;
  const mutedRef = useRef(false);
  mutedRef.current = muted;
  const entryIdRef = useRef(0);
  const clientRef = useRef(null);
  const confirmTimerRef = useRef(null);
  const wakeTimeoutTimerRef = useRef(null);
  const wakeTriggeredRef = useRef(false);
  const pendingWakeLiveRef = useRef(false);
  const pendingConfirmRef = useRef(null);
  pendingConfirmRef.current = pendingConfirm;

  const getMotionFlags = useCallback(
    () => ({
      isLite: isLiteRef.current,
      reducedMotion: prefersReducedMotion(),
      isPaused:
        isPausedRef.current ||
        (typeof document !== "undefined" && Boolean(document.hidden)),
    }),
    [],
  );

  const dispatchBridge = useCallback(
    (event) => {
      const fullEvent = { ...getMotionFlags(), ...event };
      const computed = transitionWakeBridge(bridgeStateRef.current, fullEvent);
      bridgeStateRef.current = computed;
      setBridgeState((prev) => transitionWakeBridge(prev, fullEvent));
      return computed;
    },
    [getMotionFlags],
  );

  const clearWakeTimeout = useCallback(() => {
    wakeTriggeredRef.current = false;
    if (wakeTimeoutTimerRef.current !== null) {
      clearTimeout(wakeTimeoutTimerRef.current);
      wakeTimeoutTimerRef.current = null;
    }
  }, []);

  const applyLevelToDom = useCallback((clamped) => {
    const { dock } = levelTargetsRef.current;
    if (!dock || isLiteRef.current || prefersReducedMotion()) return;
    if (
      clamped > 0 &&
      Math.abs(clamped - lastDockDomLevelRef.current) < 0.012
    ) {
      return;
    }
    lastDockDomLevelRef.current = clamped;
    dock.style.setProperty("--voice-level", clamped.toFixed(3));
  }, []);

  const setLevel = useCallback(
    (rawLevel) => {
      const num = Number(rawLevel);
      if (!Number.isFinite(num)) return;
      const clamped = clamp01(num);
      levelRef.current = clamped;
      applyLevelToDom(clamped);
    },
    [applyLevelToDom],
  );

  const registerDockLevelTarget = useCallback((node) => {
    levelTargetsRef.current.dock = node || null;
    lastDockDomLevelRef.current = -1;
    if (node && !isLiteRef.current && !prefersReducedMotion()) {
      const clamped = levelRef.current;
      lastDockDomLevelRef.current = clamped;
      node.style.setProperty("--voice-level", clamped.toFixed(3));
    }
  }, []);

  const setTools = useCallback((tools) => {
    if (!Array.isArray(tools)) {
      setActiveTools([]);
      return;
    }
    const clean = tools
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
    setActiveTools(Array.from(new Set(clean)));
  }, []);

  const setState = useCallback((nextState) => {
    if (typeof nextState !== "string" || !VALID_VOICE_STATES.has(nextState)) {
      return;
    }
    setVoiceState(nextState);
  }, []);

  const setTranscript = useCallback((text, options = {}) => {
    const defaultRole =
      voiceStateRef.current === "speaking" ? "assistant" : "user";
    setTranscriptEntries((prev) =>
      applyTranscriptUpdate(prev, text, options, {
        defaultRole,
        nextId: () => {
          entryIdRef.current += 1;
          return entryIdRef.current;
        },
        maxEntries: MAX_TRANSCRIPT_ENTRIES,
      }),
    );
  }, []);

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  }, []);

  const replyConfirm = useCallback(
    (id, ok) => {
      clearConfirmTimer();
      setPendingConfirm((prev) => (prev && prev.id === id ? null : prev));
      clientRef.current?.sendConfirmReply(id, Boolean(ok));
    },
    [clearConfirmTimer],
  );

  const enqueueConfirm = useCallback(
    ({ id, text }) => {
      // If a previous confirmation was somehow pending, reject it cleanly first
      if (pendingConfirmRef.current && pendingConfirmRef.current.id !== id) {
        clientRef.current?.sendConfirmReply(pendingConfirmRef.current.id, false);
      }
      clearConfirmTimer();
      const expiresAt = Date.now() + CONFIRM_TIMEOUT_MS;
      setPendingConfirm({ id, text, expiresAt });
      confirmTimerRef.current = setTimeout(() => {
        confirmTimerRef.current = null;
        setPendingConfirm((prev) => (prev && prev.id === id ? null : prev));
        clientRef.current?.sendConfirmReply(id, false);
      }, CONFIRM_TIMEOUT_MS);
    },
    [clearConfirmTimer],
  );

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      mutedRef.current = next;
      if (next && voiceStateRef.current === "listening") {
        setLevel(0);
      }
      return next;
    });
  }, [setLevel]);

  const minimize = useCallback(() => {
    if (!isOpenRef.current) return;
    setIsMinimized(true);
  }, []);

  const expand = useCallback(() => {
    if (!isOpenRef.current) return;
    setIsMinimized(false);
    onOpenRef.current?.();
  }, []);

  const prepareWakeSessionMount = useCallback(
    (live) => {
      clearWakeTimeout();
      wakeTriggeredRef.current = true;
      setVoiceError(null);
      setPendingConfirm(null);
      setActiveTools([]);
      setIsMinimized(false);
      setSessionMode(live ? "live" : "manual");
      if (live) {
        setVoiceState("idle");
        setTranscriptEntries([]);
        setSessionNonce((n) => n + 1);
      } else {
        setVoiceState("listening");
      }
      onOpenRef.current?.();
    },
    [clearWakeTimeout],
  );

  const triggerWake = useCallback(
    (options = {}) => {
      const live = Boolean(options && options.live);
      const prev = bridgeStateRef.current;
      // Back-to-back wake while already waking or open is a clean no-op
      if (
        prev.phase === WAKE_BRIDGE_PHASES.WAKING ||
        prev.phase === WAKE_BRIDGE_PHASES.OPEN
      ) {
        return prev;
      }

      pendingWakeLiveRef.current = live;
      const next = dispatchBridge({ type: "WAKE_DETECTED" });
      if (next.panelMounted) {
        // Lite / reduced-motion / paused skips waking:turn and mounts panel immediately
        prepareWakeSessionMount(live);
      }
      return next;
    },
    [dispatchBridge, prepareWakeSessionMount],
  );

  const open = useCallback(
    (options = {}) => {
      const live = Boolean(options && options.live);
      const fromWake = Boolean(options && options.source === "wake");
      if (fromWake) {
        triggerWake({ live });
        return;
      }
      if (isOpenRef.current) {
        if (
          (live && sessionModeRef.current === "live") ||
          (!live && sessionModeRef.current !== "live")
        ) {
          setIsMinimized(false);
          onOpenRef.current?.();
          return;
        }
      }
      clearWakeTimeout();
      pendingWakeLiveRef.current = false;
      setVoiceError(null);
      setPendingConfirm(null);
      setActiveTools([]);
      setIsMinimized(false);
      setSessionMode(live ? "live" : "manual");
      if (live) {
        setVoiceState("idle");
        setTranscriptEntries([]);
        setSessionNonce((n) => n + 1);
      }
      dispatchBridge({ type: "MANUAL_OPEN", demo: false });
      onOpenRef.current?.();
    },
    [clearWakeTimeout, dispatchBridge, triggerWake],
  );

  const openLive = useCallback(
    (options = {}) => {
      if (isOpenRef.current && isMinimizedRef.current) {
        setIsMinimized(false);
        onOpenRef.current?.();
        return;
      }
      open({ ...options, live: true });
    },
    [open],
  );

  const retryLive = useCallback(() => {
    clearWakeTimeout();
    setVoiceError(null);
    setPendingConfirm(null);
    setActiveTools([]);
    setVoiceState("idle");
    setSessionMode("live");
    setSessionNonce((n) => n + 1);
  }, [clearWakeTimeout]);

  const close = useCallback(
    (options = {}) => {
      const wasMinimized = isMinimizedRef.current;
      const isTimeout = options?.reason === "timeout";
      const immediate = Boolean(options?.immediate);

      clearWakeTimeout();
      clearConfirmTimer();
      pendingWakeLiveRef.current = false;
      if (pendingConfirmRef.current) {
        clientRef.current?.sendConfirmReply(pendingConfirmRef.current.id, false);
        setPendingConfirm(null);
      }
      if (clientRef.current) {
        clientRef.current.stop();
        clientRef.current = null;
      }
      setSessionMode("manual");
      setIsMinimized(false);
      setMuted(false);
      mutedRef.current = false;
      setVoiceError(null);
      setActiveTools([]);
      setVoiceState("idle");
      setTranscriptEntries([]);
      setLevel(0);

      dispatchBridge({
        type: isTimeout ? "WAKE_TIMEOUT" : "CLOSE",
        view: wasMinimized ? "dock" : "panel",
        immediate,
      });
    },
    [clearConfirmTimer, clearWakeTimeout, dispatchBridge, setLevel],
  );

  const triggerWakeTimeout = useCallback(() => {
    const prev = bridgeStateRef.current;
    if (
      prev.phase === WAKE_BRIDGE_PHASES.IDLE ||
      prev.phase === WAKE_BRIDGE_PHASES.CLOSING
    ) {
      return;
    }
    close({ reason: "timeout" });
    onWakeTimeoutRef.current?.();
  }, [close]);

  // Timed state-machine progression (TURN_DONE / BRIDGE_DONE / CLOSE_DONE).
  // Uses plain setTimeout in normal mode (zero extra rAF) and sharedMotionClock in manual capture mode.
  useEffect(() => {
    const durationMs = bridgeState.phaseDurationMs;
    if (!(durationMs > 0)) return undefined;

    const targetSeq = bridgeState.seq;
    let doneType = null;
    if (
      bridgeState.phase === WAKE_BRIDGE_PHASES.WAKING &&
      bridgeState.subphase === WAKE_BRIDGE_SUBPHASES.TURN
    ) {
      doneType = "TURN_DONE";
    } else if (
      bridgeState.phase === WAKE_BRIDGE_PHASES.WAKING &&
      bridgeState.subphase === WAKE_BRIDGE_SUBPHASES.BRIDGE
    ) {
      doneType = "BRIDGE_DONE";
    } else if (bridgeState.phase === WAKE_BRIDGE_PHASES.CLOSING) {
      doneType = "CLOSE_DONE";
    }
    if (!doneType) return undefined;

    let fired = false;
    const completePhase = () => {
      if (fired) return;
      fired = true;
      const next = dispatchBridge({ type: doneType, seq: targetSeq });
      if (
        doneType === "TURN_DONE" &&
        next.seq !== targetSeq &&
        next.panelMounted
      ) {
        prepareWakeSessionMount(pendingWakeLiveRef.current);
      }
    };

    if (sharedMotionClock.isManual()) {
      let elapsedMs = 0;
      const unsub = sharedMotionClock.subscribe(({ dtMs }) => {
        if (fired) return;
        elapsedMs += dtMs;
        if (elapsedMs >= durationMs - 0.5) {
          completePhase();
        }
      });
      return unsub;
    }

    const timer = window.setTimeout(completePhase, durationMs);
    return () => window.clearTimeout(timer);
  }, [
    bridgeState.phase,
    bridgeState.subphase,
    bridgeState.phaseDurationMs,
    bridgeState.seq,
    dispatchBridge,
    prepareWakeSessionMount,
  ]);

  // Expose public contract: window.SentinelVoiceUI
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const api = {
      open,
      close,
      minimize,
      expand,
      setState,
      setLevel,
      setTranscript,
      setTools,
      triggerWake,
      triggerWakeTimeout,
      getBridgeState: () => bridgeStateRef.current,
    };

    window.SentinelVoiceUI = api;
    return () => {
      if (window.SentinelVoiceUI === api) {
        delete window.SentinelVoiceUI;
      }
    };
  }, [
    open,
    close,
    minimize,
    expand,
    setState,
    setLevel,
    setTranscript,
    setTools,
    triggerWake,
    triggerWakeTimeout,
  ]);

  // Real voice client lifecycle (lazy-loaded ONLY when voice panel opens in live mode)
  useEffect(() => {
    if (!isOpen || sessionMode !== "live") return undefined;

    let cancelled = false;

    import("../lib/voiceClient.js")
      .then(({ createVoiceClient }) => {
        if (cancelled) return;

        const ui = () =>
          typeof window !== "undefined" ? window.SentinelVoiceUI : null;

        const armWakeTimeout = () => {
          if (!wakeTriggeredRef.current || wakeTimeoutTimerRef.current !== null) {
            return;
          }
          wakeTimeoutTimerRef.current = setTimeout(() => {
            wakeTimeoutTimerRef.current = null;
            if (!cancelled && wakeTriggeredRef.current) {
              wakeTriggeredRef.current = false;
              close({ reason: "timeout" });
              onWakeTimeoutRef.current?.();
            }
          }, WAKE_NO_SPEECH_TIMEOUT_MS);
        };

        const client = createVoiceClient({
          language: voiceLanguageRef.current,
          onState: (next) => {
            if (cancelled) return;
            if (next === "listening") {
              armWakeTimeout();
            } else if (next === "thinking" || next === "speaking") {
              clearWakeTimeout();
            }
            const bridge = ui();
            if (bridge && typeof bridge.setState === "function") {
              bridge.setState(next);
            } else {
              setState(next);
            }
          },
          onLevel: (v) => {
            if (cancelled) return;
            const bridge = ui();
            if (bridge && typeof bridge.setLevel === "function") {
              bridge.setLevel(v);
            } else {
              setLevel(v);
            }
          },
          onTranscript: (text, opts) => {
            if (cancelled) return;
            if (text && String(text).trim()) {
              clearWakeTimeout();
            }
            const bridge = ui();
            if (bridge && typeof bridge.setTranscript === "function") {
              bridge.setTranscript(text, opts);
            } else {
              setTranscript(text, opts);
            }
          },
          onMicActivity: () => {
            if (!cancelled && wakeTriggeredRef.current) {
              clearWakeTimeout();
            }
          },
          onConfirm: (payload) => {
            if (cancelled) return;
            clearWakeTimeout();
            enqueueConfirm(payload);
          },
          onTool: (payload) => {
            if (cancelled) return;
            clearWakeTimeout();
            setActiveTools((prev) => applyToolStatusUpdate(prev, payload));
          },
          onCloseRequest: () => {
            if (cancelled) return;
            close();
          },
          onError: (err) => {
            if (cancelled) return;
            clearWakeTimeout();
            setVoiceError(err);
          },
          onDisconnect: () => {
            if (cancelled) return;
            clearWakeTimeout();
            clearConfirmTimer();
            setPendingConfirm(null);
            setActiveTools([]);
            setVoiceState("idle");
            setVoiceError({ code: "wsDisconnected" });
          },
          isMuted: () => mutedRef.current,
        });

        clientRef.current = client;
        client.start();
      })
      .catch(() => {
        if (!cancelled) {
          setVoiceError({ code: "audioUnsupported" });
        }
      });

    return () => {
      cancelled = true;
      clearWakeTimeout();
      clearConfirmTimer();
      if (pendingConfirmRef.current && clientRef.current) {
        clientRef.current.sendConfirmReply(pendingConfirmRef.current.id, false);
      }
      setPendingConfirm(null);
      setActiveTools([]);
      if (clientRef.current) {
        clientRef.current.stop();
        clientRef.current = null;
      }
    };
  }, [
    isOpen,
    sessionMode,
    sessionNonce,
    close,
    setState,
    setLevel,
    setTranscript,
    enqueueConfirm,
    clearConfirmTimer,
    clearWakeTimeout,
  ]);

  // Auto-open demo loop once intro completes when ?voicedemo=1 is present
  useEffect(() => {
    if (!introDone || isPaused || autoDemoStartedRef.current) return;
    if (!hasVoiceDemoQuery()) return;
    if (typeof document !== "undefined" && document.hidden) return;

    autoDemoStartedRef.current = true;
    setSessionMode("demo");
    dispatchBridge({ type: "MANUAL_OPEN", demo: true });
    onOpenRef.current?.();
  }, [introDone, isPaused, dispatchBridge]);

  const demoActive = sessionMode === "demo" && isOpen;

  // ?voicedemo=1 state machine (runs only when real voice client is not active;
  // under ?clock=manual, opens panel cleanly without background timers for deterministic capture)
  useEffect(() => {
    if (!demoActive) return undefined;
    if (sharedMotionClock.isManual()) {
      return undefined;
    }
    if (isPaused || (typeof document !== "undefined" && document.hidden)) {
      setSessionMode("manual");
      setLevel(0);
      return undefined;
    }

    let stopped = false;
    const timers = new Set();
    let waveTimerId = null;

    function stopWave() {
      if (waveTimerId !== null) {
        clearInterval(waveTimerId);
        waveTimerId = null;
      }
    }

    function clearAllTimers() {
      timers.forEach((id) => clearTimeout(id));
      timers.clear();
    }

    function schedule(fn, delayMs) {
      const id = setTimeout(() => {
        timers.delete(id);
        if (!stopped) fn();
      }, delayMs);
      timers.add(id);
      return id;
    }

    function startSyntheticWave(mode) {
      stopWave();
      if (isLiteRef.current || prefersReducedMotion()) {
        setLevel(mode === "speaking" ? 0.5 : 0.42);
        return;
      }

      const startTime = performance.now();
      // 30Hz interval (single-rAF rule: voice panel owns at most one rAF loop in VoiceDial)
      const sampleTick = () => {
        if (stopped) return;
        const elapsed = performance.now() - startTime;
        let sample;
        if (mode === "listening") {
          sample =
            0.22 +
            0.34 * (0.5 + 0.5 * Math.sin(elapsed * 0.0075)) +
            0.26 * (0.5 + 0.5 * Math.sin(elapsed * 0.0185 + 1.2)) +
            0.12 * (0.5 + 0.5 * Math.sin(elapsed * 0.031 + 0.4));
        } else {
          const cadence = 0.5 + 0.5 * Math.sin(elapsed * 0.0052);
          const pulse = 0.5 + 0.5 * Math.sin(elapsed * 0.017 + 0.7);
          const overtone = 0.5 + 0.5 * Math.sin(elapsed * 0.029);
          sample = 0.14 + cadence * (0.48 * pulse + 0.32 * overtone);
        }
        setLevel(sample);
      };

      sampleTick();
      waveTimerId = setInterval(sampleTick, 33);
    }

    function runCycle() {
      if (stopped) return;

      // 1. idle (1.5s)
      stopWave();
      setLevel(0);
      setState("idle");
      setTranscript("", { final: false, clear: true });

      // 2. listening (3.0s) + streaming interim transcript
      schedule(() => {
        setState("listening");
        setTranscript(tRef.current("voice.demoInterim1"), {
          final: false,
          role: "user",
        });
        startSyntheticWave("listening");

        schedule(() => {
          setTranscript(tRef.current("voice.demoInterim2"), {
            final: false,
            role: "user",
          });
        }, 950);

        schedule(() => {
          setTranscript(tRef.current("voice.demoInterim3"), {
            final: false,
            role: "user",
          });
        }, 1900);

        // 3. thinking (2.0s) + final transcript
        schedule(() => {
          stopWave();
          setLevel(0);
          setState("thinking");
          setTranscript(tRef.current("voice.demoFinal"), {
            final: true,
            role: "user",
          });

          // 4. speaking (3.5s) + sample response + rhythmic level
          schedule(() => {
            setState("speaking");
            setTranscript(tRef.current("voice.demoResponse"), {
              final: true,
              role: "assistant",
            });
            startSyntheticWave("speaking");

            schedule(runCycle, DEMO_SPEAKING_MS);
          }, DEMO_THINKING_MS);
        }, DEMO_LISTENING_MS);
      }, DEMO_IDLE_MS);
    }

    function handleVisibilityChange() {
      if (document.hidden) {
        stopped = true;
        stopWave();
        clearAllTimers();
        setLevel(0);
        setSessionMode("manual");
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    runCycle();

    return () => {
      stopped = true;
      stopWave();
      clearAllTimers();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      setLevel(0);
    };
  }, [demoActive, isPaused, setLevel, setState, setTranscript]);

  const errorMessage = voiceError ? resolveVoiceErrorMessage(voiceError, t) : null;

  return {
    bridgeState,
    isOpen,
    isBridgeActive,
    isMinimized,
    voiceState,
    transcriptEntries,
    levelRef,
    muted,
    toggleMute,
    demoActive,
    errorMessage,
    canRetry: sessionMode === "live" && Boolean(voiceError),
    pendingConfirm,
    activeTools,
    open,
    openLive,
    triggerWake,
    triggerWakeTimeout,
    minimize,
    expand,
    retryLive,
    replyConfirm,
    close,
    setState,
    setLevel,
    setTranscript,
    setTools,
    registerDockLevelTarget,
  };
}
