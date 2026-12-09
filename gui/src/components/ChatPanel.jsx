import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useExitPhase } from "../hooks/useExitPhase.js";
import { useT } from "../i18n/index.jsx";
import {
  NEEDLE_LOCK_MS,
  NEEDLE_PHASES,
  NEEDLE_SLOW_AT_MS,
  NEEDLE_STALL_AT_MS,
  groupChatMessages,
  isNeedleActivelySearching,
  isNeedleVisible,
} from "../lib/chatHelpers.js";
import { prefersReducedMotion } from "../lib/motion.js";
import {
  createChatRouteState,
  getActiveToolName,
  parseRouteEvent,
  reduceChatRouteState,
  shouldRunFallbackTimers,
} from "../lib/toolRoute.js";
import ChatBubble from "./ChatBubble.jsx";
import ChatEmptyState from "./ChatEmptyState.jsx";
import ChatSearchingNeedle from "./ChatSearchingNeedle.jsx";
import ImageLightbox from "./ImageLightbox.jsx";

const BOTTOM_THRESHOLD_PX = 96;
const RECONNECT_HOLD_MS = 1200;
const RECONNECT_EXIT_MS = 220;
const RECONNECT_COLD_DELAY_MS = 250;
const UNREAD_EXIT_MS = 180;

function resolveGroupPosition(index, length) {
  if (length <= 1) return "only";
  if (index === 0) return "first";
  if (index === length - 1) return "last";
  return "middle";
}

