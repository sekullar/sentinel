/**
 * Dedicated low-CPU AudioWorklet processor & pure testable energy gate for wake-word detection.
 *
 * Key CPU-saving guarantees:
 * - Computes frame RMS inside the AudioWorklet; emits ZERO postMessages during silence.
 * - Keeps a ~300 ms raw circular pre-roll ring buffer (zero resampling during silence).
 * - Requires sustained speech (~120 ms attack) above an adaptive noise-floor threshold
 *   (with ~1 s initial ambient calibration and higher Lite-mode multiplier).
 * - Resamples to 16 kHz ONLY on active speech frames (and skips resampling altogether
 *   when the AudioContext already runs at 16 kHz).
 * - Emits `speech_end` after ~600-800 ms trailing silence so Vosk flushes final results
 *   and sleeps with zero worker activity until the next speech onset.
 * - Activates battery/game-friendly duty-cycle mode (short window every 5 s + boosted
 *   threshold) if continuous audio (TV/music) persists > 20 s.
 *
 * Exports `createWakeGate` so Node unit tests exercise the exact same gate code.
 */

const DEFAULTS = {
  sampleRate: 16000,
  targetSampleRate: 16000,
  preRollMs: 300,
  attackMs: 120,
  hangoverMs: 700,
  chunkMs: 100,
  calibrationMs: 1000,
  noiseFloorInit: 0.005,
  noiseFloorMin: 0.003,
  noiseFloorMax: 0.08,
  noiseFloorAlphaUp: 0.015,
  noiseFloorAlphaDown: 0.08,
  thresholdMultNormal: 2.6,
  thresholdMultLite: 3.8,
  minThresholdNormal: 0.014,
  minThresholdLite: 0.028,
  continuousLimitMs: 20_000,
  dutyCyclePeriodMs: 5000,
  dutyCycleWindowMs: 1500,
  dutyCycleThresholdBoost: 1.6,
  dutyCycleRecoveryMs: 2500,
  isLite: false,
  bypassGate: false,
};

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

