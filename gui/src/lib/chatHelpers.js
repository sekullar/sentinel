/**
 * Pure chat logic for Sentinel GUI Stage 2 (GOREV_12):
 * - Time-of-day greeting selection
 * - Consecutive same-role message grouping
 * - Safe, zero-dependency markdown/block text parser (paragraphs, lists, headings, code fences)
 * - Honest searching-needle finite state machine (idle -> searching -> slow -> stalled -> locking)
 */

import { DUR } from "./motion.js";

export const NEEDLE_SLOW_AT_MS = 8_000;
export const NEEDLE_STALL_AT_MS = 60_000;
export const NEEDLE_LOCK_MS = DUR.lock;

// ---------- Greeting Time-of-Day ----------

/**
 * Selects greeting period based on local hour (0..23) or Date instance.
 * - 05..11 -> "morning"
 * - 12..17 -> "afternoon"
 * - 18..21 -> "evening"
 * - 22..04 -> "night"
 */
export function getGreetingPeriod(dateOrHour = new Date()) {
  let hour;
  if (typeof dateOrHour === "number") {
    hour = dateOrHour;
  } else if (dateOrHour instanceof Date && Number.isFinite(dateOrHour.getTime())) {
    hour = dateOrHour.getHours();
  } else {
    hour = new Date().getHours();
  }

  if (!Number.isFinite(hour)) return "afternoon";
  const normalized = ((Math.floor(hour) % 24) + 24) % 24;

  if (normalized >= 5 && normalized < 12) return "morning";
  if (normalized >= 12 && normalized < 18) return "afternoon";
  if (normalized >= 18 && normalized < 22) return "evening";
  return "night";
}

// ---------- Consecutive Same-Role Message Grouping ----------

export function normalizeChatRole(role) {
  return role === "user" ? "user" : "assistant";
}

/**
 * Groups consecutive chat messages with the same role.
 * Preserves stable group identity based on the first message in each run.
 */
export function groupChatMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  const groups = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    const role = normalizeChatRole(msg.role);
    const prev = groups.length > 0 ? groups[groups.length - 1] : null;
    if (prev && prev.role === role) {
      prev.messages.push(msg);
    } else {
      groups.push({
        id: msg._id != null ? `grp-${msg._id}` : `grp-idx-${i}`,
        role,
        messages: [msg],
      });
    }
  }
  return groups;
}

// ---------- Safe Block & Inline Markdown Parser ----------

const UNORDERED_ITEM_RE = /^\s*[-*•]\s+(.*)$/;
const ORDERED_ITEM_RE = /^\s*\d+[.)]\s+(.*)$/;
const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const FENCE_OPEN_RE = /^\s*```([a-zA-Z0-9_+#.-]*)\s*$/;
const FENCE_CLOSE_RE = /^\s*```\s*$/;

/**
 * Splits message text into top-level blocks so assistant responses can render
 * code blocks, lists, headings, and paragraphs cleanly and stagger by block.
 */
export function parseMessageBlocks(text) {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines between blocks
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceOpen = line.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const lang = fenceOpen[1] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && FENCE_CLOSE_RE.test(lines[i])) {
        i += 1;
      }
      blocks.push({
        type: "code",
        lang,
        content: codeLines.join("\n"),
      });
      continue;
    }

    // 2. Heading (# / ## / ###)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        content: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // 3. Unordered list
    if (UNORDERED_ITEM_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(UNORDERED_ITEM_RE);
        if (!m) break;
        items.push(m[1]);
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // 4. Ordered list
    if (ORDERED_ITEM_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(ORDERED_ITEM_RE);
        if (!m) break;
        items.push(m[1]);
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // 5. Paragraph (accumulates contiguous plain lines until blank line or structural marker)
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (
        cur.trim() === "" ||
        FENCE_OPEN_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        UNORDERED_ITEM_RE.test(cur) ||
        ORDERED_ITEM_RE.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({
        type: "paragraph",
        content: paraLines.join("\n"),
      });
    }
  }

  return blocks;
}

const INLINE_TOKEN_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;

/**
 * Parses inline markdown tokens (`code`, **bold**, *italic*) safely without HTML.
 */
export function parseInlineTokens(text) {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }

  const tokens = [];
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;

  let match;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: "text", value: text.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push({ type: "code", value: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push({ type: "strong", value: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push({ type: "em", value: raw.slice(1, -1) });
    } else {
      tokens.push({ type: "text", value: raw });
    }
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: "text", value: text.slice(lastIndex) });
  }
  return tokens;
}

// ---------- Honest Searching Needle State Machine ----------

export const NEEDLE_PHASES = Object.freeze({
  IDLE: "idle",
  SEARCHING: "searching",
  SLOW: "slow",
  STALLED: "stalled",
  LOCKING: "locking",
});

/**
 * Pure finite-state transition function for the client-side waiting needle.
 * Honest lifecycle:
 *   idle -> searching (0..8s) -> slow (8..60s) -> stalled (>=60s, static)
 *   reply arrives -> locking (kilit tık) -> idle (then reply reveals)
 */
export function transitionNeedleState(phase, event) {
  const type = typeof event === "string" ? event : event?.type;

  switch (type) {
    case "SEND":
      return NEEDLE_PHASES.SEARCHING;

    case "TICK_SLOW":
      return phase === NEEDLE_PHASES.SEARCHING ? NEEDLE_PHASES.SLOW : phase;

    case "TICK_STALL":
      return phase === NEEDLE_PHASES.SEARCHING || phase === NEEDLE_PHASES.SLOW
        ? NEEDLE_PHASES.STALLED
        : phase;

    case "REPLY_ARRIVED": {
      if (
        phase === NEEDLE_PHASES.SEARCHING ||
        phase === NEEDLE_PHASES.SLOW ||
        phase === NEEDLE_PHASES.STALLED
      ) {
        return event?.instant ? NEEDLE_PHASES.IDLE : NEEDLE_PHASES.LOCKING;
      }
      return NEEDLE_PHASES.IDLE;
    }

    case "LOCK_DONE":
      return phase === NEEDLE_PHASES.LOCKING ? NEEDLE_PHASES.IDLE : phase;

    case "DISCONNECT":
    case "RESET":
      return NEEDLE_PHASES.IDLE;

    default:
      return phase;
  }
}

export function resolveNeedlePhaseForElapsed(elapsedMs) {
  const ms = Number(elapsedMs);
  if (!Number.isFinite(ms) || ms < 0) return NEEDLE_PHASES.SEARCHING;
  if (ms >= NEEDLE_STALL_AT_MS) return NEEDLE_PHASES.STALLED;
  if (ms >= NEEDLE_SLOW_AT_MS) return NEEDLE_PHASES.SLOW;
  return NEEDLE_PHASES.SEARCHING;
}

/** Single-needle rule: hide chat needle whenever the voice panel/dock is open. */
export function isNeedleVisible(phase, voiceOpen = false) {
  return !voiceOpen && phase !== NEEDLE_PHASES.IDLE;
}

/** Single-needle rule: header emblem pauses while the chat needle is actively sweeping. */
export function isNeedleActivelySearching(phase, voiceOpen = false) {
  return (
    !voiceOpen &&
    (phase === NEEDLE_PHASES.SEARCHING || phase === NEEDLE_PHASES.SLOW)
  );
}
