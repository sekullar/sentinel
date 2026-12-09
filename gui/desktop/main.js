// Sentinel masaüstü uygulaması (Electron ana süreci)
// - WhatsApp köprüsünü ve main.py'ı başlatır, izler, kapanışta durdurur (services.js)
// - Arayüzü açar: üretimde main.py'ın sunduğu gui/dist (8765), --dev ile Vite (5173)
// - "Bağlantılar" paneli: servis durumları, günlükler, QR eşleştirme (WhatsApp vb.)
// - Pencere kapatılınca tepsiye iner: Sentinel arka planda (Telegram, WhatsApp) çalışmayı sürdürür.

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, globalShortcut, Notification, session } = require("electron");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { ServiceManager } = require("./services");
const config = require("./config");
const hubStatus = require("./hubstatus");

const DEV = process.argv.includes("--dev");
const GUI_URL = DEV ? `http://127.0.0.1:${config.DEV_PORT}/` : `http://127.0.0.1:${config.WEB_PORT}/`;
const ICON = path.join(__dirname, "assets", "icon.png");
const DEFAULT_WAKE_SHORTCUT = "CommandOrControl+Alt+Space";
const WAKE_SHORTCUT_FILE = "wake-shortcut.json";
const MAX_ACCELERATOR_PARTS = 4;
const WAKE_MODIFIER_MAP = Object.freeze({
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

let mainWindow = null;
let panelWindow = null;
let tray = null;
let quitting = false;
let currentWakeShortcut = DEFAULT_WAKE_SHORTCUT;
let wakeListeningState = null;
let activeWakeNotification = null;
let wakeNotificationTimer = null;
const manager = new ServiceManager(config.services({ dev: DEV }));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showMain());
}

// ------------------------------------------------------------------ pencereler
function showMain() {
  if (!mainWindow) return createMain();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMain() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 820, minWidth: 720, minHeight: 520,
    title: "Sentinel", icon: ICON, backgroundColor: "#0f1115", show: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, "loading.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("close", (e) => {
    if (!quitting) { e.preventDefault(); mainWindow.hide(); }   // tepsiye in
  });
  mainWindow.on("closed", () => { mainWindow = null; });
  // Arayüzdeki dış bağlantılar sistem tarayıcısında açılsın, uygulama penceresinde değil.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(GUI_URL) && !url.startsWith("file:")) { e.preventDefault(); shell.openExternal(url); }
  });
  mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
    if (url && url.startsWith(GUI_URL)) setTimeout(() => loadGuiWhenReady(), 2000);
  });
}

function createPanel() {
  if (panelWindow) { panelWindow.show(); panelWindow.focus(); return; }
  panelWindow = new BrowserWindow({
    width: 760, height: 720, minWidth: 520, minHeight: 480, title: "Sentinel — Bağlantılar", icon: ICON,
    backgroundColor: "#0f1115",
    webPreferences: { preload: path.join(__dirname, "preload-panel.js"), contextIsolation: true, sandbox: true },
  });
  panelWindow.setMenuBarVisibility(false);
  panelWindow.loadFile(path.join(__dirname, "panel", "index.html"));
  panelWindow.on("closed", () => { panelWindow = null; });
}

// Arayüz hazır olunca yükleme ekranından arayüze geç.
let guiLoaded = false;
async function loadGuiWhenReady() {
  if (!mainWindow) return;
  const core = manager.get(DEV ? "gui_dev" : "sentinel").snapshot();
  if (!["running", "external"].includes(core.state)) return;
  guiLoaded = true;
  // Eski index.html/paketler HTTP önbelleğinden açılıp güncellemeyi gizlemesin.
  try { await mainWindow.webContents.session.clearCache(); } catch (err) { console.warn("[cache] temizlenemedi:", err?.message || err); }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadURL(GUI_URL);
}

function sendStatusToLoading(s) {
  if (!mainWindow || guiLoaded) return;
  mainWindow.webContents.send("loading:status", manager.list());
}

// main.py web arayüzü HTTP Basic ile korunur; şifre yerel web_password.txt'den otomatik verilir.
app.on("login", (event, _wc, details, _authInfo, callback) => {
  const url = new URL(details.url);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return;
  const pw = config.webPassword();
  if (!pw) return;
  event.preventDefault();
  callback("sentinel", pw);
});

