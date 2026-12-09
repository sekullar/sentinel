import assert from "node:assert/strict";
import {
  createDesktopWakeBridge,
  DEFAULT_WAKE_SHORTCUT,
  eventToAccelerator,
  formatAcceleratorForDisplay,
  isValidAccelerator,
  MAX_ACCELERATOR_PARTS,
  validateAccelerator,
} from "../src/lib/shortcut.js";
import { WAKE_STORAGE_KEYS } from "../src/lib/wakeConfig.js";

// 1. validateAccelerator accepts valid combinations and normalizes tokens
{
  assert.equal(DEFAULT_WAKE_SHORTCUT, "CommandOrControl+Alt+Space");
  assert.equal(MAX_ACCELERATOR_PARTS, 4);

  assert.deepEqual(validateAccelerator(""), { valid: true, normalized: "" });
  assert.deepEqual(validateAccelerator("   "), { valid: true, normalized: "" });
  assert.deepEqual(validateAccelerator("CommandOrControl+Alt+Space"), {
    valid: true,
    normalized: "CommandOrControl+Alt+Space",
  });
  assert.deepEqual(validateAccelerator("cmdorctrl+shift+k"), {
    valid: true,
    normalized: "CommandOrControl+Shift+K",
  });
  assert.deepEqual(validateAccelerator("Alt+f12"), {
    valid: true,
    normalized: "Alt+F12",
  });
  assert.deepEqual(validateAccelerator("CommandOrControl+Alt+Shift+F24"), {
    valid: true,
    normalized: "CommandOrControl+Alt+Shift+F24",
  });
  assert.deepEqual(validateAccelerator("Super+0"), {
    valid: true,
    normalized: "Super+0",
  });
  assert.equal(isValidAccelerator("Ctrl+Alt+Space"), true);
}

// 2. validateAccelerator rejects malformed, unsafe, duplicate, or oversized inputs
{
  const invalidCases = [
    null,
    undefined,
    42,
    "Space",
    "A",
    "F1",
    "CommandOrControl+Alt",
    "CommandOrControl+Alt+Shift+Super+A", // 5 parts (> 4)
    "Ctrl+CommandOrControl+A", // duplicate ctrl group
    "Alt+Option+Space", // duplicate alt group
    "CommandOrControl+A+B", // multiple main keys
    "CommandOrControl+F0",
    "CommandOrControl+F25",
    "CommandOrControl+Tab",
    "CommandOrControl+Enter",
    "CommandOrControl++A",
    "CommandOrControl+ Alt+Space",
  ];

  for (const sample of invalidCases) {
    assert.equal(
      isValidAccelerator(sample),
      false,
      `Expected invalid accelerator: ${String(sample)}`,
    );
  }
}

// 3. eventToAccelerator converts keydown events into Electron accelerators
{
  assert.deepEqual(
    eventToAccelerator({
      ctrlKey: true,
      altKey: true,
      code: "Space",
      key: " ",
    }),
    { action: "set", accelerator: "CommandOrControl+Alt+Space" },
  );

  // Uses event.code when AltGr/Turkish layout alters event.key
  assert.deepEqual(
    eventToAccelerator({
      ctrlKey: true,
      altKey: true,
      code: "KeyQ",
      key: "@",
    }),
    { action: "set", accelerator: "CommandOrControl+Alt+Q" },
  );

  assert.deepEqual(
    eventToAccelerator({
      altKey: true,
      code: "Digit5",
      key: "5",
    }),
    { action: "set", accelerator: "Alt+5" },
  );

  assert.deepEqual(
    eventToAccelerator({
      shiftKey: true,
      altKey: true,
      code: "F9",
      key: "F9",
    }),
    { action: "set", accelerator: "Alt+Shift+F9" },
  );

  // Fallback to event.key when event.code is omitted
  assert.deepEqual(
    eventToAccelerator({
      ctrlKey: true,
      key: " ",
    }),
    { action: "set", accelerator: "CommandOrControl+Space" },
  );

  // macOS platform maps Meta to CommandOrControl
  assert.deepEqual(
    eventToAccelerator(
      {
        metaKey: true,
        altKey: true,
        code: "Space",
        key: " ",
      },
      "darwin",
    ),
    { action: "set", accelerator: "CommandOrControl+Alt+Space" },
  );

  // Control actions: Escape cancels, unmodified Backspace/Delete clears
  assert.deepEqual(eventToAccelerator({ key: "Escape", code: "Escape" }), {
    action: "cancel",
  });
  assert.deepEqual(eventToAccelerator({ key: "Backspace", code: "Backspace" }), {
    action: "clear",
    accelerator: "",
  });
  assert.deepEqual(eventToAccelerator({ key: "Delete", code: "Delete" }), {
    action: "clear",
    accelerator: "",
  });

  // Modifier-only keydowns are ignored
  for (const modKey of ["Control", "Alt", "Shift", "Meta", "AltGraph"]) {
    assert.deepEqual(eventToAccelerator({ key: modKey }), { action: "ignore" });
  }

  // Invalid combos
  assert.equal(eventToAccelerator({ key: "a", code: "KeyA" }).action, "invalid");
  assert.equal(
    eventToAccelerator({
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
      metaKey: true,
      code: "KeyA",
      key: "a",
    }).action,
    "invalid",
  );
  assert.equal(
    eventToAccelerator({
      ctrlKey: true,
      code: "Tab",
      key: "Tab",
    }).action,
    "invalid",
  );
}

