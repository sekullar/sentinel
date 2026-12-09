const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 480; // 30 ms at 16 kHz (960 bytes PCM16 LE)

class SentinelVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._outSamples = new Int16Array(CHUNK_SAMPLES);
    this._outIndex = 0;
    this._sumSq = 0;
    this._phase = 0;
    this._prevSample = 0;
    this._lpState = 0;
    this._ratio = sampleRate / TARGET_RATE;
    // Simple 1-pole low-pass coefficient for anti-aliasing when downsampling (>16kHz)
    if (sampleRate > TARGET_RATE) {
      const cutoff = 7200;
      const rc = 1 / (2 * Math.PI * cutoff);
      const dt = 1 / sampleRate;
      this._lpAlpha = dt / (rc + dt);
    } else {
      this._lpAlpha = 1;
    }
  }

  _pushSample(sample) {
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
    this._sumSq += clamped * clamped;
    this._outSamples[this._outIndex] =
      clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    this._outIndex += 1;

    if (this._outIndex >= CHUNK_SAMPLES) {
      const rms = Math.sqrt(this._sumSq / CHUNK_SAMPLES);
      const buf = new ArrayBuffer(CHUNK_SAMPLES * 2);
      const view = new DataView(buf);
      for (let i = 0; i < CHUNK_SAMPLES; i += 1) {
        view.setInt16(i * 2, this._outSamples[i], true);
      }
      this.port.postMessage({ pcm: buf, rms }, [buf]);
      this._outIndex = 0;
      this._sumSq = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const channel = input[0];
    const len = channel.length;
    const ratio = this._ratio;
    const alpha = this._lpAlpha;

    if (Math.abs(ratio - 1) < 1e-4) {
      for (let i = 0; i < len; i += 1) {
        this._pushSample(channel[i]);
      }
      return true;
    }

    // Low-pass filter + linear interpolation resampling to 16 kHz
    const filtered = new Float32Array(len);
    let lp = this._lpState;
    for (let i = 0; i < len; i += 1) {
      lp += alpha * (channel[i] - lp);
      filtered[i] = lp;
    }
    this._lpState = lp;

    let pos = this._phase;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? this._prevSample : filtered[idx - 1];
      const s1 = filtered[idx];
      this._pushSample(s0 + (s1 - s0) * frac);
      pos += ratio;
    }

    this._phase = pos - len;
    this._prevSample = filtered[len - 1];
    return true;
  }
}

registerProcessor("sentinel-voice-capture", SentinelVoiceCaptureProcessor);
