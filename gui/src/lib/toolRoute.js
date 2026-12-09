/**
 * Pure client-side tool-route & thinking event logic (GOREV_17 Stage 6).
 *
 * Feature-detects upcoming server WS events:
 *   - { type: "thinking", on: true | false }
 *   - { type: "tool", name: "<tool>", state: "start" | "end", ok?: true | false }
 *   (Also normalizes legacy voice tool shape { type: "tool", name, status: "start"|"ok"|"error" })
 *
 * When server events are absent, client fallback slow/stall timers continue
 * untouched via existing chatHelpers transitions.
 */

import { NEEDLE_PHASES, transitionNeedleState } from "./chatHelpers.js";

const EXACT_TOOL_ROUTE_KEYS = Object.freeze({
  calendar_list: "calendar",
  calendar_create: "calendar",
  calendar_delete: "calendar",
  calendar_update: "calendar",
  mail_check: "email",
  mail_send: "email",
  check_mail: "email",
  send_mail: "email",
  web_search: "web",
  browser_task: "web",
  file_explorer: "files",
  file_send: "files",
  spotify: "media",
  spotify_play: "media",
  steam: "games",
  launch_game: "games",
  list_games: "games",
  system_monitor: "system",
  battery_status: "system",
  away_toggle: "system",
  toggle_away_mode: "system",
  power_lock: "system",
  power_shutdown: "system",
  power_cancel_shutdown: "system",
  lock_computer: "system",
  request_shutdown: "system",
  cancel_shutdown: "system",
  image_gen: "visual",
  generate_image: "visual",
  image_send: "visual",
  send_image_telegram: "visual",
  photoshop: "visual",
  whatsapp: "messaging",
  whatsapp_status: "messaging",
  search_memory: "memory",
  save_memory: "memory",
  forget_memory: "memory",
  schedule: "reminder",
  cancel_schedule: "reminder",
  companion: "sentinel",
  ask_sentinel: "sentinel",
});

/**
 * Maps a raw server tool name to a calm i18n route key under `toolRoute.*`.
 * Unknown or empty names map to `"generic"`.
 */
export function resolveToolRouteKey(toolName) {
  const safe = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
  if (!safe) return "generic";

  if (safe in EXACT_TOOL_ROUTE_KEYS) {
    return EXACT_TOOL_ROUTE_KEYS[safe];
  }
  if (safe.startsWith("calendar")) return "calendar";
  if (safe.startsWith("mail_") || safe.startsWith("gmail")) return "email";
  if (safe.startsWith("file_")) return "files";
  if (safe.startsWith("power_")) return "system";
  if (safe.startsWith("photoshop")) return "visual";
  if (safe.includes("memory")) return "memory";
  if (safe.includes("schedule") || safe.includes("remind")) return "reminder";
  return "generic";
}

/**
 * Formats a calm localized label for a running tool using translator `t`.
 */
export function formatToolRouteLabel(toolName, t) {
  const key = resolveToolRouteKey(toolName);
  const fullKey = `toolRoute.${key}`;
  const resolved = typeof t === "function" ? t(fullKey) : fullKey;
  if (resolved && resolved !== fullKey) {
    return resolved;
  }
  return typeof t === "function" ? t("toolRoute.generic") : "toolRoute.generic";
}

/**
 * Parses a server WS message (already JSON-parsed object) into a normalized
 * route event, or returns null for non-route / invalid payloads.
 */
export function parseRouteEvent(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return null;
  }

  if (msg.type === "thinking") {
    if (typeof msg.on !== "boolean") return null;
    return { kind: "thinking", on: msg.on };
  }

  if (msg.type === "tool") {
    const name = typeof msg.name === "string" ? msg.name.trim() : "";
    if (!name) return null;

    // Canonical GOREV_17 format: { type: "tool", name, state: "start"|"end", ok?: boolean }
    if (msg.state === "start") {
      return { kind: "tool", name, state: "start", ok: null };
    }
    if (msg.state === "end") {
      return { kind: "tool", name, state: "end", ok: msg.ok !== false };
    }

    // Legacy voice format compatibility: { type: "tool", name, status: "start"|"ok"|"error" }
    if (msg.status === "start") {
      return { kind: "tool", name, state: "start", ok: null };
    }
    if (msg.status === "ok" || msg.status === "error") {
      return { kind: "tool", name, state: "end", ok: msg.status === "ok" };
    }
  }

  return null;
}

