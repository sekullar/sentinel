/**
 * Pure Electron global shortcut accelerator helpers and desktop wake-toggle bridge.
 * Shared by RailDrawer (capture UI), App (IPC sync), and Node unit tests.
 */

export const DEFAULT_WAKE_SHORTCUT = "CommandOrControl+Alt+Space";
export const MAX_ACCELERATOR_PARTS = 4;

const MODIFIER_MAP = Object.freeze({
  commandorcontrol: { group: "ctrl", token: "CommandOrControl" },
  cmdorctrl: { group: "ctrl", token: "CommandOrControl" },
  control: { group: "ctrl", token: "Control" },
  ctrl: { group: "ctrl", token: "Control" },
  alt: { group: "alt", token: "Alt" },
  option: { group: "alt", token: "Alt" },
  altgr: { group: "alt", token: "AltGr" },
  shift: { group: "shift", token: "Shift" },
  super: { group: "super", token: "Super" },
  meta: { group: "super", token: "Super" },
  command: { group: "cmd", token: "Command" },
  cmd: { group: "cmd", token: "Command" },
});

const MODIFIER_ONLY_KEYS = new Set([
  "Control",
  "Alt",
  "Shift",
  "Meta",
  "AltGraph",
  "OS",
  "Super",
  "Hyper",
  "Dead",
  "Process",
]);

function normalizeMainKeyToken(token) {
  if (typeof token !== "string" || !token) return null;
  if (/^[a-z]$/i.test(token)) return token.toUpperCase();
  if (/^[0-9]$/.test(token)) return token;
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(token)) return token.toUpperCase();
  if (/^space$/i.test(token)) return "Space";
  return null;
}

/**
 * Validates and normalizes an Electron globalShortcut accelerator string.
 * Empty string "" is valid (means shortcut disabled).
 * Non-empty requires 1..3 unique modifiers + 1 main key (A-Z, 0-9, F1-F24, Space),
 * with at most MAX_ACCELERATOR_PARTS (4) parts total.
 */
export function validateAccelerator(raw) {
  if (typeof raw !== "string") {
    return { valid: false, reason: "type" };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { valid: true, normalized: "" };
  }
  if (trimmed.length > 64 || /\s/.test(trimmed)) {
    return { valid: false, reason: "format" };
  }

  const parts = trimmed.split("+");
  if (parts.length < 2) {
    return { valid: false, reason: "modifier_required" };
  }
  if (parts.length > MAX_ACCELERATOR_PARTS) {
    return { valid: false, reason: "too_many_parts" };
  }

  const usedGroups = new Set();
  const modifiers = [];
  let mainKey = null;

  for (const part of parts) {
    if (!part) return { valid: false, reason: "empty_part" };
    const mod = MODIFIER_MAP[part.toLowerCase()];
    if (mod) {
      if (usedGroups.has(mod.group)) {
        return { valid: false, reason: "duplicate_modifier" };
      }
      usedGroups.add(mod.group);
      modifiers.push(mod.token);
      continue;
    }

    if (mainKey !== null) {
      return { valid: false, reason: "multiple_keys" };
    }
    const keyToken = normalizeMainKeyToken(part);
    if (!keyToken) {
      return { valid: false, reason: "unsupported_key" };
    }
    mainKey = keyToken;
  }

  if (modifiers.length === 0) {
    return { valid: false, reason: "modifier_required" };
  }
  if (mainKey === null) {
    return { valid: false, reason: "key_required" };
  }

  return {
    valid: true,
    normalized: [...modifiers, mainKey].join("+"),
  };
}

export function isValidAccelerator(raw) {
  return validateAccelerator(raw).valid;
}

function extractMainKeyFromEvent(event) {
  const code = typeof event?.code === "string" ? event.code : "";
  if (code) {
    if (code === "Space") return "Space";
    const keyMatch = /^Key([A-Z])$/.exec(code);
    if (keyMatch) return keyMatch[1];
    const digitMatch = /^Digit([0-9])$/.exec(code);
    if (digitMatch) return digitMatch[1];
    const fnMatch = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
    if (fnMatch) return `F${fnMatch[1]}`;
  }

  const key = typeof event?.key === "string" ? event.key : "";
  if (!key) return null;
  if (key === " " || key === "Spacebar" || /^space$/i.test(key)) {
    return "Space";
  }
  return normalizeMainKeyToken(key);
}

/**
 * Converts a browser KeyboardEvent (or plain event-like object) captured during
 * shortcut recording into an action + canonical Electron accelerator.
 *
 * Returns:
 * - { action: "cancel" } on Escape
 * - { action: "clear", accelerator: "" } on unmodified Backspace/Delete
 * - { action: "ignore" } on modifier-only presses
 * - { action: "invalid", reason } on unsupported or modifierless keys / >4 parts
 * - { action: "set", accelerator } on valid shortcut combo
 */
