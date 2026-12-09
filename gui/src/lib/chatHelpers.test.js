import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NEEDLE_LOCK_MS,
  NEEDLE_PHASES,
  NEEDLE_SLOW_AT_MS,
  NEEDLE_STALL_AT_MS,
  getGreetingPeriod,
  groupChatMessages,
  isNeedleActivelySearching,
  isNeedleVisible,
  normalizeChatRole,
  parseInlineTokens,
  parseMessageBlocks,
  resolveNeedlePhaseForElapsed,
  transitionNeedleState,
} from "./chatHelpers.js";

describe("chatHelpers: greeting time-of-day selection", () => {
  it("maps hours to morning, afternoon, evening, and night accurately", () => {
    assert.equal(getGreetingPeriod(5), "morning");
    assert.equal(getGreetingPeriod(9), "morning");
    assert.equal(getGreetingPeriod(11), "morning");

    assert.equal(getGreetingPeriod(12), "afternoon");
    assert.equal(getGreetingPeriod(15), "afternoon");
    assert.equal(getGreetingPeriod(17), "afternoon");

    assert.equal(getGreetingPeriod(18), "evening");
    assert.equal(getGreetingPeriod(21), "evening");

    assert.equal(getGreetingPeriod(22), "night");
    assert.equal(getGreetingPeriod(23), "night");
    assert.equal(getGreetingPeriod(0), "night");
    assert.equal(getGreetingPeriod(4), "night");
  });

  it("accepts Date instances and handles wrapped/invalid hours safely", () => {
    assert.equal(getGreetingPeriod(new Date(2026, 5, 1, 7, 30)), "morning");
    assert.equal(getGreetingPeriod(new Date(2026, 5, 1, 14, 0)), "afternoon");
    assert.equal(getGreetingPeriod(new Date(2026, 5, 1, 20, 15)), "evening");
    assert.equal(getGreetingPeriod(new Date(2026, 5, 1, 2, 45)), "night");
    assert.equal(getGreetingPeriod(25), "night");
    assert.equal(getGreetingPeriod(Number.NaN), "afternoon");
  });
});

describe("chatHelpers: consecutive message grouping", () => {
  it("groups consecutive same-role messages and keeps stable group IDs", () => {
    const msgs = [
      { _id: 1, role: "user", text: "Selam" },
      { _id: 2, role: "user", text: "Bugün neler var?" },
      { _id: 3, role: "assistant", text: "Merhaba." },
      { _id: 4, role: "assistant", text: "Saat 14:00'te toplantın var." },
      { _id: 5, role: "assistant", text: "Başka bir şey ister misin?" },
      { _id: 6, role: "user", text: "Teşekkürler" },
    ];

    const groups = groupChatMessages(msgs);
    assert.equal(groups.length, 3);

    assert.equal(groups[0].role, "user");
    assert.equal(groups[0].id, "grp-1");
    assert.deepEqual(
      groups[0].messages.map((m) => m._id),
      [1, 2],
    );

    assert.equal(groups[1].role, "assistant");
    assert.equal(groups[1].id, "grp-3");
    assert.deepEqual(
      groups[1].messages.map((m) => m._id),
      [3, 4, 5],
    );

    assert.equal(groups[2].role, "user");
    assert.equal(groups[2].id, "grp-6");
    assert.deepEqual(
      groups[2].messages.map((m) => m._id),
      [6],
    );
  });

  it("handles empty arrays and normalizes unknown roles to assistant", () => {
    assert.deepEqual(groupChatMessages([]), []);
    assert.deepEqual(groupChatMessages(null), []);
    assert.equal(normalizeChatRole("user"), "user");
    assert.equal(normalizeChatRole("assistant"), "assistant");
    assert.equal(normalizeChatRole("system"), "assistant");

    const groups = groupChatMessages([
      { _id: 10, role: "sentinel", text: "A" },
      { _id: 11, role: "assistant", text: "B" },
    ]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].role, "assistant");
    assert.equal(groups[0].messages.length, 2);
  });
});

