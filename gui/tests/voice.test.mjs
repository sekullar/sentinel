import assert from "node:assert/strict";
import {
  applyToolStatusUpdate,
  applyTranscriptUpdate,
  MAX_TRANSCRIPT_ENTRIES,
  normalizeVoiceLanguage,
  parseVoiceServerMessage,
  serializeStartMessage,
  VOICE_LANGUAGES,
  VOICE_LANGUAGE_STORAGE_KEY,
} from "../src/lib/voiceProtocol.js";
import {
  computeDialCanvasMetrics,
  createDialState,
  DIAL_CARDINAL_INDICES,
  DIAL_MAX_DPR,
  DIAL_TICK_COUNT,
  stepDial,
} from "../src/lib/voiceDialGeometry.js";
import {
  buildWakeGateConfig,
  buildWakeGrammar,
  expandWakePhraseVariants,
  findMatchedWakePhrase,
  getWakeEnergyThreshold,
  getWakeThresholdMultiplier,
  matchesWakePhrase,
  normalizeWakePhrase,
  parseWakePhrases,
  WAKE_CALIBRATION_MS,
  WAKE_CONTINUOUS_SPEECH_LIMIT_MS,
  WAKE_COOLDOWN_MS,
  WAKE_DEFAULT_PHRASE,
  WAKE_DUTY_CYCLE_PERIOD_MS,
  WAKE_DUTY_CYCLE_RECOVERY_SILENCE_MS,
  WAKE_DUTY_CYCLE_THRESHOLD_BOOST,
  WAKE_DUTY_CYCLE_WINDOW_MS,
  WAKE_ENERGY_THRESHOLD_LITE,
  WAKE_ENERGY_THRESHOLD_NORMAL,
  WAKE_MAX_PHRASES,
  WAKE_PARTIAL_THROTTLE_MS,
  WAKE_PRE_ROLL_MS,
  WAKE_SILENCE_HANGOVER_MS,
  WAKE_SPEECH_ATTACK_MS,
  WAKE_STORAGE_KEYS,
  WAKE_THRESHOLD_MULT_LITE,
  WAKE_THRESHOLD_MULT_NORMAL,
  WAKE_WORD_VARIANTS,
} from "../src/lib/wakeConfig.js";
import { createWakeController } from "../src/lib/wakeEngine.js";
import { createWakeGate } from "../public/wake-gate-worklet.js";

let seq = 0;
const nextId = () => {
  seq += 1;
  return seq;
};

// 1. parseVoiceServerMessage forwards delta flag properly
{
  const parsedDelta = parseVoiceServerMessage(
    JSON.stringify({
      type: "transcript",
      text: "Mer",
      final: false,
      role: "assistant",
      delta: true,
    }),
  );
  assert.deepEqual(parsedDelta, {
    type: "transcript",
    text: "Mer",
    final: false,
    role: "assistant",
    delta: true,
  });

  const parsedLegacy = parseVoiceServerMessage(
    JSON.stringify({
      type: "transcript",
      text: "Merhaba",
      final: true,
      role: "user",
    }),
  );
  assert.deepEqual(parsedLegacy, {
    type: "transcript",
    text: "Merhaba",
    final: true,
    role: "user",
    delta: false,
  });
}