// WebSocket el sıkışmasına Chromium (Electron) kimlik bilgisi eklemez; yerel adrese giden
// HTTP + WebSocket isteklerine Basic başlığı biz ekleriz (yalnız 127.0.0.1/localhost:WEB_PORT).
function installLocalAuthHeader() {
  try {
    const filter = {
      urls: [
        `http://127.0.0.1:${config.WEB_PORT}/*`, `ws://127.0.0.1:${config.WEB_PORT}/*`,
        `http://localhost:${config.WEB_PORT}/*`, `ws://localhost:${config.WEB_PORT}/*`,
      ],
    };
    session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
      const headers = details.requestHeaders;
      try {
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
          const pw = config.webPassword();
          if (pw) headers["Authorization"] = "Basic " + Buffer.from(`sentinel:${pw}`).toString("base64");
        }
      } catch (err) {
        console.warn("[auth] başlık eklenemedi:", err?.message || err);
      }
      callback({ requestHeaders: headers });
    });
  } catch (err) {
    console.warn("[auth] webRequest kurulamadı:", err?.message || err);
  }
}

// ------------------------------------------------------------------ tepsi
function updateTrayTooltip() {
  try {
    if (tray && !tray.isDestroyed()) {
      tray.setToolTip(wakeListeningState ? "Sentinel (dinleme açık)" : "Sentinel");
    }
  } catch (err) {
    console.warn("[wake] Tepsi ipucu güncellenemedi:", err?.message || err);
  }
}

function createTray() {
  const img = nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  updateTrayTooltip();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Sentinel'i aç", click: showMain },
    { label: "Bağlantılar", click: createPanel },
    { type: "separator" },
    { label: "Çekirdeği yeniden başlat", click: () => manager.get("sentinel").restart() },
    { type: "separator" },
    { label: "Çıkış (her şeyi durdur)", click: quit },
  ]));
  tray.on("double-click", showMain);
}

// ------------------------------------------------------------------ global uyandırma kısayolu
function validateWakeAccelerator(raw) {
  if (typeof raw !== "string") return { valid: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { valid: true, normalized: "" };
  if (trimmed.length > 64 || /\s/.test(trimmed)) return { valid: false };

  const parts = trimmed.split("+");
  if (parts.length < 2 || parts.length > MAX_ACCELERATOR_PARTS) {
    return { valid: false };
  }

  const usedGroups = new Set();
  const modifiers = [];
  let mainKey = null;

  for (const part of parts) {
    if (!part) return { valid: false };
    const mod = WAKE_MODIFIER_MAP[part.toLowerCase()];
    if (mod) {
      if (usedGroups.has(mod.group)) return { valid: false };
      usedGroups.add(mod.group);
      modifiers.push(mod.token);
      continue;
    }
    if (mainKey !== null) return { valid: false };
    if (/^[a-z]$/i.test(part)) {
      mainKey = part.toUpperCase();
    } else if (/^[0-9]$/.test(part)) {
      mainKey = part;
    } else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) {
      mainKey = part.toUpperCase();
    } else if (/^space$/i.test(part)) {
      mainKey = "Space";
    } else {
      return { valid: false };
    }
  }

  if (modifiers.length === 0 || mainKey === null) return { valid: false };
  return { valid: true, normalized: [...modifiers, mainKey].join("+") };
}

function wakeShortcutFilePath() {
  return path.join(app.getPath("userData"), WAKE_SHORTCUT_FILE);
}

function loadWakeShortcut() {
  try {
    const file = wakeShortcutFilePath();
    if (!fs.existsSync(file)) return DEFAULT_WAKE_SHORTCUT;
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.accelerator === "string") {
      const check = validateWakeAccelerator(parsed.accelerator);
      if (check.valid) return check.normalized;
      console.warn("[wake] Kayıtlı kısayol geçersiz, varsayılana dönülüyor:", parsed.accelerator);
    }
  } catch (err) {
    console.warn("[wake] Kısayol dosyası okunamadı:", err?.message || err);
  }
  return DEFAULT_WAKE_SHORTCUT;
}

