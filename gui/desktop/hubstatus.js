// Sentinel Hub için yerel durum köprüsü: kısayol ve dinleme durumunu 127.0.0.1 üzerinden okutur/değiştirtir.
// Keşif dosyası ~/.dynbar-ecosystem/sentinel.json ({port, token, pid}); istekler "Authorization: Bearer <token>" ister.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const DIR = path.join(os.homedir(), ".dynbar-ecosystem");
const FILE = path.join(DIR, "sentinel.json");
let server = null;

function start(h) {
  const token = crypto.randomBytes(16).toString("hex");
  server = http.createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    const host = String(req.headers.host || "");
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || req.headers.origin) return send(403, { error: "forbidden" });
    if (req.headers.authorization !== "Bearer " + token) return send(401, { error: "auth" });
    const url = req.url.split("?")[0];
    if (req.method === "GET" && url === "/status") return send(200, h.status());
    if (req.method === "POST" && (url === "/shortcut" || url === "/wake")) {
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on("end", () => {
        try {
          const j = body ? JSON.parse(body) : {};
          if (url === "/wake") { h.toggleWake(); return send(200, { ok: true }); }
          return send(200, h.setShortcut(String(j.accelerator || "")));
        } catch { return send(400, { error: "bad" }); }
      });
      return;
    }
    send(404, { error: "yok" });
  });
  server.listen(0, "127.0.0.1", () => {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify({ port: server.address().port, token, pid: process.pid, version: h.version }));
    } catch { /* keşif dosyası yazılamazsa Hub bağlanamaz, uygulama etkilenmez */ }
  });
  server.on("error", () => {});
}

function stop() {
  try { if (server) server.close(); } catch { /* yok say */ }
  try { const j = JSON.parse(fs.readFileSync(FILE, "utf8")); if (j.pid === process.pid) fs.unlinkSync(FILE); } catch { /* yok say */ }
}

module.exports = { start, stop };
