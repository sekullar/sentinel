import {
  buildVoiceWsUrl,
  computeFloatRms,
  decodePcm16LE,
  normalizeRmsLevel,
  parseVoiceServerMessage,
  PLAYBACK_SAMPLE_RATE,
  serializeConfirmReply,
  serializeStartMessage,
  serializeStopMessage,
} from "./voiceProtocol.js";

const JITTER_BUFFER_SEC = 0.1; // ~100 ms jitter buffer for gapless 24 kHz playback
const SERVER_LEVEL_STALE_MS = 300;
const WORKLET_URL = "/voice-capture-worklet.js";

const WORKLET_FALLBACK_SOURCE = `
const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 480;
class SentinelVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._idx = 0;
    this._sumSq = 0;
    this._phase = 0;
    this._prev = 0;
    this._lp = 0;
    this._ratio = sampleRate / TARGET_RATE;
    this._alpha = sampleRate > TARGET_RATE ? (1/sampleRate)/((1/(2*Math.PI*7200))+(1/sampleRate)) : 1;
  }
  _push(s) {
    const c = s < -1 ? -1 : s > 1 ? 1 : s;
    this._sumSq += c * c;
    this._out[this._idx++] = c < 0 ? Math.round(c * 32768) : Math.round(c * 32767);
    if (this._idx >= CHUNK_SAMPLES) {
      const rms = Math.sqrt(this._sumSq / CHUNK_SAMPLES);
      const buf = new ArrayBuffer(CHUNK_SAMPLES * 2);
      const dv = new DataView(buf);
      for (let i = 0; i < CHUNK_SAMPLES; i++) dv.setInt16(i * 2, this._out[i], true);
      this.port.postMessage({ pcm: buf, rms }, [buf]);
      this._idx = 0;
      this._sumSq = 0;
    }
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const len = ch.length;
    if (Math.abs(this._ratio - 1) < 1e-4) {
      for (let i = 0; i < len; i++) this._push(ch[i]);
      return true;
    }
    const f = new Float32Array(len);
    let lp = this._lp;
    for (let i = 0; i < len; i++) { lp += this._alpha * (ch[i] - lp); f[i] = lp; }
    this._lp = lp;
    let pos = this._phase;
    while (pos < len) {
      const i = Math.floor(pos);
      const fr = pos - i;
      const s0 = i === 0 ? this._prev : f[i - 1];
      this._push(s0 + (f[i] - s0) * fr);
      pos += this._ratio;
    }
    this._phase = pos - len;
    this._prev = f[len - 1];
    return true;
  }
}
registerProcessor("sentinel-voice-capture", SentinelVoiceCaptureProcessor);
`;