describe("chatHelpers: searching needle state machine", () => {
  it("follows idle -> searching -> slow (8s) -> stalled (60s) -> locking -> idle", () => {
    assert.equal(NEEDLE_SLOW_AT_MS, 8_000);
    assert.equal(NEEDLE_STALL_AT_MS, 60_000);
    assert.equal(NEEDLE_LOCK_MS, 240);

    let state = NEEDLE_PHASES.IDLE;
    state = transitionNeedleState(state, "SEND");
    assert.equal(state, NEEDLE_PHASES.SEARCHING);

    state = transitionNeedleState(state, "TICK_SLOW");
    assert.equal(state, NEEDLE_PHASES.SLOW);

    state = transitionNeedleState(state, "TICK_STALL");
    assert.equal(state, NEEDLE_PHASES.STALLED);

    // Reply arrives while stalled -> locks first
    state = transitionNeedleState(state, { type: "REPLY_ARRIVED" });
    assert.equal(state, NEEDLE_PHASES.LOCKING);

    // Lock finishes -> idle
    state = transitionNeedleState(state, "LOCK_DONE");
    assert.equal(state, NEEDLE_PHASES.IDLE);
  });

  it("supports instant reply handoff (lite/reduced-motion) and disconnect reset", () => {
    let state = transitionNeedleState(NEEDLE_PHASES.IDLE, "SEND");
    state = transitionNeedleState(state, {
      type: "REPLY_ARRIVED",
      instant: true,
    });
    assert.equal(state, NEEDLE_PHASES.IDLE);

    state = transitionNeedleState(NEEDLE_PHASES.SLOW, "DISCONNECT");
    assert.equal(state, NEEDLE_PHASES.IDLE);

    // Stale ticks in idle/locking are no-ops
    assert.equal(
      transitionNeedleState(NEEDLE_PHASES.IDLE, "TICK_SLOW"),
      NEEDLE_PHASES.IDLE,
    );
    assert.equal(
      transitionNeedleState(NEEDLE_PHASES.LOCKING, "TICK_STALL"),
      NEEDLE_PHASES.LOCKING,
    );
  });

  it("maps elapsed ms thresholds and enforces single-needle rule when voice is open", () => {
    assert.equal(resolveNeedlePhaseForElapsed(0), NEEDLE_PHASES.SEARCHING);
    assert.equal(resolveNeedlePhaseForElapsed(7999), NEEDLE_PHASES.SEARCHING);
    assert.equal(resolveNeedlePhaseForElapsed(8000), NEEDLE_PHASES.SLOW);
    assert.equal(resolveNeedlePhaseForElapsed(59999), NEEDLE_PHASES.SLOW);
    assert.equal(resolveNeedlePhaseForElapsed(60000), NEEDLE_PHASES.STALLED);

    assert.equal(isNeedleVisible(NEEDLE_PHASES.IDLE, false), false);
    assert.equal(isNeedleVisible(NEEDLE_PHASES.SEARCHING, false), true);
    assert.equal(isNeedleVisible(NEEDLE_PHASES.SEARCHING, true), false);
    assert.equal(isNeedleVisible(NEEDLE_PHASES.STALLED, false), true);
    assert.equal(isNeedleVisible(NEEDLE_PHASES.STALLED, true), false);

    assert.equal(isNeedleActivelySearching(NEEDLE_PHASES.SEARCHING, false), true);
    assert.equal(isNeedleActivelySearching(NEEDLE_PHASES.SLOW, false), true);
    assert.equal(isNeedleActivelySearching(NEEDLE_PHASES.STALLED, false), false);
    assert.equal(isNeedleActivelySearching(NEEDLE_PHASES.SEARCHING, true), false);
  });
});

describe("chatHelpers: structured block & inline markdown parsing", () => {
  it("parses paragraphs, headings, lists, and fenced code blocks cleanly", () => {
    const sample = [
      "## Özet",
      "",
      "İlk paragraf **kalın** ve `kod` içerir.",
      "",
      "- Birinci madde",
      "- İkinci madde",
      "",
      "```js",
      "const north = 0;",
      "console.log(north);",
      "```",
      "",
      "1. Adım bir",
      "2. Adım iki",
    ].join("\n");

    const blocks = parseMessageBlocks(sample);
    assert.equal(blocks.length, 5);
    assert.deepEqual(blocks[0], { type: "heading", level: 2, content: "Özet" });
    assert.deepEqual(blocks[1], {
      type: "paragraph",
      content: "İlk paragraf **kalın** ve `kod` içerir.",
    });
    assert.deepEqual(blocks[2], {
      type: "list",
      ordered: false,
      items: ["Birinci madde", "İkinci madde"],
    });
    assert.deepEqual(blocks[3], {
      type: "code",
      lang: "js",
      content: "const north = 0;\nconsole.log(north);",
    });
    assert.deepEqual(blocks[4], {
      type: "list",
      ordered: true,
      items: ["Adım bir", "Adım iki"],
    });
  });

  it("parses inline tokens safely", () => {
    const tokens = parseInlineTokens("Önce **kalın**, sonra `kod` ve *italik*.");
    assert.deepEqual(tokens, [
      { type: "text", value: "Önce " },
      { type: "strong", value: "kalın" },
      { type: "text", value: ", sonra " },
      { type: "code", value: "kod" },
      { type: "text", value: " ve " },
      { type: "em", value: "italik" },
      { type: "text", value: "." },
    ]);
  });
});