function saveWakeShortcut(accelerator) {
  try {
    const file = wakeShortcutFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ accelerator }, null, 2) + "\n", "utf8");
  } catch (err) {
    console.warn("[wake] Kısayol dosyası yazılamadı:", err?.message || err);
  }
}

function handleWakeShortcutTriggered() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("wake:toggle");
    }
  } catch (err) {
    console.warn("[wake] wake:toggle gönderilemedi:", err?.message || err);
  }
}

function registerWakeShortcut(accelerator) {
  if (!accelerator) return true;
  try {
    return Boolean(globalShortcut.register(accelerator, handleWakeShortcutTriggered));
  } catch (err) {
    console.warn("[wake] Kısayol kaydedilemedi:", accelerator, err?.message || err);
    return false;
  }
}

function unregisterWakeShortcut(accelerator) {
  if (!accelerator) return;
  try {
    globalShortcut.unregister(accelerator);
  } catch (err) {
    console.warn("[wake] Kısayol kaldırılamadı:", accelerator, err?.message || err);
  }
}

function initWakeShortcut() {
  try {
    currentWakeShortcut = loadWakeShortcut();
    if (currentWakeShortcut) {
      const ok = registerWakeShortcut(currentWakeShortcut);
      if (!ok) {
        console.warn(
          "[wake] Başlangıç kısayolu kaydedilemedi (başka uygulama kullanıyor olabilir):",
          currentWakeShortcut
        );
      }
    }
  } catch (err) {
    console.warn("[wake] Kısayol başlatılamadı:", err?.message || err);
  }
}

function unregisterAllShortcuts() {
  try {
    globalShortcut.unregisterAll();
  } catch (err) {
    console.warn("[wake] Global kısayollar kaldırılamadı:", err?.message || err);
  }
}

function showWakeNotification(on) {
  try {
    if (!Notification.isSupported()) return;
    if (wakeNotificationTimer) {
      clearTimeout(wakeNotificationTimer);
      wakeNotificationTimer = null;
    }
    if (activeWakeNotification) {
      try { activeWakeNotification.close(); } catch {}
      activeWakeNotification = null;
    }
    const notif = new Notification({
      title: "Sentinel",
      body: on ? "Dinleme açık" : "Dinleme kapalı",
      silent: true,
    });
    activeWakeNotification = notif;
    notif.on("close", () => {
      if (activeWakeNotification === notif) activeWakeNotification = null;
    });
    notif.show();
    wakeNotificationTimer = setTimeout(() => {
      wakeNotificationTimer = null;
      try { notif.close(); } catch {}
    }, 2500);
  } catch (err) {
    console.warn("[wake] Sistem bildirimi gösterilemedi:", err?.message || err);
  }
}

function quit() {
  quitting = true;
  unregisterAllShortcuts();
  manager.stopAll();
  app.quit();
}