/**
 * Creates initial pure state for the chat needle + tool-route state machine.
 */
export function createChatRouteState() {
  return {
    phase: NEEDLE_PHASES.IDLE,
    clientWaiting: false,
    serverDriven: false,
    thinkingOn: false,
    activeTools: [],
    lastTool: null, // { name, ok } | null
    lockReason: null, // null | "tool" | "thinking" | "reply"
    lockSeq: 0,
  };
}

function addUniqueTool(list, name) {
  if (!name) return list;
  if (list.includes(name)) return list;
  return [...list, name];
}

function removeTool(list, name) {
  const idx = list.indexOf(name);
  if (idx === -1) return list;
  const next = list.slice();
  next.splice(idx, 1);
  return next;
}

/**
 * Pure reducer governing chat searching needle + server thinking/tool route signals.
 *
 * Priority rules:
 * 1. If server sends `thinking` or `tool`, `serverDriven` becomes true for this turn
 *    and client slow/stall fallback ticks (`TICK_SLOW`, `TICK_STALL`) are ignored.
 * 2. If server never sends `thinking`/`tool`, `SEND -> TICK_SLOW -> TICK_STALL -> REPLY_ARRIVED`
 *    preserves the exact Stage 2 client-timer fallback behavior.
 * 3. `tool start` activates the needle (even before/without `thinking: true`) and sets
 *    the active tool label.
 * 4. `tool end` removes the tool and triggers a `LOCKING` kilit tık (unless `instant`),
 *    after which `LOCK_DONE` resumes `SEARCHING` if `thinkingOn` or other tools remain,
 *    or settles to `IDLE`.
 */