export function createWakeGate(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const sampleRate = Math.max(8000, Number(cfg.sampleRate) || 16000);
  const targetSampleRate = Math.max(8000, Number(cfg.targetSampleRate) || 16000);
  const onAudio = typeof cfg.onAudio === "function" ? cfg.onAudio : null;
  const onSpeechEnd =
    typeof cfg.onSpeechEnd === "function" ? cfg.onSpeechEnd : null;

  const needsResample = Math.abs(sampleRate - targetSampleRate) >= 1;
  const ratio = sampleRate / targetSampleRate;
  // 1-pole anti-aliasing low-pass coefficient when downsampling (>16 kHz)
  let lpAlpha = 1;
  if (sampleRate > targetSampleRate) {
    const cutoff = Math.min(7200, targetSampleRate * 0.45);
    const rc = 1 / (2 * Math.PI * cutoff);
    const dt = 1 / sampleRate;
    lpAlpha = dt / (rc + dt);
  }

  // Fixed circular pre-roll ring buffer (stores raw samples at `sampleRate`, zero alloc in silence)
  const preRollCapacity = Math.max(
    1,
    Math.round((cfg.preRollMs / 1000) * sampleRate),
  );
  const preRollRing = new Float32Array(preRollCapacity);
  let preRollWrite = 0;
  let preRollCount = 0;

  // Fixed 16 kHz output chunk buffer (e.g., 100 ms = 1600 samples)
  const chunkSamples = Math.max(
    160,
    Math.round((cfg.chunkMs / 1000) * targetSampleRate),
  );
  const outBuf = new Float32Array(chunkSamples);
  let outIndex = 0;

  // Resampler state (used ONLY on active speech frames)
  let lpState = 0;
  let prevSample = 0;
  let phase = 0;
  let resampleScratch = needsResample ? new Float32Array(256) : null;

  // Adaptive threshold & calibration state
  let isLite = Boolean(cfg.isLite);
  let bypassGate = Boolean(cfg.bypassGate);
  let calibrated = cfg.calibrationMs <= 0;
  let calibrationElapsedMs = 0;
  let noiseFloorInitialized = false;
  let noiseFloor = clamp(
    cfg.noiseFloorInit,
    cfg.noiseFloorMin,
    cfg.noiseFloorMax,
  );

  // Speech gate & duty-cycle state
  let active = false;
  let attackAccumMs = 0;
  let silenceAccumMs = 0;
  let continuousSpeechMs = 0;
  let inDutyCycle = false;
  let dutyCycleTimerMs = 0;
  let dutyCycleRecoveryMsAcc = 0;
  let lastRms = 0;

  // Counters for diagnostics & unit testing
  let resampleCallCount = 0;
  let emittedChunkCount = 0;
  let speechEndCount = 0;

  function getBaseThreshold() {
    const mult = isLite ? cfg.thresholdMultLite : cfg.thresholdMultNormal;
    const minFloor = isLite ? cfg.minThresholdLite : cfg.minThresholdNormal;
    return Math.max(minFloor, noiseFloor * mult);
  }

  function getEffectiveThreshold() {
    const base = getBaseThreshold();
    return inDutyCycle ? base * cfg.dutyCycleThresholdBoost : base;
  }

  function resetResampler() {
    lpState = 0;
    prevSample = 0;
    phase = 0;
  }

  function writePreRoll(frame) {
    const len = frame.length;
    if (len >= preRollCapacity) {
      // Frame alone fills entire ring buffer
      const start = len - preRollCapacity;
      for (let i = 0; i < preRollCapacity; i += 1) {
        preRollRing[i] = frame[start + i];
      }
      preRollWrite = 0;
      preRollCount = preRollCapacity;
      return;
    }

    const firstPart = Math.min(len, preRollCapacity - preRollWrite);
    preRollRing.set(frame.subarray(0, firstPart), preRollWrite);
    const remaining = len - firstPart;
    if (remaining > 0) {
      preRollRing.set(frame.subarray(firstPart), 0);
      preRollWrite = remaining;
    } else {
      preRollWrite = (preRollWrite + firstPart) % preRollCapacity;
    }
    preRollCount = Math.min(preRollCapacity, preRollCount + len);
  }

  function pushOutputSample(sample) {
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    outBuf[outIndex] = clamped;
    outIndex += 1;
    if (outIndex >= chunkSamples) {
      const copy = new Float32Array(chunkSamples);
      copy.set(outBuf);
      outIndex = 0;
      emittedChunkCount += 1;
      onAudio?.(copy);
    }
  }

  function flushOutputBuffer() {
    if (outIndex <= 0) return;
    const tail = outBuf.slice(0, outIndex);
    outIndex = 0;
    emittedChunkCount += 1;
    onAudio?.(tail);
  }

  function feedSamplesToOutput(samples, count) {
    if (!needsResample) {
      for (let i = 0; i < count; i += 1) {
        pushOutputSample(samples[i]);
      }
      return;
    }

    resampleCallCount += 1;
    // Low-pass filter + linear interpolation resampling to targetSampleRate (16 kHz)
    // Done in-place using a local loop without allocating per-quantum arrays when small
    let lp = lpState;
    let pos = phase;
    let prev = prevSample;

    // Reuse pre-allocated scratch buffer (grows only if needed, zero per-quantum alloc)
    if (!resampleScratch || resampleScratch.length < count) {
      resampleScratch = new Float32Array(count);
    }
    const filtered = resampleScratch;
    for (let i = 0; i < count; i += 1) {
      lp += lpAlpha * (samples[i] - lp);
      filtered[i] = lp;
    }
    lpState = lp;

    while (pos < count) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? prev : filtered[idx - 1];
      const s1 = filtered[idx];
      pushOutputSample(s0 + (s1 - s0) * frac);
      pos += ratio;
    }

    phase = pos - count;
    prevSample = count > 0 ? filtered[count - 1] : prev;
  }

  function flushPreRollToOutput() {
    if (preRollCount <= 0) return;
    const raw = new Float32Array(preRollCount);
    const start = (preRollWrite - preRollCount + preRollCapacity) % preRollCapacity;
    const firstPart = Math.min(preRollCount, preRollCapacity - start);
    raw.set(preRollRing.subarray(start, start + firstPart), 0);
    const remaining = preRollCount - firstPart;
    if (remaining > 0) {
      raw.set(preRollRing.subarray(0, remaining), firstPart);
    }
    preRollCount = 0;
    preRollWrite = 0;

    resetResampler();
    if (!needsResample) {
      for (let i = 0; i < raw.length; i += 1) {
        const s = raw[i];
        raw[i] = s < -1 ? -1 : s > 1 ? 1 : s;
      }
      emittedChunkCount += 1;
      onAudio?.(raw);
      return;
    }

    // Downsample entire pre-roll in one pass and emit as a single IPC message
    resampleCallCount += 1;
    const count = raw.length;
    if (!resampleScratch || resampleScratch.length < count) {
      resampleScratch = new Float32Array(count);
    }
    const filtered = resampleScratch;
    let lp = lpState;
    for (let i = 0; i < count; i += 1) {
      lp += lpAlpha * (raw[i] - lp);
      filtered[i] = lp;
    }
    lpState = lp;

    const estLen = Math.ceil(count / ratio) + 1;
    const resampled = new Float32Array(estLen);
    let outPos = 0;
    let pos = phase;
    let prev = prevSample;
    while (pos < count && outPos < estLen) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? prev : filtered[idx - 1];
      const s1 = filtered[idx];
      const s = s0 + (s1 - s0) * frac;
      resampled[outPos] = s < -1 ? -1 : s > 1 ? 1 : s;
      outPos += 1;
      pos += ratio;
    }
    phase = pos - count;
    prevSample = count > 0 ? filtered[count - 1] : prev;

    if (outPos > 0) {
      emittedChunkCount += 1;
      onAudio?.(outPos === estLen ? resampled : resampled.slice(0, outPos));
    }
  }

  function enterActive(initialSpeechMs) {
    active = true;
    silenceAccumMs = 0;
    continuousSpeechMs = initialSpeechMs;
    flushPreRollToOutput();
  }

  function finishSpeechSegment() {
    flushOutputBuffer();
    resetResampler();
    active = false;
    attackAccumMs = 0;
    silenceAccumMs = 0;
    speechEndCount += 1;
    onSpeechEnd?.();
  }

  function updateNoiseFloor(rms, frameMs, duringCalibration) {
    if (!noiseFloorInitialized) {
      noiseFloorInitialized = true;
      noiseFloor = clamp(rms, cfg.noiseFloorMin, cfg.noiseFloorMax);
      return;
    }
    // Normalize EMA step to a 30 ms reference interval so behavior is sample-rate independent
    const stepScale = Math.min(1, frameMs / 30);
    const up = duringCalibration ? 0.12 : cfg.noiseFloorAlphaUp;
    const down = duringCalibration ? 0.25 : cfg.noiseFloorAlphaDown;
    const alpha = (rms < noiseFloor ? down : up) * stepScale;
    noiseFloor = clamp(
      noiseFloor + alpha * (rms - noiseFloor),
      cfg.noiseFloorMin,
      cfg.noiseFloorMax,
    );
  }

  function processFrame(frame) {
    if (!frame || frame.length === 0) return;
    const len = frame.length;
    const frameMs = (len / sampleRate) * 1000;

    // Bypass mode (used by settings "Test" button for instant unfiltered diagnostics)
    if (bypassGate) {
      feedSamplesToOutput(frame, len);
      return;
    }

    // Tight scalar RMS loop (no allocations)
    let sumSq = 0;
    for (let i = 0; i < len; i += 1) {
      const s = frame[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / len);
    lastRms = rms;

    // Initial ~1 s ambient noise calibration
    if (!calibrated) {
      writePreRoll(frame);
      updateNoiseFloor(rms, frameMs, true);
      calibrationElapsedMs += frameMs;
      if (calibrationElapsedMs >= cfg.calibrationMs) {
        calibrated = true;
      }
      return;
    }

    const baseThreshold = getBaseThreshold();

    // Duty-cycle protection mode (triggered after >20 s uninterrupted audio like TV/music)
    if (inDutyCycle) {
      // Check for sustained quiet to recover back to normal low-latency wake mode
      if (rms < baseThreshold) {
        updateNoiseFloor(rms, frameMs, false);
        dutyCycleRecoveryMsAcc += frameMs;
        if (dutyCycleRecoveryMsAcc >= cfg.dutyCycleRecoveryMs) {
          inDutyCycle = false;
          continuousSpeechMs = 0;
          dutyCycleTimerMs = 0;
          dutyCycleRecoveryMsAcc = 0;
          if (active) {
            finishSpeechSegment();
          } else {
            attackAccumMs = 0;
          }
          writePreRoll(frame);
          return;
        }
      } else {
        dutyCycleRecoveryMsAcc = 0;
      }

      const effectiveThreshold = baseThreshold * cfg.dutyCycleThresholdBoost;
      const sleepDurationMs = Math.max(
        0,
        cfg.dutyCyclePeriodMs - cfg.dutyCycleWindowMs,
      );
      dutyCycleTimerMs += frameMs;

      if (dutyCycleTimerMs < sleepDurationMs) {
        // Sleep phase: keep pre-roll warm, ZERO resampling, ZERO postMessage
        writePreRoll(frame);
        if (rms < effectiveThreshold) {
          attackAccumMs = 0;
        }
        return;
      }

      if (dutyCycleTimerMs < cfg.dutyCyclePeriodMs) {
        // Active short listening window inside 5 s cycle
        if (!active) {
          writePreRoll(frame);
          if (rms >= effectiveThreshold) {
            attackAccumMs += frameMs;
            if (attackAccumMs >= cfg.attackMs) {
              enterActive(attackAccumMs);
            }
          } else {
            attackAccumMs = 0;
          }
        } else {
          feedSamplesToOutput(frame, len);
          if (rms >= effectiveThreshold) {
            silenceAccumMs = 0;
          } else {
            silenceAccumMs += frameMs;
            if (silenceAccumMs >= cfg.hangoverMs) {
              finishSpeechSegment();
            }
          }
        }
        return;
      }

      // End of duty-cycle period -> close active window & return to sleep phase
      dutyCycleTimerMs -= cfg.dutyCyclePeriodMs;
      if (active) {
        finishSpeechSegment();
      } else {
        attackAccumMs = 0;
      }
      writePreRoll(frame);
      return;
    }

    // Normal mode
    if (!active) {
      writePreRoll(frame);
      if (rms >= baseThreshold) {
        attackAccumMs += frameMs;
        if (attackAccumMs >= cfg.attackMs) {
          enterActive(attackAccumMs);
        }
      } else {
        attackAccumMs = 0;
        updateNoiseFloor(rms, frameMs, false);
      }
      return;
    }

    // Active speech streaming (normal mode)
    continuousSpeechMs += frameMs;

    // Continuous noise (>20 s) -> switch to duty-cycle mode & sleep immediately
    if (continuousSpeechMs >= cfg.continuousLimitMs) {
      inDutyCycle = true;
      dutyCycleTimerMs = 0;
      dutyCycleRecoveryMsAcc = 0;
      finishSpeechSegment();
      writePreRoll(frame);
      return;
    }

    feedSamplesToOutput(frame, len);

    if (rms >= baseThreshold) {
      silenceAccumMs = 0;
    } else {
      silenceAccumMs += frameMs;
      if (silenceAccumMs >= cfg.hangoverMs) {
        continuousSpeechMs = 0;
        finishSpeechSegment();
      }
    }
  }

  function updateConfig(next = {}) {
    if (next.isLite !== undefined) {
      isLite = Boolean(next.isLite);
    }
    if (next.bypassGate !== undefined) {
      bypassGate = Boolean(next.bypassGate);
    }
  }

  function reset() {
    preRollWrite = 0;
    preRollCount = 0;
    outIndex = 0;
    resetResampler();
    active = false;
    attackAccumMs = 0;
    silenceAccumMs = 0;
    continuousSpeechMs = 0;
    inDutyCycle = false;
    dutyCycleTimerMs = 0;
    dutyCycleRecoveryMsAcc = 0;
  }

  function getState() {
    return {
      sampleRate,
      targetSampleRate,
      needsResample,
      calibrated,
      isLite,
      noiseFloor,
      baseThreshold: getBaseThreshold(),
      threshold: getEffectiveThreshold(),
      active,
      inDutyCycle,
      continuousSpeechMs,
      lastRms,
      resampleCallCount,
      emittedChunkCount,
      speechEndCount,
    };
  }

  return {
    processFrame,
    updateConfig,
    reset,
    getState,
  };
}

if (
  typeof AudioWorkletProcessor === "function" &&
  typeof registerProcessor === "function"
) {
  class SentinelWakeGateProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const opts = (options && options.processorOptions) || {};
      this._gate = createWakeGate({
        ...opts,
        sampleRate,
        onAudio: (samples) => {
          this.port.postMessage({ type: "audio", samples }, [samples.buffer]);
        },
        onSpeechEnd: () => {
          this.port.postMessage({ type: "speech_end" });
        },
      });
      this.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === "config") {
          this._gate.updateConfig(msg);
        } else if (msg.type === "reset") {
          this._gate.reset();
        }
      };
    }

    process(inputs) {
      const input = inputs[0];
      if (!input || input.length === 0 || !input[0]) {
        return true;
      }
      this._gate.processFrame(input[0]);
      return true;
    }
  }

  registerProcessor("sentinel-wake-gate", SentinelWakeGateProcessor);
}
