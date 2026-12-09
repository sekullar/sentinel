import assert from "node:assert/strict";
import { describe, it } from "node:test";
import en from "../i18n/en.js";
import tr from "../i18n/tr.js";
import { NEEDLE_PHASES } from "./chatHelpers.js";
import {
  createChatRouteState,
  formatToolRouteLabel,
  getActiveToolName,
  parseRouteEvent,
  reduceChatRouteState,
  resolveToolRouteKey,
  shouldRunFallbackTimers,
} from "./toolRoute.js";
import {
  applyToolStatusUpdate,
  parseVoiceServerMessage,
} from "./voiceProtocol.js";

function makeT(dict) {
  return (key) =>
    key.split(".").reduce((acc, p) => (acc == null ? undefined : acc[p]), dict) ??
    key;
}

describe("toolRoute: event parsing & i18n label mapping", () => {
  it("parses thinking and canonical/legacy tool events and rejects invalid frames", () => {
    assert.deepEqual(parseRouteEvent({ type: "thinking", on: true }), {
      kind: "thinking",
      on: true,
    });
    assert.deepEqual(parseRouteEvent({ type: "thinking", on: false }), {
      kind: "thinking",
      on: false,
    });
    assert.equal(parseRouteEvent({ type: "thinking", on: "yes" }), null);

    assert.deepEqual(
      parseRouteEvent({ type: "tool", name: "calendar_list", state: "start" }),
      { kind: "tool", name: "calendar_list", state: "start", ok: null },
    );
    assert.deepEqual(
      parseRouteEvent({
        type: "tool",
        name: "calendar_list",
        state: "end",
        ok: true,
      }),
      { kind: "tool", name: "calendar_list", state: "end", ok: true },
    );
    assert.deepEqual(
      parseRouteEvent({
        type: "tool",
        name: "calendar_list",
        state: "end",
        ok: false,
      }),
      { kind: "tool", name: "calendar_list", state: "end", ok: false },
    );

    // Legacy voice tool format compatibility
    assert.deepEqual(
      parseRouteEvent({ type: "tool", name: "mail_check", status: "ok" }),
      { kind: "tool", name: "mail_check", state: "end", ok: true },
    );
    assert.deepEqual(
      parseRouteEvent({ type: "tool", name: "mail_check", status: "error" }),
      { kind: "tool", name: "mail_check", state: "end", ok: false },
    );

    assert.equal(parseRouteEvent({ type: "chat", text: "hi" }), null);
    assert.equal(parseRouteEvent({ type: "tool", name: "", state: "start" }), null);
    assert.equal(parseRouteEvent(null), null);
  });

  it("maps known tool names to calm localized route labels and unknown tools to generic", () => {
    const tTr = makeT(tr);
    const tEn = makeT(en);

    assert.equal(resolveToolRouteKey("calendar_list"), "calendar");
    assert.equal(resolveToolRouteKey("calendar_create"), "calendar");
    assert.equal(resolveToolRouteKey("mail_check"), "email");
    assert.equal(resolveToolRouteKey("gmail_search"), "email");
    assert.equal(resolveToolRouteKey("web_search"), "web");
    assert.equal(resolveToolRouteKey("spotify_play"), "media");
    assert.equal(resolveToolRouteKey("file_find"), "files");
    assert.equal(resolveToolRouteKey("mystery_plugin_42"), "generic");
    assert.equal(resolveToolRouteKey(""), "generic");

    assert.equal(formatToolRouteLabel("calendar_list", tTr), "Takvime bakıyor");
    assert.equal(formatToolRouteLabel("calendar_list", tEn), "Checking calendar");
    assert.equal(formatToolRouteLabel("unknown_xyz", tTr), "Araç çalışıyor");
    assert.equal(formatToolRouteLabel("unknown_xyz", tEn), "Running tool");
  });
});

