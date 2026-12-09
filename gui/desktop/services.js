// Sentinel masaüstü - arka plan süreç yöneticisi
// main.py, WhatsApp köprüsü ve (geliştirmede) Vite'ı başlatır, izler, çökünce yeniden başlatır,
// kapanışta süreç ağacıyla birlikte durdurur. Electron'a bağımlı değildir (node --test ile sınanır).

const { spawn, spawnSync } = require("child_process");
const EventEmitter = require("events");
const http = require("http");

const LOG_LINES = 400;            // servis başına tutulan son log satırı
const RESTART_WINDOW_MS = 120_000;
const MAX_RESTARTS = 5;           // bu pencerede en fazla bu kadar otomatik yeniden başlatma
const RESTART_DELAY_MS = 3_000;

/** Adres yanıt veriyor mu (herhangi bir HTTP durumu, 401 dahil = ayakta). */
function probe(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}

async function waitFor(url, timeoutMs, isCancelled = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCancelled()) return false;
    if (await probe(url)) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

/** Windows'ta alt süreçleriyle birlikte öldür (köprünün Chrome'u, Python'un iş parçacıkları). */
function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  }
}

class Service {
  /**
   * @param {object} spec {id, label, command, args, cwd, env, readyUrl, readyTimeoutMs, autoStart, shell}
   */
  constructor(spec, emit) {
    this.spec = spec;
    this.emit = emit;
    this.child = null;
    this.state = "stopped";        // stopped | starting | running | external | crashed | failed
    this.detail = "";
    this.logs = [];
    this.restarts = [];            // otomatik yeniden başlatma zamanları
    this.stopping = false;
    this.restartTimer = null;
  }

  snapshot() {
    return { id: this.spec.id, label: this.spec.label, state: this.state, detail: this.detail,
             pid: this.child ? this.child.pid : null, readyUrl: this.spec.readyUrl || null };
  }

  _set(state, detail = "") {
    this.state = state;
    this.detail = detail;
    this.emit("update", this.snapshot());
  }

  _log(line, stream = "out") {
    const entry = { t: Date.now(), stream, line };
    this.logs.push(entry);
    if (this.logs.length > LOG_LINES) this.logs.splice(0, this.logs.length - LOG_LINES);
    this.emit("log", { id: this.spec.id, ...entry });
  }

  async start({ manual = false } = {}) {
    if (this.child && this.child.exitCode === null) return;
    clearTimeout(this.restartTimer);
    if (manual) this.restarts = [];
    this.stopping = false;
    // Kullanıcı zaten elle çalıştırıyorsa (ör. terminalde python main.py) ikinci kopyayı açma.
    if (this.spec.readyUrl && (await probe(this.spec.readyUrl))) {
      this._set("external", "zaten çalışıyor (bu uygulama başlatmadı)");
      return;
    }
    if (this.spec.prepare) {
      const err = await this.spec.prepare((l) => this._log(l));
      if (err) { this._set("failed", err); return; }
    }
    this._set("starting");
    const env = { ...process.env, ...(this.spec.env || {}) };
    let child;
    try {
      child = spawn(this.spec.command, this.spec.args || [], {
        cwd: this.spec.cwd, env, windowsHide: true, shell: !!this.spec.shell,
        stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
      });
    } catch (e) {
      this._set("failed", `başlatılamadı: ${e.message}`);
      return;
    }
    this.child = child;
    const pipe = (stream, name) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const l of lines) if (l.trim()) this._log(l, name);
      });
    };
    pipe(child.stdout, "out");
    pipe(child.stderr, "err");
    child.on("error", (e) => {
      this._log(`süreç hatası: ${e.message}`, "err");
      // Hiç başlayamadıysa (ENOENT vb.) 'exit' gelmeyebilir: "açılıyor"da asılı kalmasın.
      if (this.child === child && child.pid === undefined) {
        this.child = null;
        const hint = e.code === "ENOENT" ? ` — '${this.spec.command}' bulunamadı` : "";
        this._set("failed", `başlatılamadı: ${e.message}${hint}`);
      }
    });
    child.on("exit", (code, signal) => this._onExit(child, code, signal));

    if (child.pid === undefined) {                 // spawn anında başarısız: 'error' olayını bekle
      await new Promise((r) => setTimeout(r, 50));
      if (this.state === "failed") return;
    }
    if (this.spec.readyUrl) {
      const ok = await waitFor(this.spec.readyUrl, this.spec.readyTimeoutMs || 90_000,
                               () => this.child !== child || child.exitCode !== null);
      if (this.child === child && child.exitCode === null) {
        this._set(ok ? "running" : "starting", ok ? "" : "yanıt bekleniyor (yavaş açılıyor)");
      }
    } else if (child.exitCode === null) {
      this._set("running");
    }
  }

  _onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this._log(`süreç kapandı (kod ${code}${signal ? ", sinyal " + signal : ""})`, "err");
    if (this.stopping) { this._set("stopped"); return; }
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restarts.length >= MAX_RESTARTS) {
      this._set("failed", `${MAX_RESTARTS} kez üst üste çöktü; günlüğe bakıp elle yeniden başlat`);
      return;
    }
    this.restarts.push(now);
    this._set("crashed", `kod ${code}; ${RESTART_DELAY_MS / 1000} sn sonra yeniden başlatılıyor`);
    this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY_MS);
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    if (this.child) killTree(this.child);
    else if (this.state !== "external") this._set("stopped");
  }

  async restart() {
    this.stop();
    await new Promise((r) => setTimeout(r, 800));
    await this.start({ manual: true });
  }

  send(text) {
    if (this.child && this.child.stdin.writable) this.child.stdin.write(text + "\n");
  }
}

class ServiceManager extends EventEmitter {
  constructor(specs) {
    super();
    this.services = new Map();
    for (const spec of specs) {
      this.services.set(spec.id, new Service(spec, (ev, data) => this.emit(ev, data)));
    }
  }

  get(id) { return this.services.get(id); }
  list() { return [...this.services.values()].map((s) => s.snapshot()); }
  logs(id) { const s = this.get(id); return s ? s.logs.slice() : []; }

  /** Sırayla başlat: autoStart olanlar, tanımlandığı sırayla (köprü main.py'den önce). */
  async startAll() {
    // SENTINEL_DESKTOP_SKIP=whatsapp_bridge,... : deneme/bakım için bazı servisleri otomatik başlatma
    const skip = new Set((process.env.SENTINEL_DESKTOP_SKIP || "").split(",").map((x) => x.trim()).filter(Boolean));
    for (const s of this.services.values()) {
      if (skip.has(s.spec.id) || s.spec.autoStart === false ||
          (typeof s.spec.autoStart === "function" && !s.spec.autoStart())) {
        s._set("stopped", "otomatik başlatma kapalı");
        continue;
      }
      await s.start();
    }
  }

  stopAll() { for (const s of this.services.values()) s.stop(); }
}

module.exports = { ServiceManager, Service, probe, waitFor, killTree };