export function eventToAccelerator(event, platform = "win32") {
  const key = typeof event?.key === "string" ? event.key : "";
  const code = typeof event?.code === "string" ? event.code : "";
  const hasAnyModifier = Boolean(
    event?.ctrlKey || event?.altKey || event?.shiftKey || event?.metaKey,
  );

  if (key === "Escape" || code === "Escape") {
    return { action: "cancel" };
  }

  if (
    !hasAnyModifier &&
    (key === "Backspace" ||
      key === "Delete" ||
      code === "Backspace" ||
      code === "Delete")
  ) {
    return { action: "clear", accelerator: "" };
  }

  if (MODIFIER_ONLY_KEYS.has(key)) {
    return { action: "ignore" };
  }

  const modifiers = [];
  if (platform === "darwin") {
    if (event?.metaKey) modifiers.push("CommandOrControl");
    if (event?.ctrlKey) modifiers.push("Control");
    if (event?.altKey) modifiers.push("Alt");
    if (event?.shiftKey) modifiers.push("Shift");
  } else {
    if (event?.ctrlKey) modifiers.push("CommandOrControl");
    if (event?.altKey) modifiers.push("Alt");
    if (event?.shiftKey) modifiers.push("Shift");
    if (event?.metaKey) modifiers.push("Super");
  }

  if (modifiers.length === 0) {
    return { action: "invalid", reason: "modifier_required" };
  }

  const mainKey = extractMainKeyFromEvent(event);
  if (!mainKey) {
    return { action: "invalid", reason: "unsupported_key" };
  }

  const parts = [...modifiers, mainKey];
  if (parts.length > MAX_ACCELERATOR_PARTS) {
    return { action: "invalid", reason: "too_many_parts" };
  }

  const candidate = parts.join("+");
  const check = validateAccelerator(candidate);
  if (!check.valid) {
    return { action: "invalid", reason: check.reason || "invalid" };
  }

  return { action: "set", accelerator: check.normalized };
}

/**
 * Formats an Electron accelerator string for human display in the UI button.
 */
export function formatAcceleratorForDisplay(accelerator, platform = "win32") {
  if (typeof accelerator !== "string") return "";
  const trimmed = accelerator.trim();
  if (!trimmed) return "";

  const isMac = platform === "darwin";
  return trimmed
    .split("+")
    .map((part) => {
      switch (part.toLowerCase()) {
        case "commandorcontrol":
        case "cmdorctrl":
          return isMac ? "Cmd" : "Ctrl";
        case "control":
        case "ctrl":
          return "Ctrl";
        case "alt":
        case "option":
          return isMac ? "Option" : "Alt";
        case "super":
        case "meta":
          return isMac ? "Cmd" : "Win";
        case "command":
        case "cmd":
          return "Cmd";
        default:
          return part;
      }
    })
    .join("+");
}

/**
 * Connects a desktop bridge (window.sentinelDesktop or test double) to wake state:
 * - Reports initial wake state via reportWakeState
 * - Subscribes to onWakeToggle to flip enabled state, sync storage/hook,
 *   report the new state, and trigger UI feedback (toast)
 * - Deduplicates consecutive identical reportWakeState calls
 */
export function createDesktopWakeBridge(
  desktop,
  { getEnabled, setEnabled, onToggled } = {},
) {
  let lastReported = null;

  function report(on) {
    const next = Boolean(on);
    if (lastReported === next) return;
    lastReported = next;
    try {
      desktop?.reportWakeState?.(next);
    } catch {
      // Never crash renderer if IPC bridge fails
    }
  }

  if (typeof getEnabled === "function") {
    report(getEnabled());
  }

  let unsubscribe = null;
  if (typeof desktop?.onWakeToggle === "function") {
    try {
      const cleanup = desktop.onWakeToggle(() => {
        const current = typeof getEnabled === "function" ? Boolean(getEnabled()) : false;
        const next = !current;
        if (typeof setEnabled === "function") {
          setEnabled(next);
        }
        report(next);
        if (typeof onToggled === "function") {
          onToggled(next);
        }
      });
      if (typeof cleanup === "function") {
        unsubscribe = cleanup;
      }
    } catch {
      unsubscribe = null;
    }
  }

  return {
    report,
    dispose() {
      if (typeof unsubscribe === "function") {
        try {
          unsubscribe();
        } catch {
          // Ignore unsubscribe errors on teardown
        }
        unsubscribe = null;
      }
    },
  };
}