export default function ChatPanel({
  connected,
  messages,
  send,
  reconnectMs = 2000,
  reconnectAttempt = 0,
  voiceOpen = false,
  isLite = false,
  onOpenVoice,
  onSearchingChange,
  onActiveToolsChange,
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [lightboxSrc, setLightboxSrc] = useState(null);
  const [routeState, setRouteState] = useState(createChatRouteState);
  const [heldAssistantId, setHeldAssistantId] = useState(null);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [stripMode, setStripMode] = useState("hidden"); // "hidden" | "reconnecting" | "reconnected"

  const needlePhase = routeState.phase;
  const activeToolName = getActiveToolName(routeState);

  const listRef = useRef(null);
  const bottomRef = useRef(null);
  const inputRef = useRef(null);
  const isNearBottomRef = useRef(true);
  const forceScrollRef = useRef(false);
  const baselineAssistantRef = useRef(null);
  const slowTimerRef = useRef(null);
  const stallTimerRef = useRef(null);
  const lockTimerRef = useRef(null);
  const lastRouteMsgIdRef = useRef(0);
  const routeStateRef = useRef(routeState);
  routeStateRef.current = routeState;
  const knownChatIdsRef = useRef(null);
  const liveChatIdsRef = useRef(new Set());
  const prevVisibleLastIdRef = useRef(null);

  // Reconnect strip refs
  const hasConnectedRef = useRef(Boolean(connected));
  const stripModeRef = useRef(stripMode);
  stripModeRef.current = stripMode;
  const lastStripDisplayRef = useRef("reconnecting");
  if (stripMode !== "hidden") {
    lastStripDisplayRef.current = stripMode;
  }
  const reconnectHoldTimerRef = useRef(null);
  const reconnectColdTimerRef = useRef(null);

  const chatMessages = useMemo(
    () => messages.filter((msg) => msg.type === "chat"),
    [messages],
  );

  // Track which chat messages arrived live (skip initial load, explicit history, and bulk replays)
  const unseenLiveBatch = useMemo(() => {
    const known = knownChatIdsRef.current;
    if (known === null) return null;
    const unseen = [];
    for (let i = 0; i < chatMessages.length; i += 1) {
      const msg = chatMessages[i];
      const id = msg._id;
      if (id != null && !known.has(id)) {
        unseen.push(msg);
      }
    }
    if (unseen.length === 0) return null;
    if (unseen.length > 2) return null;
    const liveIds = new Set();
    for (let i = 0; i < unseen.length; i += 1) {
      if (!unseen[i].history) {
        liveIds.add(unseen[i]._id);
      }
    }
    return liveIds.size > 0 ? liveIds : null;
  }, [chatMessages]);

  useEffect(() => {
    if (knownChatIdsRef.current === null) {
      const initial = new Set();
      for (let i = 0; i < chatMessages.length; i += 1) {
        if (chatMessages[i]._id != null) {
          initial.add(chatMessages[i]._id);
        }
      }
      knownChatIdsRef.current = initial;
      return;
    }

    const known = knownChatIdsRef.current;
    const incoming = [];
    for (let i = 0; i < chatMessages.length; i += 1) {
      const msg = chatMessages[i];
      const id = msg._id;
      if (id != null && !known.has(id)) {
        incoming.push(msg);
      }
    }

    if (incoming.length === 0) return;

    const isBulkReplay = incoming.length > 2;
    for (let i = 0; i < incoming.length; i += 1) {
      const msg = incoming[i];
      known.add(msg._id);
      if (!isBulkReplay && !msg.history) {
        liveChatIdsRef.current.add(msg._id);
      }
    }
  }, [chatMessages]);

  const notifications = useMemo(
    () => messages.filter((msg) => msg.type === "notification"),
    [messages],
  );

  const latestAssistantMsg = useMemo(() => {
    for (let i = chatMessages.length - 1; i >= 0; i -= 1) {
      if (chatMessages[i].role !== "user") {
        return chatMessages[i];
      }
    }
    return null;
  }, [chatMessages]);

  const clearFallbackTimers = useCallback(() => {
    if (slowTimerRef.current !== null) {
      clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    }
    if (stallTimerRef.current !== null) {
      clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  }, []);

  const clearNeedleTimers = useCallback(() => {
    clearFallbackTimers();
    if (lockTimerRef.current !== null) {
      clearTimeout(lockTimerRef.current);
      lockTimerRef.current = null;
    }
  }, [clearFallbackTimers]);

  const resetNeedle = useCallback(() => {
    clearNeedleTimers();
    setHeldAssistantId(null);
    setRouteState(createChatRouteState());
  }, [clearNeedleTimers]);

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, []);

  // Process incoming server thinking/tool WS events (feature-detected; no-op if absent)
  useEffect(() => {
    if (!Array.isArray(messages) || messages.length === 0) return;

    const routeEvents = [];
    let maxId = lastRouteMsgIdRef.current;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      const id = Number(msg?._id);
      if (!Number.isFinite(id) || id <= lastRouteMsgIdRef.current) continue;
      if (id > maxId) maxId = id;
      if (msg.history) continue;
      const ev = parseRouteEvent(msg);
      if (ev) routeEvents.push(ev);
    }
    lastRouteMsgIdRef.current = maxId;

    if (routeEvents.length === 0) return;

    clearFallbackTimers();
    const instant = isLite || voiceOpen || prefersReducedMotion();
    setRouteState((prev) => {
      let next = prev;
      for (const ev of routeEvents) {
        if (ev.kind === "thinking") {
          next = reduceChatRouteState(next, {
            type: "THINKING",
            on: ev.on,
            instant,
          });
        } else if (ev.kind === "tool") {
          next = reduceChatRouteState(next, {
            type: "TOOL",
            name: ev.name,
            state: ev.state,
            ok: ev.ok,
            instant,
          });
        }
      }
      return next;
    });
  }, [messages, clearFallbackTimers, isLite, voiceOpen]);

  // Complete 240ms needle lock phase for tool end, thinking end, or reply arrival
  useEffect(() => {
    if (routeState.phase !== NEEDLE_PHASES.LOCKING) return undefined;

    if (lockTimerRef.current !== null) {
      clearTimeout(lockTimerRef.current);
      lockTimerRef.current = null;
    }

    lockTimerRef.current = window.setTimeout(() => {
      lockTimerRef.current = null;
      setHeldAssistantId(null);
      setRouteState((prev) => reduceChatRouteState(prev, "LOCK_DONE"));
    }, NEEDLE_LOCK_MS);

    return () => {
      if (lockTimerRef.current !== null) {
        clearTimeout(lockTimerRef.current);
        lockTimerRef.current = null;
      }
    };
  }, [routeState.phase, routeState.lockSeq]);

  // Needle lock handoff when a new assistant reply arrives
  useEffect(() => {
    const waiting =
      needlePhase === NEEDLE_PHASES.SEARCHING ||
      needlePhase === NEEDLE_PHASES.SLOW ||
      needlePhase === NEEDLE_PHASES.STALLED ||
      (needlePhase === NEEDLE_PHASES.LOCKING &&
        routeState.lockReason !== "reply");

    if (
      !waiting ||
      !latestAssistantMsg ||
      latestAssistantMsg === baselineAssistantRef.current
    ) {
      return;
    }

    baselineAssistantRef.current = latestAssistantMsg;
    clearFallbackTimers();

    const instant = isLite || voiceOpen || prefersReducedMotion();
    if (!instant) {
      setHeldAssistantId(latestAssistantMsg._id ?? null);
    } else {
      setHeldAssistantId(null);
    }
    setRouteState((prev) =>
      reduceChatRouteState(prev, { type: "REPLY_ARRIVED", instant }),
    );
  }, [
    clearFallbackTimers,
    isLite,
    latestAssistantMsg,
    needlePhase,
    routeState.lockReason,
    voiceOpen,
  ]);

  // Forward chat WS active tools to App so VoiceDial can reflect them if voice panel is open
  useEffect(() => {
    onActiveToolsChange?.(routeState.activeTools);
  }, [routeState.activeTools, onActiveToolsChange]);

  useEffect(() => {
    return () => {
      onActiveToolsChange?.([]);
    };
  }, [onActiveToolsChange]);

  // Reset needle if connection drops
  useEffect(() => {
    if (
      !connected &&
      (needlePhase !== NEEDLE_PHASES.IDLE || routeState.activeTools.length > 0)
    ) {
      resetNeedle();
    }
  }, [connected, needlePhase, routeState.activeTools.length, resetNeedle]);

  // Cleanup all timers on unmount
  useEffect(() => {
    return () => {
      clearNeedleTimers();
      if (reconnectHoldTimerRef.current !== null) {
        clearTimeout(reconnectHoldTimerRef.current);
        reconnectHoldTimerRef.current = null;
      }
      if (reconnectColdTimerRef.current !== null) {
        clearTimeout(reconnectColdTimerRef.current);
        reconnectColdTimerRef.current = null;
      }
    };
  }, [clearNeedleTimers]);

  // Single-needle rule: notify App when chat needle is actively searching so header emblem pauses
  const needleVisible = isNeedleVisible(needlePhase, voiceOpen);
  const activelySearching = isNeedleActivelySearching(needlePhase, voiceOpen);

  useEffect(() => {
    onSearchingChange?.(activelySearching);
  }, [activelySearching, onSearchingChange]);

  useEffect(() => {
    return () => {
      onSearchingChange?.(false);
    };
  }, [onSearchingChange]);

  // Reconnect strip lifecycle (synced with WS reconnectMs, collapses 1.2s after reconnecting)
  useEffect(() => {
    if (reconnectColdTimerRef.current !== null) {
      clearTimeout(reconnectColdTimerRef.current);
      reconnectColdTimerRef.current = null;
    }

    if (connected) {
      hasConnectedRef.current = true;
      if (stripModeRef.current === "reconnecting") {
        setStripMode("reconnected");
        if (reconnectHoldTimerRef.current !== null) {
          clearTimeout(reconnectHoldTimerRef.current);
        }
        reconnectHoldTimerRef.current = window.setTimeout(() => {
          reconnectHoldTimerRef.current = null;
          setStripMode("hidden");
        }, RECONNECT_HOLD_MS);
      }
      return undefined;
    }

    // Disconnected
    if (reconnectHoldTimerRef.current !== null) {
      clearTimeout(reconnectHoldTimerRef.current);
      reconnectHoldTimerRef.current = null;
    }

    if (hasConnectedRef.current || reconnectAttempt > 0) {
      setStripMode("reconnecting");
      return undefined;
    }

    reconnectColdTimerRef.current = window.setTimeout(() => {
      reconnectColdTimerRef.current = null;
      setStripMode("reconnecting");
    }, RECONNECT_COLD_DELAY_MS);

    return () => {
      if (reconnectColdTimerRef.current !== null) {
        clearTimeout(reconnectColdTimerRef.current);
        reconnectColdTimerRef.current = null;
      }
    };
  }, [connected, reconnectAttempt]);

  const reconnectExit = useExitPhase(
    stripMode !== "hidden",
    RECONNECT_EXIT_MS,
    { isLite },
  );
  const showReconnectStrip = stripMode !== "hidden" || reconnectExit.mounted;
  const reconnectDisplayMode =
    stripMode !== "hidden" ? stripMode : lastStripDisplayRef.current;
  const reconnectExiting = stripMode === "hidden" && reconnectExit.mounted;

  // Hide the newly arrived assistant message only while the needle performs its 240ms lock
  const visibleChatMessages = useMemo(() => {
    if (heldAssistantId == null || needlePhase !== NEEDLE_PHASES.LOCKING) {
      return chatMessages;
    }
    return chatMessages.filter((msg) => msg._id !== heldAssistantId);
  }, [chatMessages, heldAssistantId, needlePhase]);

  const messageGroups = useMemo(
    () => groupChatMessages(visibleChatMessages),
    [visibleChatMessages],
  );

  const lastVisibleMsg =
    visibleChatMessages.length > 0
      ? visibleChatMessages[visibleChatMessages.length - 1]
      : null;

  // Auto-scroll smoothly when near bottom; if scrolled up, never hijack scroll — show unread pill
  useEffect(() => {
    const lastId = lastVisibleMsg?._id ?? null;
    const isNewMessage = lastId !== null && lastId !== prevVisibleLastIdRef.current;
    prevVisibleLastIdRef.current = lastId;

    if (!isNewMessage && !needleVisible) return;

    if (forceScrollRef.current || isNearBottomRef.current) {
      forceScrollRef.current = false;
      setHasUnreadBelow(false);
      scrollToBottom();
    } else if (isNewMessage && lastVisibleMsg) {
      const isLive =
        liveChatIdsRef.current.has(lastVisibleMsg._id) ||
        Boolean(unseenLiveBatch?.has(lastVisibleMsg._id));
      if (isLive) {
        setHasUnreadBelow(true);
      }
    }
  }, [lastVisibleMsg, needleVisible, scrollToBottom, unseenLiveBatch]);

  const unreadExit = useExitPhase(hasUnreadBelow, UNREAD_EXIT_MS, { isLite });

  const handleScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasUnreadBelow(false);
    }
  }, []);

  const handleJumpToLatest = useCallback(() => {
    isNearBottomRef.current = true;
    forceScrollRef.current = false;
    setHasUnreadBelow(false);
    scrollToBottom();
  }, [scrollToBottom]);

  const handleImageLoad = useCallback(() => {
    if (isNearBottomRef.current) {
      scrollToBottom();
    }
  }, [scrollToBottom]);

  const handleOpenImage = useCallback((src) => {
    setLightboxSrc(src);
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setLightboxSrc(null);
  }, []);

  const handleSelectSuggestion = useCallback((text) => {
    setDraft(text);
    inputRef.current?.focus();
  }, []);

  function handleSend() {
    const text = draft.trim();
    if (!text || !connected) return;

    const sent = send(text);
    if (sent === false) return;

    setDraft("");
    forceScrollRef.current = true;
    isNearBottomRef.current = true;
    setHasUnreadBelow(false);

    clearNeedleTimers();
    setHeldAssistantId(null);
    baselineAssistantRef.current = latestAssistantMsg;
    setRouteState((prev) => reduceChatRouteState(prev, "SEND"));

    slowTimerRef.current = window.setTimeout(() => {
      slowTimerRef.current = null;
      setRouteState((prev) =>
        shouldRunFallbackTimers(prev)
          ? reduceChatRouteState(prev, "TICK_SLOW")
          : prev,
      );
    }, NEEDLE_SLOW_AT_MS);

    stallTimerRef.current = window.setTimeout(() => {
      stallTimerRef.current = null;
      setRouteState((prev) =>
        shouldRunFallbackTimers(prev)
          ? reduceChatRouteState(prev, "TICK_STALL")
          : prev,
      );
    }, NEEDLE_STALL_AT_MS);
  }

  function handleKeyDown(event) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent?.isComposing
    ) {
      event.preventDefault();
      handleSend();
    }
  }

  const placeholder = t(connected ? "chat.placeholder" : "app.connecting");
  const hasDraft = draft.trim().length > 0;
  const canSend = connected && hasDraft;
  const isEmpty = visibleChatMessages.length === 0 && !needleVisible;

  return (
    <div className="chat-panel">
      <div className="chat-notifications" aria-live="polite">
        {notifications.map((note, index) => (
          <div
            className="chat-notification"
            key={note._id ?? `${note.text}-${index}`}
          >
            <span className="chat-notification__source">
              {note.source || t("chat.notification")}
            </span>
            <p className="chat-notification__text">{note.text}</p>
          </div>
        ))}
      </div>

      <div className="chat-stage">
        {showReconnectStrip && (
          <div
            className={`chat-reconnect chat-reconnect--${reconnectDisplayMode}${
              reconnectExiting ? " chat-reconnect--exiting" : ""
            }`}
            style={{ "--reconnect-ms": `${reconnectMs}ms` }}
            role="status"
            aria-live="polite"
            aria-hidden={reconnectExiting || undefined}
          >
            <span className="chat-reconnect__text">
              {reconnectDisplayMode === "reconnected"
                ? t("chat.reconnected")
                : t("chat.reconnecting")}
            </span>
            <span className="chat-reconnect__track" aria-hidden="true">
              <span
                key={
                  reconnectDisplayMode === "reconnecting"
                    ? `attempt-${reconnectAttempt}`
                    : "reconnected"
                }
                className="chat-reconnect__bar"
              />
            </span>
          </div>
        )}

        <div
          ref={listRef}
          className={`chat-messages${showReconnectStrip ? " chat-messages--with-strip" : ""}`}
          data-intro-stagger=""
          style={{ "--si": 1 }}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          onScroll={handleScroll}
        >
          {isEmpty && (
            <ChatEmptyState onSelectSuggestion={handleSelectSuggestion} />
          )}

          {messageGroups.map((group) => (
            <div
              key={group.id}
              className={`chat-group chat-group--${group.role}`}
            >
              {group.messages.map((msg, index) => {
                const isLive =
                  msg._id != null &&
                  (liveChatIdsRef.current.has(msg._id) ||
                    Boolean(unseenLiveBatch?.has(msg._id)));
                return (
                  <ChatBubble
                    key={msg._id ?? index}
                    message={msg}
                    animate={isLive}
                    position={resolveGroupPosition(index, group.messages.length)}
                    onOpenImage={handleOpenImage}
                    onImageLoad={handleImageLoad}
                  />
                );
              })}
            </div>
          ))}

          {needleVisible && (
            <ChatSearchingNeedle
              phase={needlePhase}
              isLite={isLite}
              activeToolName={activeToolName}
              lockSeq={routeState.lockSeq}
            />
          )}

          <div
            ref={bottomRef}
            className="chat-scroll-anchor"
            aria-hidden="true"
          />
        </div>

        {(hasUnreadBelow || unreadExit.mounted) && (
          <button
            type="button"
            className={`chat-unread-pill${!hasUnreadBelow ? " chat-unread-pill--exiting" : ""}`}
            onClick={handleJumpToLatest}
            aria-label={t("chat.newMessages")}
            aria-hidden={!hasUnreadBelow || undefined}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M6 2.25V9.75M6 9.75L2.75 6.5M6 9.75L9.25 6.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>{t("chat.newMessages")}</span>
          </button>
        )}
      </div>

      {lightboxSrc && (
        <ImageLightbox src={lightboxSrc} onClose={handleCloseLightbox} />
      )}

      <div className="chat-input-row" data-intro-stagger="" style={{ "--si": 2 }}>
        <div
          className={`chat-input-capsule ${!connected ? "chat-input-capsule--disabled" : ""}`}
        >
          <input
            ref={inputRef}
            type="text"
            className="chat-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label={placeholder}
            disabled={!connected}
          />
          <button
            type="button"
            className="chat-voice-btn"
            onClick={onOpenVoice}
            disabled={!connected}
            aria-label={t("voice.open")}
            title={connected ? t("voice.open") : t("app.disconnected")}
            aria-haspopup="dialog"
            aria-controls="voice-panel"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="9"
                y="3"
                width="6"
                height="12"
                rx="3"
                stroke="currentColor"
                strokeWidth="1.7"
              />
              <path
                d="M5 11V12C5 15.87 8.13 19 12 19C15.87 19 19 15.87 19 12V11"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
              <path
                d="M12 19V22M8.5 22H15.5"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className={`chat-send${hasDraft ? " chat-send--ready" : ""}`}
            onClick={handleSend}
            disabled={!canSend}
            aria-label={t("chat.send")}
            title={t("chat.send")}
          >
            <svg
              className="chat-send__icon"
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M17.5 2.5L9 11M17.5 2.5L12 17.5L9 11M17.5 2.5L2.5 8L9 11"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