describe("toolRoute: thinking priority vs client fallback timers", () => {
  it("preserves client slow/stall fallback timers when server sends no route events", () => {
    let s = createChatRouteState();
    assert.equal(shouldRunFallbackTimers(s), false);

    s = reduceChatRouteState(s, "SEND");
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);
    assert.equal(s.serverDriven, false);
    assert.equal(shouldRunFallbackTimers(s), true);

    s = reduceChatRouteState(s, "TICK_SLOW");
    assert.equal(s.phase, NEEDLE_PHASES.SLOW);
    assert.equal(shouldRunFallbackTimers(s), true);

    s = reduceChatRouteState(s, "TICK_STALL");
    assert.equal(s.phase, NEEDLE_PHASES.STALLED);
    assert.equal(shouldRunFallbackTimers(s), false);

    s = reduceChatRouteState(s, { type: "REPLY_ARRIVED", instant: false });
    assert.equal(s.phase, NEEDLE_PHASES.LOCKING);
    s = reduceChatRouteState(s, "LOCK_DONE");
    assert.equal(s.phase, NEEDLE_PHASES.IDLE);
  });

  it("lets server thinking signal supersede client slow/stall fallback timers", () => {
    let s = reduceChatRouteState(createChatRouteState(), "SEND");
    s = reduceChatRouteState(s, { type: "THINKING", on: true });
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);
    assert.equal(s.serverDriven, true);
    assert.equal(s.thinkingOn, true);
    assert.equal(shouldRunFallbackTimers(s), false);

    // Late client fallback ticks are ignored once server thinking is active
    s = reduceChatRouteState(s, "TICK_SLOW");
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);
    s = reduceChatRouteState(s, "TICK_STALL");
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);

    // thinking: false locks and settles to idle
    s = reduceChatRouteState(s, { type: "THINKING", on: false });
    assert.equal(s.phase, NEEDLE_PHASES.LOCKING);
    s = reduceChatRouteState(s, "LOCK_DONE");
    assert.equal(s.phase, NEEDLE_PHASES.IDLE);
  });

  it("runs thinking -> tool start -> tool end (lock) -> resume searching -> thinking off -> idle", () => {
    let s = createChatRouteState();
    s = reduceChatRouteState(s, { type: "THINKING", on: true });
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);

    s = reduceChatRouteState(s, {
      type: "TOOL",
      name: "calendar_list",
      state: "start",
    });
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);
    assert.equal(getActiveToolName(s), "calendar_list");
    assert.deepEqual(s.activeTools, ["calendar_list"]);

    // Tool completes -> needle locks (kilit tik) and active tool clears for label exit phase
    s = reduceChatRouteState(s, {
      type: "TOOL",
      name: "calendar_list",
      state: "end",
      ok: true,
    });
    assert.equal(s.phase, NEEDLE_PHASES.LOCKING);
    assert.equal(getActiveToolName(s), null);
    assert.deepEqual(s.lastTool, { name: "calendar_list", ok: true });
    assert.equal(s.lockSeq, 1);

    // Lock finishes while thinking is still on -> returns to searching
    s = reduceChatRouteState(s, "LOCK_DONE");
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);

    // Server ends thinking -> final lock -> idle
    s = reduceChatRouteState(s, { type: "THINKING", on: false });
    assert.equal(s.phase, NEEDLE_PHASES.LOCKING);
    s = reduceChatRouteState(s, "LOCK_DONE");
    assert.equal(s.phase, NEEDLE_PHASES.IDLE);
  });

  it("handles overlapping tools, instant mode, and disconnect reset cleanly", () => {
    let s = createChatRouteState();
    s = reduceChatRouteState(s, { type: "TOOL", name: "calendar_list", state: "start" });
    s = reduceChatRouteState(s, { type: "TOOL", name: "mail_check", state: "start" });
    assert.equal(getActiveToolName(s), "mail_check");

    s = reduceChatRouteState(s, {
      type: "TOOL",
      name: "mail_check",
      state: "end",
      ok: true,
      instant: true,
    });
    assert.equal(s.phase, NEEDLE_PHASES.SEARCHING);
    assert.equal(getActiveToolName(s), "calendar_list");

    s = reduceChatRouteState(s, {
      type: "TOOL",
      name: "calendar_list",
      state: "end",
      ok: true,
      instant: true,
    });
    assert.equal(s.phase, NEEDLE_PHASES.IDLE);
    assert.equal(getActiveToolName(s), null);

    s = reduceChatRouteState(s, { type: "TOOL", name: "web_search", state: "start" });
    s = reduceChatRouteState(s, "DISCONNECT");
    assert.deepEqual(s, createChatRouteState());
  });
});

describe("voiceProtocol: GOREV_17 tool state/ok and thinking compatibility", () => {
  it("parses new tool state/ok and thinking events alongside legacy status format", () => {
    assert.deepEqual(
      parseVoiceServerMessage(JSON.stringify({ type: "thinking", on: true })),
      { type: "thinking", on: true },
    );
    assert.deepEqual(
      parseVoiceServerMessage(
        JSON.stringify({ type: "tool", name: "calendar_list", state: "start" }),
      ),
      { type: "tool", name: "calendar_list", status: "start" },
    );
    assert.deepEqual(
      parseVoiceServerMessage(
        JSON.stringify({
          type: "tool",
          name: "calendar_list",
          state: "end",
          ok: true,
        }),
      ),
      { type: "tool", name: "calendar_list", status: "ok" },
    );
    assert.deepEqual(
      parseVoiceServerMessage(
        JSON.stringify({
          type: "tool",
          name: "calendar_list",
          state: "end",
          ok: false,
        }),
      ),
      { type: "tool", name: "calendar_list", status: "error" },
    );

    let tools = [];
    tools = applyToolStatusUpdate(tools, { name: "calendar_list", state: "start" });
    assert.deepEqual(tools, ["calendar_list"]);
    tools = applyToolStatusUpdate(tools, {
      name: "calendar_list",
      state: "end",
      ok: true,
    });
    assert.deepEqual(tools, []);
  });
});
