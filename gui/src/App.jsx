import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import ChatPanel from "./components/ChatPanel.jsx";
import Emblem from "./components/Emblem.jsx";
import Header from "./components/Header.jsx";
import IntroSequence, {
  markIntroSeen,
  shouldPlayIntro,
} from "./components/IntroSequence.jsx";
import LogsSection from "./components/LogsSection.jsx";
import PluginKeysSection from "./components/PluginKeysSection.jsx";
import PluginsSection from "./components/PluginsSection.jsx";
import RailDrawer from "./components/RailDrawer.jsx";
import StatusPanel from "./components/StatusPanel.jsx";
import VoiceDock from "./components/VoiceDock.jsx";
import { useExitPhase } from "./hooks/useExitPhase.js";
import { useLocalStorage } from "./hooks/useLocalStorage.js";
import { useLlmConfig } from "./hooks/useLlmConfig.js";
import { usePerformanceMode } from "./hooks/usePerformanceMode.js";
import { useVoiceBridge } from "./hooks/useVoiceBridge.js";
import { useWakeWord } from "./hooks/useWakeWord.js";
import { useWebSocket } from "./hooks/useWebSocket.js";
import { I18nProvider, SUPPORTED_LOCALES, useT } from "./i18n/index.jsx";
import {
  computeThemeIrisGeometry,
  isValidThemeMode,
  resolveEffectiveTheme,
  shouldUseThemeIris,
} from "./lib/headerHelpers.js";
import {
  EASE,
  flip,
  isRectUsable,
  prefersReducedMotion,
} from "./lib/motion.js";
import { createDesktopWakeBridge } from "./lib/shortcut.js";
import {
  VALID_VOICE_LANGUAGES,
  VOICE_LANGUAGE_STORAGE_KEY,
} from "./lib/voiceProtocol.js";
import {
  WAKE_BRIDGE_PHASES,
  WAKE_BRIDGE_SUBPHASES,
  createWakeBridgeState,
} from "./lib/wakeBridgeMachine.js";

function resolveWakeErrorMessage(code, t) {
  switch (code) {
    case "modelMissing":
      return t("wake.errorModelMissing");
    case "micDenied":
      return t("wake.errorMicDenied");
    case "micNotFound":
      return t("wake.errorMicNotFound");
    case "micBusy":
      return t("wake.errorMicBusy");
    default:
      return t("wake.errorGeneric");
  }
}

const VoicePanel = lazy(() => import("./components/VoicePanel.jsx"));

const VOICE_TRANSITION_MS = 300;
const WAKE_TOAST_EXIT_MS = 180;
const isLocale = (value) => SUPPORTED_LOCALES.includes(value);
const isVoiceLanguage = (value) => VALID_VOICE_LANGUAGES.has(value);

