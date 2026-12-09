// Sentinel WhatsApp köprüsü
// - whatsapp-web.js ile WhatsApp Web'e bağlanır
// - HTTP: /status /qr /send /typing
// - SSE:  /events   (gelen mesajlar buradan akar)

const express = require("express");
const { Client, LocalAuth } = require("whatsapp-web.js");
const qrcode = require("qrcode");
const EventEmitter = require("events");
const path = require("path");
const fs = require("fs");

const PORT = process.env.WA_PORT ? Number(process.env.WA_PORT) : 3001;
const HOST = process.env.WA_HOST || "127.0.0.1";
// Oturum (Chrome profili) OneDrive dışında tutulur: OneDrive senkronu profil dosyalarını kilitleyip
// oturumu bozuyor (initialize'da sessizce takılıyordu). Windows dışında eski yer kullanılır.
const DEFAULT_SESSION_DIR = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "sentinel", "wa_session")
  : path.join(__dirname, "wa_session");
const SESSION_DIR = path.resolve(process.env.WA_SESSION_DIR || DEFAULT_SESSION_DIR);
const BLOCKED_NUMBERS_FILE = path.join(__dirname, "..", "whatsapp_blocked_numbers.json");

function normalizePhoneNumber(value) {
  if (typeof value !== "string") throw new Error("listedeki tüm numaralar metin olmalı");
  const number = value.split("@", 1)[0].replace(/\D/g, "");
  if (!/^\d{5,20}$/.test(number)) throw new Error(`geçersiz telefon numarası: ${value}`);
  return number;
}

function hasPhoneNumber(...senders) {
  return senders.some((sender) => {
    if (typeof sender !== "string" || !sender) return false;
    try {
      normalizePhoneNumber(sender);
      return true;
    } catch {
      return false;
    }
  });
}

function isBlockedNumber(...senders) {
  let configured;
  try {
    configured = JSON.parse(fs.readFileSync(BLOCKED_NUMBERS_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    console.log("[WA] engelli numara dosyası okunamadı; mesaj güvenlik için iletilmedi:", error);
    return true;
  }

  if (!Array.isArray(configured)) {
    console.log("[WA] engelli numara dosyası liste değil; mesaj güvenlik için iletilmedi");
    return true;
  }

  try {
    const blocked = new Set(configured.map(normalizePhoneNumber));
    const isBlocked = senders.some((sender) => {
      if (typeof sender !== "string" || !sender) return false;
      try {
        return blocked.has(normalizePhoneNumber(sender));
      } catch {
        return false;
      }
    });
    if (isBlocked) console.log("[WA] engelli numaradan gelen mesaj yok sayıldı");
    return isBlocked;
  } catch (error) {
    console.log("[WA] engelli numara yapılandırması geçersiz; mesaj güvenlik için iletilmedi:", error);
    return true;
  }
}

const app = express();
app.use(express.json({ limit: "1mb" }));

let status = "initializing";
let latestQR = null;              // data URL
const incoming = new EventEmitter();
const sseClients = new Set();

// Puppeteer'ın kendi Chrome'u indirilmemişse sistemde kurulu Chrome/Edge kullanılır.
// Kendi profili (wa_session) olduğu için kullanıcının açık Chrome'una dokunmaz.
function findBrowser() {
  if (process.env.WA_CHROME_PATH) return process.env.WA_CHROME_PATH;
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const candidates = [
    path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    local && path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => p && fs.existsSync(p)); // yoksa puppeteer'ın varsayılanı
}
const BROWSER_PATH = findBrowser();
console.log(`[WA] tarayıcı: ${BROWSER_PATH || "puppeteer varsayılanı"}`);

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: SESSION_DIR }),
  puppeteer: {
    headless: true,
    executablePath: BROWSER_PATH,
    // WhatsApp Web sayfası WSL'de yavaş yüklenebiliyor; varsayılan 180sn dolmasın.
    protocolTimeout: 300000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    ],
  },
});

client.on("qr", async (qr) => {
  status = "qr_pending";
  try {
    latestQR = await qrcode.toDataURL(qr);
  } catch {
    latestQR = null;
  }
  console.log(`[WA] QR hazır - tarayıcıdan http://localhost:${PORT}/qr aç`);
});

// "kimlik doğrulandı"dan sonra "hazır" gelmezse (WhatsApp Web sohbet yüklemesinde takılırsa)
// bir kez kendini yeniden başlatır; ikinci denemede de olmazsa sadece uyarır.
const READY_TIMEOUT_MS = 150000;
let readyTimer = null;
let readyRetries = 0;

client.on("loading_screen", (percent, message) => {
  console.log(`[WA] yükleniyor %${percent} ${message || ""}`);
});

client.on("change_state", (state) => {
  console.log(`[WA] bağlantı durumu: ${state}`);
});