// 2. Delta appending preserves spaces verbatim and closes cleanly on final:true empty frame
{
  let entries = [];
  entries = applyTranscriptUpdate(
    entries,
    "Mer",
    { role: "user", final: false, delta: true },
    { nextId },
  );
  entries = applyTranscriptUpdate(
    entries,
    "haba ",
    { role: "user", final: false, delta: true },
    { nextId },
  );
  entries = applyTranscriptUpdate(
    entries,
    "Sentinel",
    { role: "user", final: false, delta: true },
    { nextId },
  );

  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "Merhaba Sentinel");
  assert.equal(entries[0].final, false);
  assert.equal(entries[0].role, "user");

  // Silence / empty non-final delta must NOT erase open line
  entries = applyTranscriptUpdate(
    entries,
    "",
    { role: "user", final: false, delta: true },
    { nextId },
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "Merhaba Sentinel");

  // Closing frame (empty text + final:true) seals line without changing text
  entries = applyTranscriptUpdate(
    entries,
    "",
    { role: "user", final: true, delta: true },
    { nextId },
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "Merhaba Sentinel");
  assert.equal(entries[0].final, true);

  // Assistant 3-chunk delta turn starts a new line and preserves leading/trailing spaces
  entries = applyTranscriptUpdate(
    entries,
    "Selam",
    { role: "assistant", final: false, delta: true },
    { nextId },
  );
  entries = applyTranscriptUpdate(
    entries,
    ", na",
    { role: "assistant", final: false, delta: true },
    { nextId },
  );
  entries = applyTranscriptUpdate(
    entries,
    "sılsın?",
    { role: "assistant", final: false, delta: true },
    { nextId },
  );
  entries = applyTranscriptUpdate(
    entries,
    "",
    { role: "assistant", final: true, delta: true },
    { nextId },
  );

  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, "Merhaba Sentinel");
  assert.equal(entries[1].text, "Selam, nasılsın?");
  assert.equal(entries[1].final, true);
  assert.equal(entries[1].role, "assistant");

  // Duplicate closing frame is a no-op (never creates empty bubble)
  entries = applyTranscriptUpdate(
    entries,
    "",
    { role: "assistant", final: true, delta: true },
    { nextId },
  );
  assert.equal(entries.length, 2);
}

// 3. Legacy non-delta mode keeps replace behavior (?voicedemo=1 / direct API)
{
  let entries = [];
  entries = applyTranscriptUpdate(
    entries,
    "Bugün takvimimde...",
    { role: "user", final: false },
    { nextId },
  );
  entries = applyTranscriptUpdate(
    entries,
    "Bugün takvimimde neler var?",
    { role: "user", final: true },
    { nextId },
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "Bugün takvimimde neler var?");
  assert.equal(entries[0].final, true);
}

// 4. MAX_TRANSCRIPT_ENTRIES cap keeps the newest turns
{
  let entries = [];
  for (let i = 1; i <= MAX_TRANSCRIPT_ENTRIES + 8; i += 1) {
    entries = applyTranscriptUpdate(
      entries,
      `Satır ${i}`,
      { role: i % 2 === 0 ? "assistant" : "user", final: true, delta: true },
      { nextId },
    );
  }
  assert.equal(entries.length, MAX_TRANSCRIPT_ENTRIES);
  assert.equal(entries[0].text, "Satır 9");
  assert.equal(
    entries[entries.length - 1].text,
    `Satır ${MAX_TRANSCRIPT_ENTRIES + 8}`,
  );
}

console.log("voiceProtocol delta transcript tests: ALL PASSED");

// 5. VoiceDial 60-tick canvas geometry & non-clipping bounds verification across all states & high level
{
  assert.equal(DIAL_TICK_COUNT, 60, "VoiceDial must have 60 ticks");
  assert.deepEqual(DIAL_CARDINAL_INDICES, [0, 15, 30, 45]);
  assert.ok(DIAL_MAX_DPR <= 2, "DIAL_MAX_DPR must be <= 2");

  for (const dpr of [1, 1.5, 2, 3]) {
    const m = computeDialCanvasMetrics(280, dpr);
    assert.ok(m.dpr <= 2);
    assert.equal(m.backingPx, Math.round(m.visualCssPx * m.dpr));
    assert.ok(m.maxDrawRadius < m.center, "Dial ticks must stay inside canvas bounds");
    assert.ok(m.marginPx > 3);
  }

  let st = createDialState("idle");
  for (const mode of ["listening", "thinking", "speaking"]) {
    for (let i = 0; i < 15; i += 1) {
      st = stepDial(st, 1 / 30, { state: mode, level: 0.9 });
    }
    assert.equal(st.tickLengths.length, 60);
    assert.equal(st.tickAlphas.length, 60);
  }
  console.log("voiceDialGeometry 60-tick bounds & stepping: ALL PASSED");
}

