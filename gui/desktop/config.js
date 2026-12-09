// Sentinel masaüstü - servis ve bağlantı (connector) tanımları.
// Yeni bir "özel eklenti" (QR/oturum gerektiren köprü) eklemek için SERVICES'e süreci, CONNECTORS'a
// durum adresini ve durum çevirisini eklemek yeter; panel kartı kendiliğinden çıkar.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// Kurulu (paketlenmiş) uygulama: resources/bundle içinde gömülü Python + Sentinel kodu gelir. Kod kurulum
// klasöründe değil %LOCALAPPDATA%/Sentinel/app altında çalışır: kişisel veriler (hafıza, şifre, oturumlar) kodun
// yanına yazıldığı için orada durmalı, yoksa Hub'ın güncellemesi (kurulum klasörünü yeniler) hepsini silerdi.
const BUNDLE = process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, "bundle", "app", "main.py"))
  ? path.join(process.resourcesPath, "bundle") : null;
const DATA_HOME = path.join(process.env.LOCALAPPDATA || require("os").homedir(), "Sentinel");
const ROOT = BUNDLE ? path.join(DATA_HOME, "app") : path.resolve(__dirname, "..");
const GUI_DIR = path.join(ROOT, "gui");
const BRIDGE_DIR = path.join(ROOT, "whatsapp_bridge");
const SETUP_FILE = path.join(DATA_HOME, "setup.json");

/** Paketteki kodu veri klasörüne kopyala (yalnız sürüm değişince). Kişisel dosyalar pakette olmadığı için dokunulmaz. */
let syncing = null;
function syncBundle(log) {
  if (!BUNDLE) return Promise.resolve(null);
  if (!syncing) syncing = (async () => {
    const src = path.join(BUNDLE, "app");
    const ver = (dir) => { try { return fs.readFileSync(path.join(dir, ".bundle-version"), "utf8").trim(); } catch { return ""; } };
    if (ver(src) && ver(src) === ver(ROOT)) return null;
    log(`Sentinel dosyaları hazırlanıyor (${ver(src) || "?"})...`);
    try {
      fs.mkdirSync(ROOT, { recursive: true });
      // derlenmiş arayüz ve köprü bağımlılıkları sürüme özgü: eskileri kalmasın
      for (const d of [path.join(ROOT, "gui", "dist"), path.join(ROOT, "whatsapp_bridge", "node_modules")]) {
        fs.rmSync(d, { recursive: true, force: true });
      }
      await fs.promises.cp(src, ROOT, { recursive: true, force: true });
      return null;
    } catch (e) {
      syncing = null;
      return `Sentinel dosyaları kopyalanamadı: ${e.message}`;
    }
  })();
  return syncing;
}

/** Hub'ın kurulumda seçtirdiği modeller (setup.json) -> main.py ortam değişkenleri. */
function modelEnv() {
  try {
    const s = JSON.parse(fs.readFileSync(SETUP_FILE, "utf8"));
    const ok = (m) => typeof m === "string" && /^[\w.\/:-]{1,120}$/.test(m);
    const env = {};
    if (ok(s.model)) env.OLLAMA_MODEL_NAME = s.model;
    if (ok(s.embed)) env.SENTINEL_EMBED_MODEL = s.embed;
    if (ok(s.vision)) env.SENTINEL_REVIEW_MODEL = s.vision;
    return env;
  } catch {
    return {};
  }
}
const WEB_PORT = 8765;
const DEV_PORT = 5173;
const BRIDGE_PORT = Number(process.env.WA_PORT || 3001);

function disabledPlugins() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(ROOT, "disabled_plugins.json"), "utf8"));
    return new Set(Array.isArray(list) ? list : []);
  } catch {
    return new Set();
  }
}

function webPassword() {
  if (process.env.SENTINEL_WEB_PASSWORD) return process.env.SENTINEL_WEB_PASSWORD;
  try {
    return fs.readFileSync(path.join(ROOT, "web_password.txt"), "utf8").trim();
  } catch {
    return null;   // main.py ilk açılışta üretir; pencere sonra yeniden dener
  }
}

/** Bir komutu çalıştırıp bitmesini bekle (npm install / npm run build). Hata metni ya da null döner. */
function runOnce(cmd, args, cwd, log) {
  return new Promise((resolve) => {
    log(`> ${cmd} ${args.join(" ")}  (${cwd})`);
    const p = spawn(cmd, args, { cwd, shell: true, windowsHide: true });
    const out = (d) => String(d).split(/\r?\n/).filter((l) => l.trim()).forEach((l) => log(l));
    p.stdout.on("data", out);
    p.stderr.on("data", out);
    p.on("error", (e) => resolve(`${cmd} çalıştırılamadı: ${e.message}`));
    p.on("exit", (code) => resolve(code === 0 ? null : `${cmd} ${args.join(" ")} hata kodu ${code}`));
  });
}

/** Python'un TAM yolu. Gezgin'den (çift tık) açılınca PATH terminaldekinden farklı olabiliyor:
 *  "spawn python ENOENT" ile çekirdek hiç başlamadı. Sıra: SENTINEL_PYTHON > `where python` (Microsoft Store
 *  takma adı hariç) > py başlatıcısı > standart kurulum klasörleri. */