// ------------------------------------------------------------------ IPC
function fetchJson(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

ipcMain.on("panel:open", () => createPanel());
ipcMain.handle("wake:get-shortcut", () => currentWakeShortcut);
function setWakeShortcut(rawAccelerator) {
  try {
    const check = validateWakeAccelerator(rawAccelerator);
    if (!check.valid) {
      return { ok: false, code: "invalid", error: "Geçersiz kısayol biçimi" };
    }
    const next = check.normalized;
    const prev = currentWakeShortcut;

    if (next === "") {
      if (prev) unregisterWakeShortcut(prev);
      currentWakeShortcut = "";
      saveWakeShortcut("");
      return { ok: true, accelerator: "" };
    }

    if (next === prev && globalShortcut.isRegistered(next)) {
      saveWakeShortcut(next);
      return { ok: true, accelerator: next };
    }

    if (prev) unregisterWakeShortcut(prev);
    const ok = registerWakeShortcut(next);
    if (!ok) {
      if (prev) registerWakeShortcut(prev);
      return {
        ok: false,
        code: "in_use",
        error: "Bu kısayol başka bir uygulama tarafından kullanılıyor",
      };
    }

    currentWakeShortcut = next;
    saveWakeShortcut(next);
    return { ok: true, accelerator: next };
  } catch (err) {
    console.warn("[wake] wake:set-shortcut hatası:", err?.message || err);
    return { ok: false, code: "error", error: "Kısayol kaydedilemedi" };
  }
}
ipcMain.handle("wake:set-shortcut", (_e, raw) => setWakeShortcut(raw));
ipcMain.on("wake:state", (_e, on) => {
  try {
    const next = Boolean(on);
    const prev = wakeListeningState;
    wakeListeningState = next;
    updateTrayTooltip();
    if (prev !== null && prev !== next) {
      showWakeNotification(next);
    }
  } catch (err) {
    console.warn("[wake] wake:state işlenemedi:", err?.message || err);
  }
});
ipcMain.handle("services:list", () => manager.list());
ipcMain.handle("services:logs", (_e, id) => manager.logs(String(id)));
ipcMain.handle("services:action", async (_e, id, action) => {
  const s = manager.get(String(id));
  if (!s || !["start", "stop", "restart"].includes(action)) return false;
  if (action === "start") await s.start({ manual: true });
  else if (action === "stop") s.stop();
  else await s.restart();
  return true;
});
ipcMain.handle("connectors:list", async () => {
  const states = Object.fromEntries(manager.list().map((s) => [s.id, s]));
  return Promise.all(config.CONNECTORS.map(async (c) => {
    const svc = states[c.service];
    const base = { id: c.id, label: c.label, service: c.service, serviceState: svc ? svc.state : "unknown" };
    if (!svc || !["running", "starting", "external"].includes(svc.state)) {
      return { ...base, level: "off", text: "Köprü çalışmıyor", qr: null };
    }
    const json = await fetchJson(c.statusUrl);
    if (!json) return { ...base, level: "starting", text: "Köprüye ulaşılamıyor (açılıyor olabilir)", qr: null };
    return { ...base, ...c.describe(json) };
  }));
});

manager.on("update", (snap) => {
  for (const w of [panelWindow]) if (w) w.webContents.send("services:update", snap);
  sendStatusToLoading(snap);
  if (!guiLoaded) loadGuiWhenReady();
});
manager.on("log", (entry) => {
  if (panelWindow) panelWindow.webContents.send("services:log", entry);
  // Köprü gelen mesajları ("<- Ad: metin" ve devam satırları) yazdırır: kişilerin mesajları diske yazılmaz,
  // yalnız köprünün kendi durum satırları kalıcı günlüğe girer (panelde canlı görünmeye devam eder).
  if (entry.id === "whatsapp_bridge" && (!entry.line.startsWith("[WA]") || entry.line.includes(" <- "))) return;
  writeLog(`[${entry.id}${entry.stream === "err" ? " ERR" : ""}] ${entry.line}`);
});

// Kalıcı günlük: servislerin çıktısı (Python çökmeleri dahil) %APPDATA%\Sentinel\desktop.log
let logFile = null;
function writeLog(line) {
  try {
    if (!logFile) {
      logFile = path.join(app.getPath("userData"), "desktop.log");
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2_000_000) fs.renameSync(logFile, logFile + ".1");
    }
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}
manager.on("update", (snap) => writeLog(`[durum] ${snap.id}: ${snap.state}${snap.detail ? " — " + snap.detail : ""}`));

// ------------------------------------------------------------------ yaşam döngüsü
app.whenReady().then(async () => {
  app.setAppUserModelId("Sentinel");
  installLocalAuthHeader();
  createMain();
  createTray();
  initWakeShortcut();
  hubStatus.start({
    version: app.getVersion(),
    status: () => ({ listening: wakeListeningState === true, shortcut: currentWakeShortcut }),
    toggleWake: handleWakeShortcutTriggered,
    setShortcut: setWakeShortcut,
  });
  manager.startAll();
});

app.on("window-all-closed", (e) => { if (!quitting) e.preventDefault?.(); });
app.on("will-quit", () => { unregisterAllShortcuts(); hubStatus.stop(); });
app.on("before-quit", () => { quitting = true; unregisterAllShortcuts(); manager.stopAll(); });
process.on("exit", () => manager.stopAll());