// 6. Tool status frames & parallel active tool tracking (ADIM 1.4)
{
  const startMsg = parseVoiceServerMessage(
    JSON.stringify({ type: "tool", name: "calendar_create", status: "start" }),
  );
  assert.deepEqual(startMsg, {
    type: "tool",
    name: "calendar_create",
    status: "start",
  });
  assert.equal(
    parseVoiceServerMessage(
      JSON.stringify({ type: "tool", name: "calendar_create", status: "bad" }),
    ),
    null,
  );

  let active = [];
  active = applyToolStatusUpdate(active, { name: "calendar_create", status: "start" });
  active = applyToolStatusUpdate(active, { name: "battery_status", status: "start" });
  assert.deepEqual(active, ["calendar_create", "battery_status"]);
  active = applyToolStatusUpdate(active, { name: "calendar_create", status: "ok" });
  assert.deepEqual(active, ["battery_status"]);
  active = applyToolStatusUpdate(active, { name: "battery_status", status: "error" });
  assert.deepEqual(active, []);
  console.log("voiceProtocol tool badge tracking: ALL PASSED");
}

// 7. Wake word multi-phrase parsing, variants, grammar, matching & controller (GOREV 6 ADIM 1)
{
  // Legacy single-phrase compatibility (no comma/semicolon)
  assert.equal(normalizeWakePhrase("  Selam Sentinel!! ", "tr"), "selam sentinel");
  assert.equal(normalizeWakePhrase("İSTANBUL UYAN", "tr"), "istanbul uyan");
  assert.equal(
    normalizeWakePhrase("bir iki üç dört beş altı", "tr"),
    "bir iki üç dört",
  );
  assert.equal(normalizeWakePhrase("   !!!  ", "en"), WAKE_DEFAULT_PHRASE);
  assert.deepEqual(parseWakePhrases("uyan", "tr"), ["uyan"]);

  // Multi-phrase parsing: comma & semicolon separators, punctuation stripping, deduplication, 5-phrase cap
  assert.deepEqual(
    parseWakePhrases(
      "  Hey Sentinel!! , hey sentinal ; UYAN! , uyan ; Merhaba Asistan , Dinle Beni , Altinci Fazla ",
      "tr",
    ),
    ["hey sentinel", "hey sentinal", "uyan", "merhaba asistan", "dinle beni"],
  );
  assert.equal(
    parseWakePhrases("a, b, c, d, e, f, g", "en").length,
    WAKE_MAX_PHRASES,
  );
  assert.equal(
    normalizeWakePhrase("Hey Sentinel; hey sentinal, UYAN!!, uyan", "tr"),
    "hey sentinel, hey sentinal, uyan",
  );
  // Empty segments between delimiters are ignored
  assert.deepEqual(parseWakePhrases(" , ; uyan ; , ", "tr"), ["uyan"]);

  // Spelling variant table & expansion (extensible table, hidden from input)
  assert.ok(WAKE_WORD_VARIANTS.sentinel.includes("sentinel"));
  assert.ok(WAKE_WORD_VARIANTS.sentinel.includes("sentinal"));
  assert.ok(WAKE_WORD_VARIANTS.sentinel.includes("sent in el"));
  assert.ok(WAKE_WORD_VARIANTS.sentinel.includes("sentenel"));

  const expanded = expandWakePhraseVariants("hey sentinel");
  assert.deepEqual(expanded, [
    "hey sentinel",
    "hey sentinal",
    "hey sent in el",
    "hey sentenel",
  ]);
  // Custom extensible table works with arbitrary keywords
  const customExpanded = expandWakePhraseVariants("hey nova", {
    nova: ["nova", "no va", "nowa"],
  });
  assert.deepEqual(customExpanded, ["hey nova", "hey no va", "hey nowa"]);

  // Grammar generation: includes all phrases + automatic variants + "[unk]" (deduped)
  assert.deepEqual(buildWakeGrammar("hey jarvis", "en"), [
    "hey jarvis",
    "[unk]",
  ]);
  const trSentinelGrammar = buildWakeGrammar("selam sentinel, uyan", "tr");
  assert.deepEqual(trSentinelGrammar, [
    "selam sentinel",
    "selam sentinal",
    "selam sent in el",
    "selam sentenel",
    "uyan",
    "[unk]",
  ]);
  const multiEnGrammar = buildWakeGrammar("hey sentinel, hey sentinal, uyan", "en");
  assert.equal(multiEnGrammar[multiEnGrammar.length - 1], "[unk]");
  assert.equal(
    multiEnGrammar.filter((x) => x === "hey sentinal").length,
    1,
    "Duplicate variants must be deduplicated in grammar",
  );

  // Matching & exact matched variant reporting
  assert.equal(
    findMatchedWakePhrase("hey sentinel", "hey sentinel, uyan", "en"),
    "hey sentinel",
  );
  assert.equal(
    findMatchedWakePhrase("[unk] hey sentinal", "hey sentinel, uyan", "en"),
    "hey sentinal",
  );
  assert.equal(
    findMatchedWakePhrase("hey sent in el", "hey sentinel", "en"),
    "hey sent in el",
  );
  assert.equal(
    findMatchedWakePhrase("hey sentenel", "hey sentinel", "tr"),
    "hey sentenel",
  );
  assert.equal(
    findMatchedWakePhrase("uyan", "hey sentinel, uyan", "tr"),
    "uyan",
  );
  assert.equal(
    findMatchedWakePhrase("[unk]", "hey sentinel, uyan", "en"),
    null,
  );
  assert.equal(matchesWakePhrase("uyan", "hey sentinel, uyan", "tr"), true);
  assert.equal(matchesWakePhrase("[unk]", "hey sentinel", "en"), false);

  // Fake Recognizer controller tests: energy gate, Lite threshold, trigger, cooldown, partial throttle, sleep, pause on Live
  let clock = 10_000;
  const acceptedFrames = [];
  let finalResultRequests = 0;
  const triggers = [];
  const fakeRecognizer = {
    acceptWaveformFloat(samples, sr) {
      acceptedFrames.push({ len: samples.length, sr });
    },
    retrieveFinalResult() {
      finalResultRequests += 1;
    },
  };

  const ctrl = createWakeController({
    phrase: "selam sentinel, uyan",
    lang: "tr",
    isLite: false,
    now: () => clock,
    onTrigger: (info) => triggers.push(info),
  });
  ctrl.attachRecognizer(fakeRecognizer);
  assert.deepEqual(ctrl.getPhrases(), ["selam sentinel", "uyan"]);

  const chunk = new Float32Array(480);
  // Silence below threshold -> NOT fed
  assert.equal(ctrl.feedAudio(chunk, 0.002, 16000), false);
  assert.equal(acceptedFrames.length, 0);

  // Speech above threshold -> fed
  assert.equal(ctrl.feedAudio(chunk, WAKE_ENERGY_THRESHOLD_NORMAL + 0.01, 16000), true);
  assert.equal(acceptedFrames.length, 1);

  // Within hangover window -> still fed
  clock += 300;
  assert.equal(ctrl.feedAudio(chunk, 0.001, 16000), true);
  assert.equal(acceptedFrames.length, 2);

  // After hangover -> gated out again
  clock += 1000;
  assert.equal(ctrl.feedAudio(chunk, 0.001, 16000), false);
  assert.equal(acceptedFrames.length, 2);

  // Worklet-gated audio + speech_end sleep flushes retrieveFinalResult once
  assert.equal(ctrl.feedGatedAudio(chunk, 16000), true);
  assert.equal(ctrl.isSpeaking(), true);
  assert.equal(ctrl.flushSpeechEnd(), true);
  assert.equal(ctrl.isSpeaking(), false);
  assert.equal(finalResultRequests, 1);
  // Redundant flushSpeechEnd in sleep is a no-op
  assert.equal(ctrl.flushSpeechEnd(), false);
  assert.equal(finalResultRequests, 1);

  // Lite mode raises energy threshold & multiplier
  assert.ok(WAKE_ENERGY_THRESHOLD_LITE > WAKE_ENERGY_THRESHOLD_NORMAL);
  assert.ok(WAKE_THRESHOLD_MULT_LITE > WAKE_THRESHOLD_MULT_NORMAL);
  assert.equal(getWakeThresholdMultiplier(true), WAKE_THRESHOLD_MULT_LITE);
  ctrl.setLite(true);
  assert.equal(ctrl.getThreshold(), getWakeEnergyThreshold(true));
  assert.equal(ctrl.feedAudio(chunk, WAKE_ENERGY_THRESHOLD_NORMAL + 0.002, 16000), false);
  assert.equal(ctrl.feedAudio(chunk, WAKE_ENERGY_THRESHOLD_LITE + 0.005, 16000), true);

  // Partial match triggers immediately and includes exact matchedPhrase
  assert.equal(ctrl.handleRecognitionText("selam sentinal", { isPartial: true }), true);
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].matchedPhrase, "selam sentinal");

  // Partial results within WAKE_PARTIAL_THROTTLE_MS (250 ms) are throttled
  clock += WAKE_COOLDOWN_MS + 500;
  assert.equal(ctrl.handleRecognitionText("hey", { isPartial: true }), false);
  clock += Math.floor(WAKE_PARTIAL_THROTTLE_MS / 2);
  assert.equal(ctrl.handleRecognitionText("uyan", { isPartial: true }), false);
  assert.equal(triggers.length, 1);
  // After throttle window passes, partial is processed
  clock += WAKE_PARTIAL_THROTTLE_MS;
  assert.equal(ctrl.handleRecognitionText("uyan", { isPartial: true }), true);
  assert.equal(triggers.length, 2);
  assert.equal(triggers[1].matchedPhrase, "uyan");

  // Immediate repeat within 3s cooldown is ignored (even final result)
  clock += 1000;
  assert.equal(ctrl.handleRecognitionText("selam sentinel", { isPartial: false }), false);
  assert.equal(triggers.length, 2);

  // After 3s cooldown -> final result triggers immediately (never throttled by partial window)
  clock += WAKE_COOLDOWN_MS;
  assert.equal(ctrl.handleRecognitionText("selam sentinel", { isPartial: false }), true);
  assert.equal(triggers.length, 3);

  // While Live voice session is open (paused) -> neither feeds audio nor triggers
  clock += WAKE_COOLDOWN_MS + 500;
  ctrl.setPaused(true);
  assert.equal(ctrl.feedAudio(chunk, 0.5, 16000), false);
  assert.equal(ctrl.feedGatedAudio(chunk, 16000), false);
  assert.equal(ctrl.handleRecognitionText("selam sentinel", { isPartial: false }), false);
  assert.equal(triggers.length, 3);

  // Resumes cleanly when Live closes
  ctrl.setPaused(false);
  assert.equal(ctrl.handleRecognitionText("uyan", { isPartial: false }), true);
  assert.equal(triggers.length, 4);

  assert.equal(WAKE_STORAGE_KEYS.enabled, "sentinel-wake");
  assert.equal(WAKE_STORAGE_KEYS.phrase, "sentinel-wake-phrase");
  console.log("wakeConfig + wakeEngine multi-phrase & variant tests: ALL PASSED");
}