export function reduceChatRouteState(state, action) {
  const cur = state || createChatRouteState();
  const type = typeof action === "string" ? action : action?.type;
  const instant = Boolean(action && typeof action === "object" && action.instant);

  switch (type) {
    case "SEND":
      return {
        ...cur,
        phase: NEEDLE_PHASES.SEARCHING,
        clientWaiting: true,
        serverDriven: false,
        thinkingOn: false,
        activeTools: [],
        lastTool: null,
        lockReason: null,
      };

    case "TICK_SLOW": {
      if (cur.serverDriven) return cur;
      const nextPhase = transitionNeedleState(cur.phase, "TICK_SLOW");
      return nextPhase === cur.phase ? cur : { ...cur, phase: nextPhase };
    }

    case "TICK_STALL": {
      if (cur.serverDriven) return cur;
      const nextPhase = transitionNeedleState(cur.phase, "TICK_STALL");
      return nextPhase === cur.phase ? cur : { ...cur, phase: nextPhase };
    }

    case "THINKING": {
      const on = Boolean(action?.on);
      if (on) {
        return {
          ...cur,
          phase: NEEDLE_PHASES.SEARCHING,
          serverDriven: true,
          thinkingOn: true,
          lockReason: null,
        };
      }

      // thinking: false
      if (cur.activeTools.length > 0) {
        return {
          ...cur,
          serverDriven: true,
          thinkingOn: false,
        };
      }

      if (cur.phase === NEEDLE_PHASES.IDLE) {
        return {
          ...cur,
          serverDriven: true,
          thinkingOn: false,
          clientWaiting: false,
        };
      }

      if (instant) {
        return {
          ...cur,
          phase: NEEDLE_PHASES.IDLE,
          clientWaiting: false,
          serverDriven: true,
          thinkingOn: false,
          lockReason: null,
        };
      }

      return {
        ...cur,
        phase: NEEDLE_PHASES.LOCKING,
        clientWaiting: false,
        serverDriven: true,
        thinkingOn: false,
        lockReason: "thinking",
        lockSeq: cur.lockSeq + 1,
      };
    }

    case "TOOL": {
      const name = typeof action?.name === "string" ? action.name.trim() : "";
      if (!name) return cur;

      if (action.state === "start") {
        return {
          ...cur,
          phase: NEEDLE_PHASES.SEARCHING,
          serverDriven: true,
          activeTools: addUniqueTool(cur.activeTools, name),
          lastTool: { name, ok: null },
          lockReason: null,
        };
      }

      if (action.state === "end") {
        const nextTools = removeTool(cur.activeTools, name);
        const ok = action.ok !== false;
        const stillWorking = nextTools.length > 0 || cur.thinkingOn;

        if (instant) {
          return {
            ...cur,
            phase: stillWorking ? NEEDLE_PHASES.SEARCHING : NEEDLE_PHASES.IDLE,
            clientWaiting: stillWorking ? cur.clientWaiting : false,
            serverDriven: true,
            activeTools: nextTools,
            lastTool: { name, ok },
            lockReason: null,
          };
        }

        return {
          ...cur,
          phase: NEEDLE_PHASES.LOCKING,
          serverDriven: true,
          activeTools: nextTools,
          lastTool: { name, ok },
          lockReason: "tool",
          lockSeq: cur.lockSeq + 1,
        };
      }

      return cur;
    }

    case "REPLY_ARRIVED": {
      const waiting =
        cur.phase === NEEDLE_PHASES.SEARCHING ||
        cur.phase === NEEDLE_PHASES.SLOW ||
        cur.phase === NEEDLE_PHASES.STALLED ||
        (cur.phase === NEEDLE_PHASES.LOCKING && cur.lockReason !== "reply");

      if (!waiting) {
        return {
          ...cur,
          phase: NEEDLE_PHASES.IDLE,
          clientWaiting: false,
          thinkingOn: false,
          activeTools: [],
          lockReason: null,
        };
      }

      if (instant) {
        return {
          ...cur,
          phase: NEEDLE_PHASES.IDLE,
          clientWaiting: false,
          thinkingOn: false,
          activeTools: [],
          lockReason: null,
        };
      }

      return {
        ...cur,
        phase: NEEDLE_PHASES.LOCKING,
        clientWaiting: false,
        thinkingOn: false,
        activeTools: [],
        lockReason: "reply",
        lockSeq: cur.lockSeq + 1,
      };
    }

    case "LOCK_DONE": {
      if (cur.phase !== NEEDLE_PHASES.LOCKING) return cur;

      if (cur.lockReason === "tool") {
        const keepSearching =
          cur.activeTools.length > 0 || cur.thinkingOn || cur.clientWaiting;
        return {
          ...cur,
          phase: keepSearching ? NEEDLE_PHASES.SEARCHING : NEEDLE_PHASES.IDLE,
          lockReason: null,
        };
      }

      return {
        ...cur,
        phase: NEEDLE_PHASES.IDLE,
        clientWaiting: false,
        lockReason: null,
      };
    }

    case "DISCONNECT":
    case "RESET":
      return createChatRouteState();

    default:
      return cur;
  }
}

/**
 * Returns the primary running tool name (most recently started) or null.
 */
export function getActiveToolName(state) {
  const list = state?.activeTools;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list[list.length - 1];
}

/**
 * Whether client-side fallback slow/stall timers should stay active.
 */
export function shouldRunFallbackTimers(state) {
  if (!state) return false;
  return (
    Boolean(state.clientWaiting) &&
    !state.serverDriven &&
    (state.phase === NEEDLE_PHASES.SEARCHING ||
      state.phase === NEEDLE_PHASES.SLOW)
  );
}
