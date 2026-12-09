export const CAPTURE_SAMPLE_RATE = 16000;
export const PLAYBACK_SAMPLE_RATE = 24000;
export const CAPTURE_CHUNK_SAMPLES = 480; // 30 ms @ 16 kHz
export const CONFIRM_TIMEOUT_MS = 60_000;
export const MAX_TRANSCRIPT_ENTRIES = 30;

export const VALID_VOICE_STATES = new Set([
  "idle",
  "listening",
  "thinking",
  "speaking",
]);

export const VOICE_LANGUAGE_STORAGE_KEY = "sentinel-voice-language";

// Single constant list of selectable Live speech languages (easy to extend)
export const VOICE_LANGUAGES = Object.freeze([
  Object.freeze({ code: "auto", nativeLabel: null }),
  Object.freeze({ code: "tr", nativeLabel: "Türkçe" }),
  Object.freeze({ code: "en", nativeLabel: "English" }),
  Object.freeze({ code: "de", nativeLabel: "Deutsch" }),
  Object.freeze({ code: "es", nativeLabel: "Español" }),
  Object.freeze({ code: "fr", nativeLabel: "Français" }),
  Object.freeze({ code: "ar", nativeLabel: "العربية" }),
  Object.freeze({ code: "ru", nativeLabel: "Русский" }),
]);

export const VALID_VOICE_LANGUAGES = new Set(
  VOICE_LANGUAGES.map((entry) => entry.code),
);

export function normalizeVoiceLanguage(value) {
  const code = String(value ?? "").trim().toLowerCase();
  return VALID_VOICE_LANGUAGES.has(code) ? code : "auto";
}

export function clamp01(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num >= 1) return 1;
  return num;
}

export function normalizeRmsLevel(rms) {
  if (!Number.isFinite(rms) || rms <= 0.002) return 0;
  // Smooth perceptual boost so normal speech lands in ~0.25..0.95
  return clamp01(Math.pow(rms * 4.8, 0.78));
}

export function computeFloatRms(samples) {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

export function encodePcm16LE(floatSamples) {
  const len = floatSamples.length;
  const buf = new ArrayBuffer(len * 2);
  const view = new DataView(buf);
  for (let i = 0; i < len; i += 1) {
    const s = floatSamples[i] < -1 ? -1 : floatSamples[i] > 1 ? 1 : floatSamples[i];
    const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    view.setInt16(i * 2, int16, true);
  }
  return buf;
}

export function decodePcm16LE(arrayBuffer) {
  const byteLength = arrayBuffer.byteLength - (arrayBuffer.byteLength % 2);
  const sampleCount = byteLength >> 1;
  const out = new Float32Array(sampleCount);
  const view = new DataView(arrayBuffer, 0, byteLength);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function downsampleTo16k(floatSamples, inputSampleRate) {
  if (!floatSamples || floatSamples.length === 0) return new Float32Array(0);
  if (Math.abs(inputSampleRate - CAPTURE_SAMPLE_RATE) < 1) {
    return Float32Array.from(floatSamples);
  }

  const ratio = inputSampleRate / CAPTURE_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(floatSamples.length / ratio));
  const out = new Float32Array(outLen);

  // Simple 1-pole low-pass pre-filter to suppress aliasing
  const cutoff = 7200;
  const rc = 1 / (2 * Math.PI * cutoff);
  const dt = 1 / inputSampleRate;
  const alpha = inputSampleRate > CAPTURE_SAMPLE_RATE ? dt / (rc + dt) : 1;

  const filtered = new Float32Array(floatSamples.length);
  let lp = floatSamples[0];
  for (let i = 0; i < floatSamples.length; i += 1) {
    lp += alpha * (floatSamples[i] - lp);
    filtered[i] = lp;
  }

  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const nextIdx = Math.min(idx + 1, filtered.length - 1);
    const frac = pos - idx;
    out[i] = filtered[idx] + (filtered[nextIdx] - filtered[idx]) * frac;
  }

  return out;
}

