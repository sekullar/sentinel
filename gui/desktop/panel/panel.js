// Bağlantılar paneli: servisler (durum, başlat/durdur/yeniden başlat), günlük ve eşleştirme kartları.
const api = window.panelApi;
const STATE_TEXT = { running: "çalışıyor", external: "dışarıda açık", starting: "açılıyor", stopped: "durduruldu",
                     crashed: "çöktü, yeniden başlatılıyor", failed: "başarısız", unknown: "bilinmiyor" };
const LEVEL_TEXT = { ok: "bağlı", action: "eşleştirme bekliyor", starting: "hazırlanıyor", error: "sorun var", off: "kapalı" };

const services = new Map();
let logId = null;
let lastConnectors = "";

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderServices() {
  const box = document.getElementById("services");
  box.replaceChildren();
  for (const s of services.values()) {
    const row = el("div", "row");
    row.append(el("span", `dot ${s.state}`));
    const grow = el("div", "grow");
    grow.append(el("span", "name", s.label), el("span", "detail", s.detail || STATE_TEXT[s.state] || s.state));
    row.append(grow);
    const busy = s.state === "starting";
    const running = ["running", "starting", "crashed"].includes(s.state);
    if (s.state !== "external") {
      const main = el("button", "", running ? "Yeniden başlat" : "Başlat");
      main.disabled = busy;
      main.onclick = () => act(s.id, running ? "restart" : "start", main);
      row.append(main);
      if (running) {
        const stop = el("button", "", "Durdur");
        stop.onclick = () => act(s.id, "stop", stop);
        row.append(stop);
      }
    }
    box.append(row);
  }
  const pick = document.getElementById("log-pick");
  if (pick.options.length !== services.size) {
    pick.replaceChildren(...[...services.values()].map((s) => { const o = el("option", "", s.label); o.value = s.id; return o; }));
    if (!logId && services.size) logId = pick.value = [...services.keys()][0];
    pick.value = logId;
  }
}

async function act(id, action, btn) {
  btn.disabled = true;
  try { await api.action(id, action); } finally { btn.disabled = false; refreshConnectors(); }
}

async function refreshConnectors() {
  const list = await api.connectors();
  const key = JSON.stringify(list);
  if (key === lastConnectors) return;          // değişmediyse yeniden çizme (QR titremesin)
  lastConnectors = key;
  const box = document.getElementById("connectors");
  box.replaceChildren();
  for (const c of list) {
    const card = el("article", "card");
    const head = el("div", "card-head");
    head.append(el("span", `dot ${c.level}`), el("strong", "", c.label), el("span", `badge ${c.level}`, LEVEL_TEXT[c.level] || c.level));
    card.append(head, el("p", "", c.text));
    if (c.qr) {
      const img = el("img", "qr");
      img.src = c.qr;
      img.alt = `${c.label} eşleştirme QR kodu`;
      card.append(img);
    }
    if (c.level === "off") {
      const b = el("button", "", "Köprüyü başlat");
      b.style.marginTop = "12px";
      b.onclick = () => act(c.service, "start", b);
      card.append(b);
    }
    box.append(card);
  }
}

function appendLog(entry) {
  const pre = document.getElementById("log");
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
  const line = el("span", entry.stream === "err" ? "err" : "", entry.line + "\n");
  pre.append(line);
  while (pre.childNodes.length > 400) pre.firstChild.remove();
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}

async function showLogs(id) {
  logId = id;
  const pre = document.getElementById("log");
  pre.replaceChildren();
  for (const e of await api.logs(id)) appendLog(e);
  pre.scrollTop = pre.scrollHeight;
}

async function init() {
  for (const s of await api.services()) services.set(s.id, s);
  renderServices();
  if (logId) showLogs(logId);
  document.getElementById("log-pick").onchange = (e) => showLogs(e.target.value);
  api.onUpdate((snap) => { services.set(snap.id, snap); renderServices(); refreshConnectors(); });
  api.onLog((entry) => { if (entry.id === logId) appendLog(entry); });
  refreshConnectors();
  setInterval(refreshConnectors, 3000);   // QR kodu ~20 sn'de bir yenilenir
}

init();