function findPython() {
  if (process.env.SENTINEL_PYTHON) return process.env.SENTINEL_PYTHON;
  if (process.platform !== "win32") return "python3";
  const { execFileSync } = require("child_process");
  const ok = (p) => p && fs.existsSync(p) && !/WindowsApps/i.test(p);
  try {
    const hits = execFileSync("where", ["python"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/).map((s) => s.trim());
    const hit = hits.find(ok);
    if (hit) return hit;
  } catch {}
  try {
    const exe = execFileSync("py", ["-3", "-c", "import sys;print(sys.executable)"], { encoding: "utf8", windowsHide: true }).trim();
    if (ok(exe)) return exe;
  } catch {}
  const bases = [path.join(process.env.LOCALAPPDATA || "", "Programs", "Python"), process.env.ProgramFiles || "C:\\Program Files"];
  for (const base of bases) {
    let dirs = [];
    try { dirs = fs.readdirSync(base).filter((d) => /^Python3\d+$/i.test(d)).sort((a, b) => Number(b.slice(7)) - Number(a.slice(7))); } catch {}
    for (const d of dirs) {
      const exe = path.join(base, d, "python.exe");
      if (ok(exe)) return exe;
    }
  }
  return "python";
}

function services({ dev }) {
  const python = BUNDLE ? path.join(BUNDLE, "python", "python.exe") : findPython();
  // Kurulu uygulamada ayrı Node yok: köprü Electron'un kendi Node'uyla çalışır.
  const node = BUNDLE ? process.execPath : (process.env.SENTINEL_NODE || "node");
  const list = [
    {
      id: "whatsapp_bridge",
      label: "WhatsApp köprüsü",
      command: node,
      args: ["index.js"],
      cwd: BRIDGE_DIR,
      env: { WA_PORT: String(BRIDGE_PORT), ...(BUNDLE ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
      readyUrl: `http://127.0.0.1:${BRIDGE_PORT}/status`,
      readyTimeoutMs: 30_000,
      // WhatsApp eklentisi arayüzden kapatıldıysa köprü boşuna açılmasın (panelden elle başlatılabilir).
      autoStart: () => !disabledPlugins().has("whatsapp"),
      prepare: async (log) => {
        const err = await syncBundle(log);
        if (err || BUNDLE) return err;
        if (fs.existsSync(path.join(BRIDGE_DIR, "node_modules"))) return null;
        log("Köprü bağımlılıkları yok, ilk kurulum yapılıyor (npm install)...");
        return runOnce("npm", ["install"], BRIDGE_DIR, log);
      },
    },
    {
      id: "sentinel",
      label: "Sentinel çekirdeği (main.py)",
      command: python,
      args: ["main.py"],
      cwd: ROOT,
      env: { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", WA_BRIDGE_URL: `http://127.0.0.1:${BRIDGE_PORT}`,
             ...(BUNDLE ? { PYTHONNOUSERSITE: "1" } : {}), ...modelEnv() },
      readyUrl: `http://127.0.0.1:${WEB_PORT}/`,
      readyTimeoutMs: 180_000,
      prepare: async (log) => {
        const err = await syncBundle(log);
        if (err || BUNDLE) return err;
        if (dev || fs.existsSync(path.join(GUI_DIR, "dist", "index.html"))) return null;
        log("Arayüz derlenmemiş, derleniyor (npm run build)...");
        if (!fs.existsSync(path.join(GUI_DIR, "node_modules"))) {
          const err = await runOnce("npm", ["install"], GUI_DIR, log);
          if (err) return err;
        }
        return runOnce("npm", ["run", "build"], GUI_DIR, log);
      },
    },
  ];
  if (dev) {
    list.push({
      id: "gui_dev",
      label: "Arayüz geliştirme sunucusu (Vite)",
      command: "npm",
      args: ["run", "dev", "--", "--port", String(DEV_PORT), "--strictPort"],
      cwd: GUI_DIR,
      shell: true,
      readyUrl: `http://127.0.0.1:${DEV_PORT}/`,
      readyTimeoutMs: 60_000,
    });
  }
  return list;
}

// Bağlantı kartları: durum adresi + durumun kullanıcıya gösterilecek hali.
const CONNECTORS = [
  {
    id: "whatsapp",
    label: "WhatsApp",
    service: "whatsapp_bridge",
    statusUrl: `http://127.0.0.1:${BRIDGE_PORT}/status`,
    describe(json) {
      const map = {
        initializing: ["starting", "WhatsApp Web açılıyor..."],
        qr_pending: ["action", "Telefonundan WhatsApp → Bağlı cihazlar → Cihaz bağla ile QR'ı tara"],
        authenticated: ["starting", "QR onaylandı, oturum açılıyor..."],
        ready: ["ok", "Bağlı"],
        auth_failure: ["error", "Oturum reddedildi; köprüyü yeniden başlatıp QR'ı tekrar tara"],
        disconnected: ["error", "Bağlantı koptu; köprüyü yeniden başlat"],
      };
      const [level, text] = map[json.status] || ["starting", `Durum: ${json.status}`];
      return { level, text, qr: json.status === "qr_pending" ? json.qr : null };
    },
  },
];

module.exports = { ROOT, BUNDLE, DATA_HOME, SETUP_FILE, modelEnv, GUI_DIR, WEB_PORT, DEV_PORT, BRIDGE_PORT, services, CONNECTORS, webPassword, disabledPlugins };