// 4. formatAcceleratorForDisplay formats platform labels cleanly
{
  assert.equal(
    formatAcceleratorForDisplay("CommandOrControl+Alt+Space", "win32"),
    "Ctrl+Alt+Space",
  );
  assert.equal(
    formatAcceleratorForDisplay("CommandOrControl+Alt+Space", "darwin"),
    "Cmd+Option+Space",
  );
  assert.equal(formatAcceleratorForDisplay("Super+K", "win32"), "Win+K");
  assert.equal(formatAcceleratorForDisplay("", "win32"), "");
}

// 5. createDesktopWakeBridge toggles wake state, syncs storage, and reports state via fake sentinelDesktop
{
  const listeners = new Set();
  const reportedStates = [];
  const toastEvents = [];
  const fakeStorage = new Map([[WAKE_STORAGE_KEYS.enabled, "off"]]);

  const fakeDesktop = {
    platform: "win32",
    onWakeToggle(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    reportWakeState(on) {
      reportedStates.push(on);
    },
  };

  let enabled = fakeStorage.get(WAKE_STORAGE_KEYS.enabled) === "on";
  const bridge = createDesktopWakeBridge(fakeDesktop, {
    getEnabled: () => enabled,
    setEnabled: (next) => {
      enabled = Boolean(next);
      fakeStorage.set(WAKE_STORAGE_KEYS.enabled, enabled ? "on" : "off");
    },
    onToggled: (next) => {
      toastEvents.push(next);
    },
  });

  // Initial state reported on mount
  assert.deepEqual(reportedStates, [false]);
  assert.equal(listeners.size, 1);

  // First global shortcut press: off -> on
  for (const fn of listeners) fn();
  assert.equal(enabled, true);
  assert.equal(fakeStorage.get(WAKE_STORAGE_KEYS.enabled), "on");
  assert.deepEqual(reportedStates, [false, true]);
  assert.deepEqual(toastEvents, [true]);

  // Duplicate report is deduplicated
  bridge.report(true);
  assert.deepEqual(reportedStates, [false, true]);

  // Second global shortcut press: on -> off
  for (const fn of listeners) fn();
  assert.equal(enabled, false);
  assert.equal(fakeStorage.get(WAKE_STORAGE_KEYS.enabled), "off");
  assert.deepEqual(reportedStates, [false, true, false]);
  assert.deepEqual(toastEvents, [true, false]);

  // Simulated third press followed by mic-error rollback back to false
  for (const fn of listeners) fn();
  assert.equal(enabled, true);
  assert.deepEqual(reportedStates, [false, true, false, true]);
  enabled = false;
  fakeStorage.set(WAKE_STORAGE_KEYS.enabled, "off");
  bridge.report(false);
  assert.deepEqual(reportedStates, [false, true, false, true, false]);

  // Dispose unsubscribes cleanly
  bridge.dispose();
  assert.equal(listeners.size, 0);
  for (const fn of listeners) fn();
  assert.equal(enabled, false);
  assert.deepEqual(toastEvents, [true, false, true]);
}

// 6. Browser mode (no sentinelDesktop) works as a safe no-op
{
  const bridge = createDesktopWakeBridge(null, {
    getEnabled: () => false,
    setEnabled: () => {},
  });
  assert.doesNotThrow(() => bridge.report(true));
  assert.doesNotThrow(() => bridge.dispose());
}

console.log("All shortcut tests passed (6 suites).");