// 7B. Worklet in-thread energy gate tests (GOREV 6 ADIM 2: silence=0 msgs, pre-roll, sleep, adaptive threshold, duty-cycle)
{
  function makeConstantRmsFrame(length, amp) {
    const f = new Float32Array(length);
    // Alternating +/- amp gives exact RMS === Math.abs(amp)
    for (let i = 0; i < length; i += 1) {
      f[i] = i % 2 === 0 ? amp : -amp;
    }
    return f;
  }

  function feedDuration(gate, sampleRate, durationMs, amp, quantum = 128) {
    const totalSamples = Math.round((durationMs / 1000) * sampleRate);
    const frame = makeConstantRmsFrame(quantum, amp);
    let sent = 0;
    while (sent < totalSamples) {
      gate.processFrame(frame);
      sent += quantum;
    }
  }

  // (a) Silence produces ZERO postMessages & ZERO resampling at 48 kHz; speech triggers with ~300 ms pre-roll & sleeps after hangover
  {
    const emitted = [];
    let speechEnds = 0;
    const sr = 48000;
    const gate = createWakeGate({
      ...buildWakeGateConfig(false),
      sampleRate: sr,
      onAudio: (samples) => emitted.push(samples),
      onSpeechEnd: () => {
        speechEnds += 1;
      },
    });

    // 1 s calibration + 2 s silence -> ZERO messages and ZERO resampling calls
    feedDuration(gate, sr, WAKE_CALIBRATION_MS + 2000, 0.002);
    assert.equal(gate.getState().calibrated, true);
    assert.equal(emitted.length, 0, "Silence must emit zero audio messages");
    assert.equal(speechEnds, 0);
    assert.equal(
      gate.getState().resampleCallCount,
      0,
      "Silence must perform zero downsampling",
    );

    // Brief transient click (<120 ms attack) -> must NOT open gate
    feedDuration(gate, sr, WAKE_SPEECH_ATTACK_MS * 0.5, 0.15);
    feedDuration(gate, sr, 200, 0.002);
    assert.equal(emitted.length, 0, "Short click must not trigger gate");

    // Sustained speech (350 ms) -> opens after ~120 ms with ~300 ms pre-roll first
    feedDuration(gate, sr, 350, 0.15);
    assert.equal(gate.getState().active, true);
    assert.ok(emitted.length >= 1, "Sustained speech must emit audio");
    // First emitted chunk is the flushed ~300 ms pre-roll at 16 kHz (~4800 samples)
    const expectedPreRoll16k = Math.round((WAKE_PRE_ROLL_MS / 1000) * 16000);
    assert.ok(
      emitted[0].length >= expectedPreRoll16k * 0.85 &&
        emitted[0].length <= expectedPreRoll16k * 1.15,
      `First chunk should carry ~300ms pre-roll (~${expectedPreRoll16k} samples), got ${emitted[0].length}`,
    );

    // Trailing silence > hangoverMs (~700 ms) -> emits speech_end & sleeps
    feedDuration(gate, sr, WAKE_SILENCE_HANGOVER_MS + 200, 0.002);
    assert.equal(gate.getState().active, false);
    assert.equal(speechEnds, 1, "Speech end must fire once after hangover");

    // Further 3 s of silence -> ZERO new messages, ZERO resampling
    const countAfterSleep = emitted.length;
    const resamplesAfterSleep = gate.getState().resampleCallCount;
    feedDuration(gate, sr, 3000, 0.002);
    assert.equal(emitted.length, countAfterSleep, "Sleeping gate must emit zero messages");
    assert.equal(
      gate.getState().resampleCallCount,
      resamplesAfterSleep,
      "Sleeping gate must do zero resampling",
    );
  }

  // (b) Native 16 kHz AudioContext skips resampling completely even during active speech
  {
    const emitted = [];
    const gate16k = createWakeGate({
      ...buildWakeGateConfig(false),
      sampleRate: 16000,
      onAudio: (samples) => emitted.push(samples),
    });
    assert.equal(gate16k.getState().needsResample, false);
    feedDuration(gate16k, 16000, WAKE_CALIBRATION_MS + 100, 0.002);
    feedDuration(gate16k, 16000, 400, 0.12);
    assert.ok(emitted.length >= 1);
    assert.equal(gate16k.getState().resampleCallCount, 0);
  }

  // (c) Adaptive threshold & Lite mode multiplier
  {
    const emitted = [];
    const gate = createWakeGate({
      ...buildWakeGateConfig(false),
      sampleRate: 16000,
      onAudio: (samples) => emitted.push(samples),
    });

    // Calibrate in a noisy room (constant 0.025 fan noise, well above normal 0.014 static floor)
    feedDuration(gate, 16000, WAKE_CALIBRATION_MS + 500, 0.025);
    const stNormal = gate.getState();
    assert.equal(stNormal.calibrated, true);
    assert.ok(
      stNormal.noiseFloor >= 0.018 && stNormal.noiseFloor <= 0.03,
      `Noise floor should adapt to ~0.025 ambient, got ${stNormal.noiseFloor}`,
    );
    assert.ok(
      stNormal.threshold > 0.045,
      `Adaptive threshold should rise above 0.025 fan noise, got ${stNormal.threshold}`,
    );
    // Steady fan noise itself must NOT open the gate
    feedDuration(gate, 16000, 1500, 0.025);
    assert.equal(emitted.length, 0, "Steady calibrated ambient noise must stay gated");

    // Switching to Lite mode raises threshold via WAKE_THRESHOLD_MULT_LITE
    gate.updateConfig({ isLite: true });
    const stLite = gate.getState();
    assert.ok(
      stLite.threshold > stNormal.threshold * 1.3,
      `Lite threshold (${stLite.threshold}) must exceed Normal (${stNormal.threshold})`,
    );

    // Speech above Lite threshold opens gate cleanly
    feedDuration(gate, 16000, 350, stLite.threshold + 0.05);
    assert.ok(emitted.length >= 1, "Speech clearly above Lite adaptive threshold must open gate");
  }

  // (d) Continuous noise (>20 s TV/music) activates duty-cycle mode + threshold boost, then recovers in quiet
  {
    const emitted = [];
    let speechEnds = 0;
    const gate = createWakeGate({
      ...buildWakeGateConfig(false),
      sampleRate: 16000,
      onAudio: (samples) => emitted.push(samples),
      onSpeechEnd: () => {
        speechEnds += 1;
      },
    });

    // Quiet calibration
    feedDuration(gate, 16000, WAKE_CALIBRATION_MS + 100, 0.003);
    const normalThreshold = gate.getState().threshold;

    // ~20.2 s of continuous moderate TV/music sound (just above normal threshold, below 1.6x boosted threshold)
    const tvAmp = normalThreshold * 1.25;
    feedDuration(gate, 16000, WAKE_CONTINUOUS_SPEECH_LIMIT_MS + 200, tvAmp);
    const stDuty = gate.getState();
    assert.equal(stDuty.inDutyCycle, true, "Continuous >20s sound must enter duty-cycle");
    assert.equal(stDuty.active, false, "Entering duty-cycle must sleep immediately");
    assert.ok(speechEnds >= 1);
    assert.ok(
      Math.abs(stDuty.threshold - normalThreshold * WAKE_DUTY_CYCLE_THRESHOLD_BOOST) < 1e-4,
      "Duty-cycle must temporarily boost threshold",
    );

    // Another full 5 s period at TV level -> ZERO audio emitted (below boosted threshold + sleeping)
    const chunksAtDutyStart = emitted.length;
    feedDuration(gate, 16000, WAKE_DUTY_CYCLE_PERIOD_MS, tvAmp);
    assert.equal(
      emitted.length,
      chunksAtDutyStart,
      "TV audio below boosted threshold must emit zero chunks in duty-cycle",
    );

    // Finish aligning to period start by feeding the remaining silence/TV up to next boundary?
    // At this point dutyCycleTimerMs is ~200 ms into the 3500 ms sleep phase.
    // Feeding 2500 ms of VERY loud sound still stays strictly inside sleep phase (200+2500=2700 < 3500) -> ZERO chunks!
    const loudAmp = stDuty.threshold + 0.1;
    const sleepMs = WAKE_DUTY_CYCLE_PERIOD_MS - WAKE_DUTY_CYCLE_WINDOW_MS;
    const beforeSleepPhase = emitted.length;
    feedDuration(gate, 16000, sleepMs - 1000, loudAmp);
    assert.equal(
      emitted.length,
      beforeSleepPhase,
      "Duty-cycle sleep phase must emit zero chunks even on loud sound",
    );
    // Feeding the rest of the 5 s cycle crosses into the 1.5 s open window -> emits chunks, then sleeps at cycle end
    feedDuration(gate, 16000, WAKE_DUTY_CYCLE_WINDOW_MS + 1000, loudAmp);
    assert.ok(
      emitted.length > beforeSleepPhase,
      "Duty-cycle open window must allow loud speech through",
    );
    assert.equal(
      gate.getState().active,
      false,
      "Gate must sleep again after duty-cycle window closes",
    );

    // Sustained silence recovers back to normal mode
    feedDuration(gate, 16000, WAKE_DUTY_CYCLE_RECOVERY_SILENCE_MS + 200, 0.003);
    assert.equal(gate.getState().inDutyCycle, false, "Sustained silence must exit duty-cycle");
  }

  console.log("wake-gate-worklet energy gate, adaptive threshold & duty-cycle tests: ALL PASSED");
}