client.on("authenticated", () => {
  status = "authenticated";
  latestQR = null;
  console.log("[WA] kimlik doğrulandı, sohbetler yükleniyor (birkaç dakika sürebilir)...");
  clearTimeout(readyTimer);
  readyTimer = setTimeout(() => {
    if (status !== "authenticated") return;
    if (readyRetries >= 1) {
      console.log("[WA] UYARI: hâlâ hazır değil. Telefonda WhatsApp açık ve internete bağlı mı? " +
                  "Olmazsa telefondan Bağlı cihazlar'dan bu oturumu kaldırıp QR'ı yeniden okut.");
      return;
    }
    readyRetries += 1;
    restartClient(`${READY_TIMEOUT_MS / 1000} sn içinde hazır olmadı`);
  }, READY_TIMEOUT_MS);
});

client.on("ready", () => {
  status = "ready";
  latestQR = null;
  readyRetries = 0;
  clearTimeout(readyTimer);
  console.log("[WA] hazır - mesajlar dinleniyor");
});

client.on("auth_failure", (m) => {
  status = "auth_failure";
  console.log("[WA] auth failure:", m);
});

client.on("disconnected", (reason) => {
  status = "disconnected";
  console.log("[WA] bağlantı koptu:", reason);
  restartClient("disconnected");
});

client.on("message", async (msg) => {
  try {
    if (msg.from === "status@broadcast") return;
    if (msg.fromMe) return;
    if (typeof msg.from !== "string" || msg.from.endsWith("@g.us")) return;

    let pushName = msg.from;
    let phoneNumber = "";
    try {
      const contact = await msg.getContact();
      phoneNumber = typeof contact.number === "string" ? contact.number : "";
      pushName = contact.pushname || contact.name || phoneNumber || msg.from;
    } catch {}
    if (msg.from.endsWith("@lid") && !hasPhoneNumber(msg.from, phoneNumber)) {
      console.log("[WA] LID göndereninin telefon numarası çözümlenemedi; mesaj güvenlik için iletilmedi");
      return;
    }
    if (isBlockedNumber(msg.from, phoneNumber)) return;

    const payload = {
      from: msg.from,               // "<numara>@c.us"
      phoneNumber,
      body: msg.body || "",
      timestamp: msg.timestamp || Math.floor(Date.now() / 1000),
      pushName,
    };

    incoming.emit("message", payload);
    console.log(`[WA] <- ${pushName}: ${payload.body}`);
  } catch (e) {
    console.log("[WA] mesaj işleme hatası:", e);
  }
});

app.get("/status", (req, res) => {
  res.json({ status, qr: latestQR });
});

app.get("/qr", (req, res) => {
  if (status !== "qr_pending" || !latestQR) {
    return res.send(
      `<html><body style="font-family:sans-serif;padding:24px">
       <h2>Durum: ${status}</h2>
       <p>QR kod yok. Zaten bağlı olabilirsiniz veya köprü henüz hazır değil.</p>
       </body></html>`
    );
  }
  res.send(
    `<html><body style="font-family:sans-serif;padding:24px;text-align:center">
     <h2>WhatsApp Web'e bağlan</h2>
     <img src="${latestQR}" style="width:320px;height:320px" />
     <p>Telefonunuzdan WhatsApp → Bağlı Cihazlar → Cihaz Bağla ile tarayın.</p>
     </body></html>`
  );
});

app.post("/send", async (req, res) => {
  const { to, message } = req.body || {};
  if (!to || !message) {
    return res.status(400).json({ ok: false, error: "to ve message gerekli" });
  }
  try {
    await client.sendMessage(to, message);
    res.json({ ok: true });
  } catch (e) {
    console.log("[WA] send hatası:", e);
    res.status(500).json({ ok: false, error: String(e) });
  }
});

app.post("/typing", async (req, res) => {
  const { to, on } = req.body || {};
  if (!to) return res.status(400).json({ ok: false, error: "to gerekli" });
  try {
    const chat = await client.getChatById(to);
    if (on) await chat.sendStateTyping();
    else await chat.clearState();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

app.get("/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(": connected\n\n");

  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
});

incoming.on("message", (payload) => {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const c of sseClients) {
    try { c.write(data); } catch {}
  }
});

// initialize başarısız olursa tarayıcıyı kapatıp (artık yetim Chromium kalmasın)
// artan beklemeyle tekrar dener.
let starting = false;
async function startClient(attempt = 1) {
  if (starting) return;
  starting = true;
  try {
    await client.initialize();
    console.log("[WA] initialize tamamlandı");
  } catch (e) {
    console.log(`[WA] initialize hatası (deneme ${attempt}):`, e && e.message ? e.message : e);
    try { await client.destroy(); } catch {}
    starting = false;
    if (attempt < 5) {
      const wait = Math.min(60, 10 * attempt);
      console.log(`[WA] ${wait}sn sonra tekrar denenecek`);
      setTimeout(() => startClient(attempt + 1), wait * 1000);
    } else {
      console.log("[WA] 5 denemede başlatılamadı; wa_session silip tekrar dene (README adımları)");
    }
    return;
  }
  starting = false;
}

async function restartClient(reason) {
  console.log(`[WA] yeniden başlatılıyor (${reason})`);
  try { await client.destroy(); } catch {}
  setTimeout(() => startClient(1), 5000);
}

startClient();

app.listen(PORT, HOST, () => {
  console.log(`[WA] köprü http://${HOST}:${PORT} üzerinde dinliyor`);
  console.log(`[WA] oturum klasörü: ${SESSION_DIR}`);
});