function VoiceBridgeLayer({
  introDone,
  isLite,
  isPaused,
  voiceLanguage,
  chatActiveTools = [],
  onVoiceOpen,
  onVoiceOpenChange,
  onBridgeStateChange,
  onWakeTimeout,
  openRef,
  wakeRef,
}) {
  const voice = useVoiceBridge({
    introDone,
    isLite,
    isPaused,
    voiceLanguage,
    onOpen: onVoiceOpen,
    onWakeTimeout,
  });

  const bridge = voice.bridgeState;

  useEffect(() => {
    onVoiceOpenChange?.(voice.isBridgeActive);
  }, [voice.isBridgeActive, onVoiceOpenChange]);

  useEffect(() => {
    onBridgeStateChange?.(bridge);
  }, [bridge, onBridgeStateChange]);

  const [exitingView, setExitingView] = useState(null); // null | "panel" | "dock"
  const [dockFlight, setDockFlight] = useState(null); // null | "to-dock" | "to-panel"
  const [prevVoiceNav, setPrevVoiceNav] = useState({
    isOpen: voice.isOpen,
    isMinimized: voice.isMinimized,
  });
  const dockFlyRef = useRef(null);
  const closeSnapshotRef = useRef({
    view: "panel",
    voiceState: "idle",
    transcriptEntries: [],
    demoActive: false,
    muted: false,
    errorMessage: null,
    canRetry: false,
    activeTools: [],
  });

  if (
    prevVoiceNav.isOpen !== voice.isOpen ||
    prevVoiceNav.isMinimized !== voice.isMinimized
  ) {
    const wasOpen = prevVoiceNav.isOpen;
    const wasMinimized = prevVoiceNav.isMinimized;
    setPrevVoiceNav({
      isOpen: voice.isOpen,
      isMinimized: voice.isMinimized,
    });
    if (
      voice.isOpen &&
      wasOpen &&
      wasMinimized !== voice.isMinimized &&
      !isLite &&
      !prefersReducedMotion()
    ) {
      setExitingView(voice.isMinimized ? "panel" : "dock");
      setDockFlight(voice.isMinimized ? "to-dock" : "to-panel");
    } else if (!voice.isOpen || !wasOpen) {
      setExitingView(null);
      setDockFlight(null);
    }
  }

  const mergedActiveTools =
    chatActiveTools.length > 0
      ? Array.from(new Set([...voice.activeTools, ...chatActiveTools]))
      : voice.activeTools;

  if (voice.isOpen) {
    closeSnapshotRef.current = {
      view: voice.isMinimized ? "dock" : "panel",
      voiceState: voice.voiceState,
      transcriptEntries: voice.transcriptEntries,
      demoActive: voice.demoActive,
      muted: voice.muted,
      errorMessage: voice.errorMessage,
      canRetry: voice.canRetry,
      activeTools: mergedActiveTools,
    };
  }

  useEffect(() => {
    openRef.current = voice.openLive;
    return () => {
      openRef.current = null;
    };
  }, [openRef, voice.openLive]);

  useEffect(() => {
    if (!wakeRef) return undefined;
    wakeRef.current = voice.triggerWake;
    return () => {
      wakeRef.current = null;
    };
  }, [wakeRef, voice.triggerWake]);

  useEffect(() => {
    if (!exitingView && !dockFlight) return undefined;
    if (isLite || prefersReducedMotion()) {
      setExitingView(null);
      setDockFlight(null);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setExitingView(null);
      setDockFlight(null);
    }, VOICE_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [exitingView, dockFlight, isLite]);

  // Panel <-> Dock FLIP: center emblem flows smoothly into/out of dock's 38px circle
  useLayoutEffect(() => {
    if (!dockFlight || isLite || prefersReducedMotion()) return undefined;

    const flyEl = dockFlyRef.current;
    if (!flyEl) return undefined;

    // 1. READ
    const panelEl = document.querySelector('[data-voice-emblem="panel"]');
    const dockEl = document.querySelector('[data-voice-emblem="dock"]');
    const fromRect =
      dockFlight === "to-dock"
        ? panelEl?.getBoundingClientRect() ?? null
        : dockEl?.getBoundingClientRect() ?? null;
    const toRect =
      dockFlight === "to-dock"
        ? dockEl?.getBoundingClientRect() ?? null
        : panelEl?.getBoundingClientRect() ?? null;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // 2. COMPUTE
    if (!isRectUsable(fromRect, vw, vh) || !isRectUsable(toRect, vw, vh)) {
      setDockFlight(null);
      return undefined;
    }

    // 3. WRITE
    const ac = new AbortController();
    flyEl.style.display = "grid";
    flyEl.style.left = `${toRect.left}px`;
    flyEl.style.top = `${toRect.top}px`;
    flyEl.style.width = `${toRect.width}px`;
    flyEl.style.height = `${toRect.height}px`;
    flyEl.style.opacity = "1";

    const handle = flip(flyEl, {
      from: fromRect,
      to: toRect,
      duration: VOICE_TRANSITION_MS,
      easing: EASE.compass,
      signal: ac.signal,
    });

    const cleanup = () => {
      if (flyEl) {
        flyEl.style.display = "none";
        flyEl.style.removeProperty("left");
        flyEl.style.removeProperty("top");
        flyEl.style.removeProperty("width");
        flyEl.style.removeProperty("height");
        flyEl.style.removeProperty("opacity");
      }
    };

    handle.finished.then(() => {
      if (!ac.signal.aborted) {
        cleanup();
      }
    });

    return () => {
      ac.abort();
      handle.cancel();
      cleanup();
    };
  }, [dockFlight, isLite]);

  if (!bridge.panelMounted) return null;

  const isClosing = bridge.phase === WAKE_BRIDGE_PHASES.CLOSING;
  const isOpeningBridge =
    bridge.phase === WAKE_BRIDGE_PHASES.WAKING &&
    bridge.subphase === WAKE_BRIDGE_SUBPHASES.BRIDGE;
  const snap = closeSnapshotRef.current;
  const displayState = isClosing ? snap.voiceState : voice.voiceState;
  const displayEntries = isClosing ? snap.transcriptEntries : voice.transcriptEntries;
  const displayDemo = isClosing ? snap.demoActive : voice.demoActive;
  const displayMuted = isClosing ? snap.muted : voice.muted;
  const displayError = isClosing ? snap.errorMessage : voice.errorMessage;
  const displayCanRetry = isClosing ? snap.canRetry : voice.canRetry;
  const displayTools = isClosing ? snap.activeTools : mergedActiveTools;

  const renderPanel = isClosing
    ? snap.view === "panel"
    : !voice.isMinimized || exitingView === "panel";
  const renderDock = isClosing
    ? snap.view === "dock"
    : voice.isMinimized || exitingView === "dock";
  const lastTranscript =
    displayEntries.length > 0
      ? displayEntries[displayEntries.length - 1]
      : null;

  const openingBloom =
    isOpeningBridge && bridge.bloomDurationMs > 0
      ? {
          seq: bridge.seq,
          delayMs: bridge.bloomDelayMs,
          durationMs: bridge.bloomDurationMs,
        }
      : null;

  return (
    <Suspense fallback={null}>
      {renderPanel && (
        <VoicePanel
          state={displayState}
          transcriptEntries={displayEntries}
          levelRef={voice.levelRef}
          demoActive={displayDemo}
          isLite={isLite}
          isPaused={isPaused}
          exiting={isClosing || voice.isMinimized}
          exitMode={isClosing ? "close" : "minimize"}
          opening={isOpeningBridge}
          bridgeFlight={bridge.flight}
          bridgeSeq={bridge.seq}
          bridgeFlightMs={bridge.bridgeFlightMs}
          bridgeSource={bridge.source}
          bridgeInterrupted={bridge.interruptedFlight}
          openingBloom={openingBloom}
          hideCenterEmblem={Boolean(dockFlight)}
          muted={displayMuted}
          errorMessage={displayError}
          canRetry={displayCanRetry}
          pendingConfirm={isClosing ? null : voice.pendingConfirm}
          activeTools={displayTools}
          onToggleMute={voice.toggleMute}
          onMinimize={voice.minimize}
          onRetry={voice.retryLive}
          onReplyConfirm={voice.replyConfirm}
          onClose={voice.close}
        />
      )}
      {renderDock && (
        <VoiceDock
          state={displayState}
          lastTranscript={lastTranscript}
          muted={displayMuted}
          errorMessage={displayError}
          pendingConfirm={isClosing ? null : voice.pendingConfirm}
          activeTools={displayTools}
          exiting={isClosing || !voice.isMinimized}
          hideEmblem={Boolean(dockFlight)}
          onToggleMute={voice.toggleMute}
          onExpand={voice.expand}
          onClose={voice.close}
          onRegisterLevelTarget={voice.registerDockLevelTarget}
        />
      )}
      {dockFlight && !isLite && (
        <div
          ref={dockFlyRef}
          className={`voice-flight-emblem voice-flight-emblem--${dockFlight}`}
          style={{ display: "none" }}
          aria-hidden="true"
        >
          <Emblem variant="mark" size="100%" animated={false} />
        </div>
      )}
    </Suspense>
  );
}

function AppShell({
  chat,
  llm,
  locale,
  theme,
  effectiveTheme,
  systemPrefersLight,
  onThemeChange,
  perfMode,
  onPerfModeChange,
  voiceLanguage,
  onVoiceLanguageChange,
  isLite,
  isPaused,
  onVoiceOpen,
  drawerOpen,
  onToggleDrawer,
  onCloseDrawer,
  introPhase,
  introFast,
  onIntroHandoff,
  onIntroComplete,
}) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const introClass =
    introPhase !== "done"
      ? ` app--intro-${introPhase}${introFast ? " intro-fast" : ""}`
      : "";
  const voiceOpenRef = useRef(null);
  const voiceWakeRef = useRef(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [bridgeState, setBridgeState] = useState(createWakeBridgeState);
  const [chatSearching, setChatSearching] = useState(false);
  const [chatActiveTools, setChatActiveTools] = useState([]);
  const [wakeToast, setWakeToast] = useState(null); // null | { text, kind }
  const lastWakeToastRef = useRef(null);
  if (wakeToast) {
    lastWakeToastRef.current = wakeToast;
  }
  const wakeToastExit = useExitPhase(Boolean(wakeToast), WAKE_TOAST_EXIT_MS, {
    isLite,
  });
  const activeWakeToast =
    wakeToast || (wakeToastExit.mounted ? lastWakeToastRef.current : null);
  const wakeToastExiting = !wakeToast && wakeToastExit.mounted;
  const toastTimerRef = useRef(null);

  const showWakeToast = useCallback((text, kind = "info", durationMs = 3000) => {
    setWakeToast({ text, kind });
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setWakeToast(null);
    }, durationMs);
  }, []);

  const handleOpenVoice = useCallback(() => {
    voiceOpenRef.current?.();
  }, []);

  const handleWakeTrigger = useCallback(() => {
    if (
      typeof window !== "undefined" &&
      window.SentinelVoiceUI &&
      typeof window.SentinelVoiceUI.triggerWake === "function"
    ) {
      window.SentinelVoiceUI.triggerWake({ live: true });
    } else if (voiceWakeRef.current) {
      voiceWakeRef.current({ live: true });
    } else {
      voiceOpenRef.current?.({ source: "wake" });
    }
  }, []);

  const handleWakeTimeout = useCallback(() => {
    showWakeToast(tRef.current("voice.wakeNoSpeechToast"), "info", 3600);
  }, [showWakeToast]);

  const handleWakeStartError = useCallback(
    (code) => {
      showWakeToast(resolveWakeErrorMessage(code, tRef.current), "error", 4000);
    },
    [showWakeToast],
  );

  useEffect(() => {
    if (introPhase !== "done") return;
    const mark = document.querySelector(
      ".app-header .header-brand .emblem__mark",
    );
    if (mark) {
      mark.style.removeProperty("opacity");
    }
  }, [introPhase]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const wake = useWakeWord({
    locale,
    isLite,
    voiceOpen,
    connected: chat.connected,
    onTrigger: handleWakeTrigger,
    onStartError: handleWakeStartError,
  });

  const wakeEnabledRef = useRef(wake.enabled);
  wakeEnabledRef.current = wake.enabled;
  const setWakeEnabledRef = useRef(wake.setEnabled);
  setWakeEnabledRef.current = wake.setEnabled;
  const desktopBridgeRef = useRef(null);

  useEffect(() => {
    const desktop =
      typeof window !== "undefined" ? window.sentinelDesktop : null;
    if (!desktop) return undefined;

    const bridge = createDesktopWakeBridge(desktop, {
      getEnabled: () => wakeEnabledRef.current,
      setEnabled: (next) => {
        wakeEnabledRef.current = next;
        setWakeEnabledRef.current(next);
      },
      onToggled: (next) => {
        showWakeToast(
          next ? tRef.current("wake.toastOn") : tRef.current("wake.toastOff"),
          next ? "on" : "off",
          2600,
        );
      },
    });
    desktopBridgeRef.current = bridge;

    return () => {
      bridge.dispose();
      desktopBridgeRef.current = null;
    };
  }, [showWakeToast]);

  useEffect(() => {
    desktopBridgeRef.current?.report(wake.enabled);
  }, [wake.enabled]);

  const wakeHeaderActive =
    wake.enabled && (wake.status === "listening" || wake.status === "loading");
  const isWakeBridging =
    bridgeState.phase === WAKE_BRIDGE_PHASES.WAKING ||
    bridgeState.phase === WAKE_BRIDGE_PHASES.CLOSING;

  return (
    <div
      className={`app theme-${theme}${isLite ? " perf-lite" : ""}${isPaused ? " is-paused" : ""}${chatSearching ? " app--chat-searching" : ""}${voiceOpen ? " app--voice-open" : ""}${isWakeBridging ? " app--wake-bridging" : ""}${introClass}`}
      data-wake-phase={bridgeState.phase}
      data-wake-subphase={bridgeState.subphase}
    >
      <Header
        connected={chat.connected}
        reconnectAttempt={chat.reconnectAttempt}
        theme={theme}
        effectiveTheme={effectiveTheme}
        systemPrefersLight={systemPrefersLight}
        onThemeChange={onThemeChange}
        introActive={introPhase !== "done"}
        drawerOpen={drawerOpen}
        onToggleDrawer={onToggleDrawer}
        isLite={isLite}
        isPaused={isPaused}
        wakeActive={wakeHeaderActive}
        wakePhrase={wake.phrase}
        wakeFlashing={wake.flashing}
        wakeBridge={bridgeState}
        onOpenVoice={handleOpenVoice}
      />

      <div className="app-body">
        <main className="app-main">
          <ChatPanel
            connected={chat.connected}
            messages={chat.messages}
            send={chat.send}
            reconnectMs={chat.reconnectMs}
            reconnectAttempt={chat.reconnectAttempt}
            voiceOpen={voiceOpen}
            isLite={isLite}
            onOpenVoice={handleOpenVoice}
            onSearchingChange={setChatSearching}
            onActiveToolsChange={setChatActiveTools}
          />
        </main>

        <RailDrawer
          open={drawerOpen}
          onClose={onCloseDrawer}
          connected={chat.connected}
          theme={theme}
          effectiveTheme={effectiveTheme}
          onThemeChange={onThemeChange}
          perfMode={perfMode}
          onPerfModeChange={onPerfModeChange}
          llm={llm}
          voiceLanguage={voiceLanguage}
          onVoiceLanguageChange={onVoiceLanguageChange}
          wake={wake}
          statusSlot={<StatusPanel isPaused={isPaused} connected={chat.connected} />}
          pluginsSlot={<PluginsSection />}
          pluginKeysSlot={<PluginKeysSection />}
          logsSlot={<LogsSection isPaused={isPaused} />}
        />
      </div>

      <VoiceBridgeLayer
        introDone={introPhase === "done"}
        isLite={isLite}
        isPaused={isPaused}
        voiceLanguage={voiceLanguage}
        chatActiveTools={chatActiveTools}
        onVoiceOpen={onVoiceOpen}
        onVoiceOpenChange={setVoiceOpen}
        onBridgeStateChange={setBridgeState}
        onWakeTimeout={handleWakeTimeout}
        openRef={voiceOpenRef}
        wakeRef={voiceWakeRef}
      />

      {activeWakeToast && (wakeToast || wakeToastExit.mounted) && (
        <div
          className={`wake-toast wake-toast--${activeWakeToast.kind}${wakeToastExiting ? " wake-toast--exiting exiting" : ""}`}
          role={activeWakeToast.kind === "error" ? "alert" : "status"}
          aria-live={activeWakeToast.kind === "error" ? "assertive" : "polite"}
          aria-hidden={wakeToastExiting || undefined}
        >
          {activeWakeToast.text}
        </div>
      )}

      {introPhase !== "done" && (
        <IntroSequence
          phase={introPhase}
          onHandoff={onIntroHandoff}
          onComplete={onIntroComplete}
        />
      )}
    </div>
  );
}