// 8. Live voice language freedom & start serialization (ADIM 2C)
{
  const codes = VOICE_LANGUAGES.map((l) => l.code);
  assert.deepEqual(codes, ["auto", "tr", "en", "de", "es", "fr", "ar", "ru"]);
  assert.equal(VOICE_LANGUAGE_STORAGE_KEY, "sentinel-voice-language");

  assert.equal(normalizeVoiceLanguage("de"), "de");
  assert.equal(normalizeVoiceLanguage("FR"), "fr");
  assert.equal(normalizeVoiceLanguage("invalid-lang"), "auto");
  assert.equal(normalizeVoiceLanguage(null), "auto");

  assert.deepEqual(JSON.parse(serializeStartMessage()), {
    type: "start",
    language: "auto",
  });
  assert.deepEqual(JSON.parse(serializeStartMessage("es")), {
    type: "start",
    language: "es",
  });
  assert.deepEqual(JSON.parse(serializeStartMessage("bogus")), {
    type: "start",
    language: "auto",
  });

  // Verify settings persistence + start frame integration via simulated localStorage
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  mockStorage.setItem(VOICE_LANGUAGE_STORAGE_KEY, normalizeVoiceLanguage("de"));
  mockStorage.setItem(WAKE_STORAGE_KEYS.enabled, "on");
  mockStorage.setItem(WAKE_STORAGE_KEYS.phrase, normalizeWakePhrase("Selam Sentinel!", "tr"));
  mockStorage.setItem(WAKE_STORAGE_KEYS.lang, "tr");

  const startPayload = JSON.parse(
    serializeStartMessage(mockStorage.getItem(VOICE_LANGUAGE_STORAGE_KEY)),
  );
  assert.deepEqual(startPayload, { type: "start", language: "de" });
  assert.equal(mockStorage.getItem(WAKE_STORAGE_KEYS.enabled), "on");
  assert.equal(mockStorage.getItem(WAKE_STORAGE_KEYS.phrase), "selam sentinel");
  assert.equal(mockStorage.getItem(WAKE_STORAGE_KEYS.lang), "tr");

  console.log("voiceProtocol language freedom & storage tests: ALL PASSED");
}


// close frame (asistan "kapanabilirsin" sonrası panel kapatma)
{
  const { parseVoiceServerMessage } = await import("../src/lib/voiceProtocol.js");
  const assertMod = await import("node:assert/strict");
  assertMod.default.deepEqual(parseVoiceServerMessage('{"type":"close"}'), { type: "close" });
  console.log("voiceProtocol close frame: ALL PASSED");
}