function mapMediaErrorCode(err) {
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

export function createVoiceClient({
  onState,
  onLevel,
  onTranscript,
  onConfirm,
  onTool,
  onCloseRequest,
  onMicActivity,
  onError,
  onDisconnect,
  isMuted,
  language = "auto",
  WebSocketCtor = typeof WebSocket !== "undefined" ? WebSocket : null,
  wsUrl = buildVoiceWsUrl(),
}) {
  let disposed = false;
  let closedByClient = false;
  let serverErrorReceived = false;
  let currentState = "idle";
  let lastServerLevelAt = 0;

  let stream = null;
  let audioCtx = null;
  let sourceNode = null;
  let workletNode = null;
  let sinkGain = null;
  let ws = null;

  // Seamless 24 kHz playback queue
  let nextPlayTime = 0;
  const activeSources = new Set();

  function stopPlaybackQueue() {
    activeSources.forEach((node) => {
      try {
        node.onended = null;
        node.stop();
        node.disconnect();
      } catch {
        // Ignore already-stopped nodes
      }
    });
    activeSources.clear();
    nextPlayTime = 0;
  }

  function enqueuePcm24k(arrayBuffer) {
    if (disposed || !audioCtx || audioCtx.state === "closed") return;

    const samples = decodePcm16LE(arrayBuffer);
    if (samples.length === 0) return;

    // Fallback output level if server hasn't sent a recent level frame
    if (performance.now() - lastServerLevelAt > SERVER_LEVEL_STALE_MS) {
      onLevel?.(normalizeRmsLevel(computeFloatRms(samples)));
    }

    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }

    const audioBuffer = audioCtx.createBuffer(
      1,
      samples.length,
      PLAYBACK_SAMPLE_RATE,
    );
    audioBuffer.copyToChannel(samples, 0);

    const node = audioCtx.createBufferSource();
    node.buffer = audioBuffer;
    node.connect(audioCtx.destination);

    const now = audioCtx.currentTime;
    if (nextPlayTime < now + 0.015) {
      nextPlayTime = now + JITTER_BUFFER_SEC;
    }

    const startAt = nextPlayTime;
    nextPlayTime = startAt + audioBuffer.duration;

    activeSources.add(node);
    node.onended = () => {
      activeSources.delete(node);
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect error
      }
    };

    try {
      node.start(startAt);
    } catch {
      activeSources.delete(node);
    }
  }

  function releaseAudioResources() {
    stopPlaybackQueue();

    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch {
        // Ignore
      }
      workletNode = null;
    }

    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore
      }
      sourceNode = null;
    }

    if (sinkGain) {
      try {
        sinkGain.disconnect();
      } catch {
        // Ignore
      }
      sinkGain = null;
    }

    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      });
      stream = null;
    }

    if (audioCtx) {
      const ctxToClose = audioCtx;
      audioCtx = null;
      ctxToClose.close().catch(() => {});
    }
  }

  async function loadCaptureWorklet(ctx) {
    try {
      await ctx.audioWorklet.addModule(WORKLET_URL);
      return;
    } catch {
      // Fallback to Blob URL if static path cannot be loaded
      const blob = new Blob([WORKLET_FALLBACK_SOURCE], {
        type: "application/javascript",
      });
      const blobUrl = URL.createObjectURL(blob);
      try {
        await ctx.audioWorklet.addModule(blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    }
  }

  function handleServerText(raw) {
    const msg = parseVoiceServerMessage(raw);
    if (!msg) return;

    switch (msg.type) {
      case "state":
        currentState = msg.state;
        // Barge-in: flush queued TTS playback immediately when server enters listening
        if (msg.state === "listening") {
          stopPlaybackQueue();
        } else if (msg.state === "idle" || msg.state === "thinking") {
          onLevel?.(0);
        }
        onState?.(msg.state);
        break;
      case "level":
        lastServerLevelAt = performance.now();
        onLevel?.(msg.v);
        break;
      case "transcript":
        onTranscript?.(msg.text, {
          final: msg.final,
          role: msg.role,
          delta: msg.delta,
        });
        break;
      case "confirm":
        onConfirm?.({ id: msg.id, text: msg.text });
        break;
      case "thinking":
        if (msg.on) {
          currentState = "thinking";
          onLevel?.(0);
          onState?.("thinking");
        } else if (currentState === "thinking") {
          currentState = "idle";
          onState?.("idle");
        }
        break;
      case "tool":
        onTool?.({ name: msg.name, status: msg.status });
        break;
      case "close": {
        // Asistan veda etti: kuyruktaki ses bitince paneli kapat.
        const remaining =
          audioCtx && audioCtx.state !== "closed"
            ? Math.max(0, nextPlayTime - audioCtx.currentTime)
            : 0;
        const delayMs = Math.min(5000, remaining * 1000 + 300);
        setTimeout(() => {
          if (!disposed) onCloseRequest?.();
        }, delayMs);
        break;
      }
      case "error":
        serverErrorReceived = true;
        onError?.({ code: "server", message: msg.text });
        break;
      default:
        break;
    }
  }

  async function start() {
    if (disposed) return;

    // Client only sets idle while connecting; all subsequent states come from server
    currentState = "idle";
    onState?.("idle");
    onLevel?.(0);

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      onError?.({ code: "micUnsupported" });
      return;
    }

    const AudioContextCtor =
      typeof window !== "undefined" &&
      (window.AudioContext || window.webkitAudioContext);
    if (!AudioContextCtor) {
      onError?.({ code: "audioUnsupported" });
      return;
    }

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
      if (!disposed) {
        onError?.({ code: mapMediaErrorCode(err) });
      }
      return;
    }

    if (disposed) {
      releaseAudioResources();
      return;
    }

    try {
      audioCtx = new AudioContextCtor();
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      if (!audioCtx.audioWorklet) {
        throw new Error("AudioWorklet unsupported");
      }
      await loadCaptureWorklet(audioCtx);
    } catch {
      releaseAudioResources();
      if (!disposed) {
        onError?.({ code: "audioUnsupported" });
      }
      return;
    }

    if (disposed) {
      releaseAudioResources();
      return;
    }

    try {
      sourceNode = audioCtx.createMediaStreamSource(stream);
      workletNode = new AudioWorkletNode(audioCtx, "sentinel-voice-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      // Route through zero-gain sink so AudioWorklet stays pulled without mic loopback
      sinkGain = audioCtx.createGain();
      sinkGain.gain.value = 0;
      sourceNode.connect(workletNode);
      workletNode.connect(sinkGain);
      sinkGain.connect(audioCtx.destination);
    } catch {
      releaseAudioResources();
      if (!disposed) {
        onError?.({ code: "audioUnsupported" });
      }
      return;
    }

    workletNode.port.onmessage = (event) => {
      if (disposed) return;
      const data = event.data;
      if (!data || !data.pcm) return;

      const mutedNow = Boolean(isMuted?.());
      if (currentState === "listening") {
        onLevel?.(mutedNow ? 0 : normalizeRmsLevel(data.rms));
        if (!mutedNow && data.rms >= 0.032) {
          onMicActivity?.(data.rms);
        }
      }

      if (!mutedNow && ws && ws.readyState === WebSocketCtor.OPEN) {
        try {
          ws.send(data.pcm);
        } catch {
          // Ignore transient send failures; onclose handles teardown
        }
      }
    };

    if (!WebSocketCtor) {
      releaseAudioResources();
      onError?.({ code: "wsDisconnected" });
      return;
    }

    try {
      ws = new WebSocketCtor(wsUrl);
      ws.binaryType = "arraybuffer";
    } catch {
      releaseAudioResources();
      if (!disposed) {
        onError?.({ code: "wsDisconnected" });
      }
      return;
    }

    ws.onopen = () => {
      if (disposed || !ws) return;
      try {
        ws.send(serializeStartMessage(language));
      } catch {
        // Handled by close/error
      }
    };

    ws.onmessage = (event) => {
      if (disposed) return;
      if (typeof event.data === "string") {
        handleServerText(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        enqueuePcm24k(event.data);
      } else if (event.data && typeof event.data.arrayBuffer === "function") {
        event.data
          .arrayBuffer()
          .then((buf) => {
            if (!disposed) enqueuePcm24k(buf);
          })
          .catch(() => {});
      }
    };

    ws.onerror = () => {
      // Wait for onclose to report cleanly (server may send error frame first)
    };

    ws.onclose = () => {
      ws = null;
      releaseAudioResources();
      onLevel?.(0);
      if (!disposed && !closedByClient) {
        if (!serverErrorReceived) {
          onDisconnect?.();
        }
      }
    };
  }

  function sendConfirmReply(id, ok) {
    if (!ws || ws.readyState !== WebSocketCtor.OPEN) return false;
    try {
      ws.send(serializeConfirmReply(id, ok));
      return true;
    } catch {
      return false;
    }
  }

  function stop() {
    if (disposed) return;
    disposed = true;
    closedByClient = true;

    if (ws) {
      const socket = ws;
      ws = null;
      try {
        if (socket.readyState === WebSocketCtor.OPEN) {
          socket.send(serializeStopMessage());
        }
      } catch {
        // Ignore
      }
      try {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      } catch {
        // Ignore
      }
    }

    releaseAudioResources();
    onLevel?.(0);
  }

  return {
    start,
    stop,
    sendConfirmReply,
  };
}