export default function App() {
  const chat = useWebSocket("/ws/chat");
  const llm = useLlmConfig({ connected: chat.connected });
  const [theme, setTheme] = useLocalStorage(
    "sentinel-theme",
    "system",
    isValidThemeMode,
  );
  const [systemPrefersLight, setSystemPrefersLight] = useState(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  });
  const [locale, setLocale] = useLocalStorage(
    "sentinel-language",
    "tr",
    isLocale,
  );
  const [voiceLanguage, setVoiceLanguage] = useLocalStorage(
    VOICE_LANGUAGE_STORAGE_KEY,
    "tr",
    isVoiceLanguage,
  );
  const { perfMode, setPerfMode, isLite, isPaused, triggerSample } =
    usePerformanceMode();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [introPhase, setIntroPhase] = useState(() =>
    shouldPlayIntro(isLite) ? "playing" : "done",
  );
  const [introFast, setIntroFast] = useState(false);

  const effectiveTheme = resolveEffectiveTheme(theme, systemPrefersLight);

  const themeRef = useRef(theme);
  themeRef.current = theme;
  const systemPrefersLightRef = useRef(systemPrefersLight);
  systemPrefersLightRef.current = systemPrefersLight;
  const isLiteRef = useRef(isLite);
  isLiteRef.current = isLite;
  const introPhaseRef = useRef(introPhase);
  introPhaseRef.current = introPhase;
  const irisSeqRef = useRef(0);
  const activeIrisRef = useRef(null);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const handleChange = (event) => {
      setSystemPrefersLight(Boolean(event.matches));
    };
    setSystemPrefersLight(mq.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handleChange);
      return () => mq.removeEventListener("change", handleChange);
    }
    mq.addListener(handleChange);
    return () => mq.removeListener(handleChange);
  }, []);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.theme = effectiveTheme;
  }, [effectiveTheme]);

  useEffect(() => {
    return () => {
      irisSeqRef.current += 1;
      try {
        activeIrisRef.current?.skipTransition?.();
      } catch {
        // ignore
      }
      activeIrisRef.current = null;
      if (typeof document !== "undefined") {
        const root = document.documentElement;
        root.classList.remove("theme-iris-transition");
        root.style.removeProperty("--theme-iris-x");
        root.style.removeProperty("--theme-iris-y");
        root.style.removeProperty("--theme-iris-r");
      }
    };
  }, []);

  const handleThemeChange = useCallback(
    (nextTheme, originEl = null) => {
      if (!isValidThemeMode(nextTheme)) return;
      if (introPhaseRef.current !== "done") return;

      const currentEffective = resolveEffectiveTheme(
        themeRef.current,
        systemPrefersLightRef.current,
      );
      const nextEffective = resolveEffectiveTheme(
        nextTheme,
        systemPrefersLightRef.current,
      );
      const hasViewTransition =
        typeof document !== "undefined" &&
        typeof document.startViewTransition === "function";

      const useIris = shouldUseThemeIris({
        currentEffective,
        nextEffective,
        isLite: isLiteRef.current,
        reducedMotion: prefersReducedMotion(),
        introActive: introPhaseRef.current !== "done",
        hasViewTransition,
      });

      if (!useIris) {
        if (typeof document !== "undefined") {
          document.documentElement.dataset.theme = nextEffective;
        }
        setTheme(nextTheme);
        return;
      }

      // 1. READ
      const originRect =
        originEl && typeof originEl.getBoundingClientRect === "function"
          ? originEl.getBoundingClientRect()
          : null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      // 2. COMPUTE
      const { cx, cy, radius } = computeThemeIrisGeometry(originRect, vw, vh);

      // 3. WRITE
      const root = document.documentElement;
      irisSeqRef.current += 1;
      const seq = irisSeqRef.current;

      if (activeIrisRef.current) {
        try {
          activeIrisRef.current.skipTransition?.();
        } catch {
          // ignore
        }
        activeIrisRef.current = null;
      }

      const cleanup = () => {
        if (irisSeqRef.current !== seq) return;
        activeIrisRef.current = null;
        root.classList.remove("theme-iris-transition");
        root.style.removeProperty("--theme-iris-x");
        root.style.removeProperty("--theme-iris-y");
        root.style.removeProperty("--theme-iris-r");
      };

      root.style.setProperty("--theme-iris-x", `${cx}px`);
      root.style.setProperty("--theme-iris-y", `${cy}px`);
      root.style.setProperty("--theme-iris-r", `${radius}px`);
      root.classList.add("theme-iris-transition");

      try {
        const transition = document.startViewTransition(() => {
          root.dataset.theme = nextEffective;
          flushSync(() => {
            setTheme(nextTheme);
          });
        });
        activeIrisRef.current = transition;
        Promise.resolve(transition.ready).catch(() => {});
        Promise.resolve(transition.finished).then(cleanup, cleanup);
      } catch {
        cleanup();
        root.dataset.theme = nextEffective;
        setTheme(nextTheme);
      }
    },
    [setTheme],
  );

  const toggleDrawer = useCallback(() => {
    setDrawerOpen((prev) => !prev);
  }, []);
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
  }, []);

  const handleIntroHandoff = useCallback((fast = false) => {
    if (fast) {
      setIntroFast(true);
    }
    setIntroPhase((prev) => (prev === "playing" ? "handoff" : prev));
  }, []);
  const handleIntroComplete = useCallback(() => {
    setIntroPhase("done");
    setIntroFast(false);
  }, []);

  useEffect(() => {
    if (isLite && introPhase !== "done") {
      markIntroSeen();
      setIntroPhase("done");
    }
  }, [isLite, introPhase]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  return (
    <I18nProvider locale={locale} onLocaleChange={setLocale}>
      <AppShell
        chat={chat}
        llm={llm}
        locale={locale}
        theme={theme}
        effectiveTheme={effectiveTheme}
        systemPrefersLight={systemPrefersLight}
        onThemeChange={handleThemeChange}
        perfMode={perfMode}
        onPerfModeChange={setPerfMode}
        voiceLanguage={voiceLanguage}
        onVoiceLanguageChange={setVoiceLanguage}
        isLite={isLite}
        isPaused={isPaused}
        onVoiceOpen={triggerSample}
        drawerOpen={drawerOpen}
        onToggleDrawer={toggleDrawer}
        onCloseDrawer={closeDrawer}
        introPhase={introPhase}
        introFast={introFast}
        onIntroHandoff={handleIntroHandoff}
        onIntroComplete={handleIntroComplete}
      />
    </I18nProvider>
  );
}