export function buildVoiceWsUrl(loc = typeof window !== "undefined" ? window.location : null) {
  if (!loc) return "ws://127.0.0.1:8765/ws/voice";
  const proto = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${loc.host}/ws/voice`;
}

export function parseVoiceServerMessage(raw) {
  if (typeof raw !== "string") return null;
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return null;
  }

  switch (msg.type) {
    case "state":
      if (!VALID_VOICE_STATES.has(msg.state)) return null;
      return { type: "state", state: msg.state };
    case "level": {
      const v = Number(msg.v);
      if (!Number.isFinite(v)) return null;
      return { type: "level", v: clamp01(v) };
    }
    case "transcript":
      return {
        type: "transcript",
        text: msg.text == null ? "" : String(msg.text),
        final: Boolean(msg.final),
        role: msg.role === "assistant" ? "assistant" : "user",
        delta: msg.delta === true,
      };
    case "confirm":
      if (msg.id == null) return null;
      return {
        type: "confirm",
        id: String(msg.id),
        text: msg.text == null ? "" : String(msg.text),
      };
    case "thinking":
      if (typeof msg.on !== "boolean") return null;
      return { type: "thinking", on: msg.on };
    case "tool": {
      const name = msg.name == null ? "" : String(msg.name).trim();
      if (!name) return null;
      if (msg.status === "start" || msg.status === "ok" || msg.status === "error") {
        return { type: "tool", name, status: msg.status };
      }
      if (msg.state === "start") {
        return { type: "tool", name, status: "start" };
      }
      if (msg.state === "end") {
        return { type: "tool", name, status: msg.ok === false ? "error" : "ok" };
      }
      return null;
    }
    case "close":
      return { type: "close" };
    case "error":
      return {
        type: "error",
        text: msg.text == null ? "" : String(msg.text),
      };
    default:
      return null;
  }
}

export function serializeStartMessage(language = "auto") {
  return JSON.stringify({
    type: "start",
    language: normalizeVoiceLanguage(language),
  });
}

export function serializeStopMessage() {
  return JSON.stringify({ type: "stop" });
}

export function serializeConfirmReply(id, ok) {
  return JSON.stringify({ type: "confirm_reply", id: String(id), ok: Boolean(ok) });
}

export function applyToolStatusUpdate(prev, event) {
  const list = Array.isArray(prev) ? prev : [];
  if (!event || typeof event.name !== "string" || !event.name) return list;
  const status =
    event.status ||
    (event.state === "start"
      ? "start"
      : event.state === "end"
        ? event.ok === false
          ? "error"
          : "ok"
        : null);
  if (status === "start") {
    return [...list, event.name];
  }
  if (status === "ok" || status === "error") {
    const idx = list.indexOf(event.name);
    if (idx === -1) return list;
    const next = list.slice();
    next.splice(idx, 1);
    return next;
  }
  return list;
}

export function applyTranscriptUpdate(
  prev,
  text,
  options = {},
  {
    defaultRole = "user",
    nextId = () => 1,
    maxEntries = MAX_TRANSCRIPT_ENTRIES,
  } = {},
) {
  const list = Array.isArray(prev) ? prev : [];
  const safeText = text == null ? "" : String(text);
  const isFinal = Boolean(options && options.final);
  const isDelta = Boolean(options && options.delta === true);
  const explicitRole =
    options && (options.role === "user" || options.role === "assistant")
      ? options.role
      : null;
  const role = explicitRole || defaultRole;

  if (options && options.clear && !safeText.trim()) {
    return [];
  }

  if (isDelta) {
    // Delta mode: append chunk verbatim (preserving leading/trailing spaces) to the last open line of same role.
    // Empty text + final:true closes the open line without altering its text; silence never deletes lines.
    if (safeText === "") {
      if (!isFinal || list.length === 0) return list;
      const last = list[list.length - 1];
      if (last && !last.final && last.role === role) {
        const next = list.slice();
        next[next.length - 1] = { ...last, final: true };
        return next;
      }
      return list;
    }

    const next = list.slice();
    const last = next.length > 0 ? next[next.length - 1] : null;
    if (last && !last.final && last.role === role) {
      next[next.length - 1] = {
        ...last,
        text: last.text + safeText,
        final: isFinal,
      };
    } else {
      next.push({
        id: nextId(),
        text: safeText,
        final: isFinal,
        role,
      });
    }
    return next.length > maxEntries ? next.slice(-maxEntries) : next;
  }

  // Legacy / non-delta replace mode (?voicedemo=1 and direct SentinelVoiceUI.setTranscript calls)
  if (!safeText.trim()) {
    if (list.length === 0) return list;
    const last = list[list.length - 1];
    return last && !last.final ? list.slice(0, -1) : list;
  }

  const next = list.slice();
  const last = next.length > 0 ? next[next.length - 1] : null;
  if (last && !last.final && last.role === role) {
    next[next.length - 1] = {
      ...last,
      text: safeText,
      final: isFinal,
    };
  } else {
    next.push({
      id: nextId(),
      text: safeText,
      final: isFinal,
      role,
    });
  }
  return next.length > maxEntries ? next.slice(-maxEntries) : next;
}
