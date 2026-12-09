#!/usr/bin/env node
/**
 * tools/capture-frames.mjs — Headless Chrome CDP frame capture & PNG pixel diff (zero dependencies)
 *
 * Captures deterministic animation frames at specific millisecond timestamps using
 * Chrome DevTools Protocol (CDP), with optional static file serving, reduced-motion
 * emulation, lite mode, and PNG comparison.
 *
 * Usage (Windows paths use forward slashes C:/...):
 *
 *   # Capture intro sequence frames from a built dist/ directory using virtual time:
 *   node tools/capture-frames.mjs \
 *     --dist "C:/Users/asdkr/OneDrive/Belgeler/projeler/sentinel-gui/dist" \
 *     --query "?intro=1&motion-debug=1" \
 *     --times 0,300,700,1100,1300,1650,2000,2350 \
 *     --out "C:/temp/intro-frames"
 *
 *   # Capture against an already running server using ?motion-debug=1 seek mode:
 *   node tools/capture-frames.mjs \
 *     --url "http://127.0.0.1:5173/?intro=1&motion-debug=1" \
 *     --mode seek \
 *     --times 0,300,700,1100 \
 *     --out "C:/temp/seek-frames"
 *
 *   # Capture with prefers-reduced-motion or lite mode:
 *   node tools/capture-frames.mjs --dist "C:/.../dist" --reduced-motion --times 0,200 --out "C:/temp/reduced"
 *   node tools/capture-frames.mjs --dist "C:/.../dist" --lite --times 0,200 --out "C:/temp/lite"
 *
 *   # Compare two directories of matching PNG frames:
 *   node tools/capture-frames.mjs --compare "C:/temp/before" "C:/temp/after"
 *
 * Options:
 *   --url <http://...>       Target URL (mutually exclusive with --dist)
 *   --dist <C:/path/to/dist> Serve static directory on 127.0.0.1 ephemeral port
 *   --query <string>         Query string appended when using --dist (e.g. "?intro=1")
 *   --times <ms,...>         Comma-separated millisecond timestamps (default: 0,300,700,1100)
 *   --out <C:/path/to/dir>   Output directory for frame_<ms>ms.png files
 *   --mode <virtual|seek>    "virtual" (default, CDP virtual time for multi-stage timelines)
 *                            or "seek" (window.__motion.seek / Web Animations currentTime)
 *   --width <px>             Viewport width (default: 1280)
 *   --height <px>            Viewport height (default: 800)
 *   --theme <dark|light>     Force theme in localStorage before load (default: dark)
 *   --perf <full|lite|auto>  Force sentinel-perf in localStorage (default: full; lite if --lite)
 *   --lite                   Shortcut for --perf lite
 *   --reduced-motion         Emulate prefers-reduced-motion: reduce via CDP
 *   --chrome <C:/path/exe>   Explicit Chrome/Edge executable path
 *   --trace <C:/path.json>   Record CDP Tracing (blink.user_timing,devtools.timeline) summary
 *   --compare <dirA> <dirB>  Compare matching PNG files between two directories
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function toPosixPath(p) {
  return String(p || "").replace(/\\/g, "/");
}

function findChrome(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Chrome executable not found at: ${explicitPath}`);
    }
    return explicitPath;
  }
  const candidates = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(
      process.env.LOCALAPPDATA || "",
      "Google/Chrome/Application/chrome.exe",
    ),
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return toPosixPath(candidate);
    }
  }
  throw new Error(
    "Chrome/Edge executable not found. Pass --chrome 'C:/path/to/chrome.exe'.",
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startStaticServer(distDir) {
  const absDist = path.resolve(distDir);
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const reqPath = decodeURIComponent(urlObj.pathname);

      // Stub /api/* calls with quick empty JSON so UI doesn't hang or spam errors in offline capture
      if (reqPath.startsWith("/api/")) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        if (reqPath === "/api/llm") {
          res.end(JSON.stringify({ provider: "ollama", gemini_key_present: false, models: [] }));
        } else if (reqPath === "/api/battery") {
          res.end(JSON.stringify({ result: "100%" }));
        } else if (reqPath === "/api/away/status") {
          res.end(JSON.stringify({ on: false }));
        } else if (reqPath === "/api/plugins") {
          res.end(JSON.stringify({ plugins: [] }));
        } else if (reqPath === "/api/plugin-settings") {
          res.end(JSON.stringify({ fields: [] }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }

      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      let filePath = path.join(absDist, rel);
      if (!filePath.startsWith(absDist) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(absDist, "index.html");
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(filePath).pipe(res);
    });

    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of [...set]) {
            fn(msg.params || {});
          }
        }
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  once(method, predicate = () => true, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        if (predicate(params)) {
          clearTimeout(timer);
          off();
          resolve(params);
        }
      });
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export async function launchHeadlessChrome({ chromePath, width = 1280, height = 800 } = {}) {
  const exe = findChrome(chromePath);
  const debugPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-cdp-"));

  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--hide-scrollbars",
    "--mute-audio",
    "--force-device-scale-factor=1",
    `--window-size=${width},${height}`,
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];

  const proc = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderrBuf = "";
  proc.stderr.on("data", (chunk) => {
    stderrBuf += String(chunk);
  });

  const versionUrl = `http://127.0.0.1:${debugPort}/json/list`;
  let target = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(versionUrl);
      if (res.ok) {
        const list = await res.json();
        target = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
        if (target) break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!target) {
    proc.kill();
    throw new Error(`Chrome CDP did not become ready on port ${debugPort}.\n${stderrBuf}`);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", (e) => reject(new Error(`WS error: ${e.message || e}`)), { once: true });
  });

  const cdp = new CdpClient(ws);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });

  return {
    cdp,
    proc,
    close: async () => {
      cdp.close();
      try {
        proc.kill();
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 200));
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

// ---------- Minimal zero-dependency PNG decoder for pixel diffing ----------
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buffer.subarray(0, 8).equals(sig)) {
    throw new Error("Invalid PNG signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const out = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  const curRow = Buffer.alloc(stride);

  let rawOffset = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rawOffset++];
    for (let i = 0; i < stride; i++) {
      const x = raw[rawOffset++];
      const a = i >= bpp ? curRow[i - bpp] : 0;
      const b = prevRow[i];
      const c = i >= bpp ? prevRow[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
      curRow[i] = val;
    }
    curRow.copy(prevRow);
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const si = x * bpp;
      const di = rowBase + x * 4;
      out[di] = curRow[si];
      out[di + 1] = curRow[si + 1];
      out[di + 2] = curRow[si + 2];
      out[di + 3] = bpp === 4 ? curRow[si + 3] : 255;
    }
  }

  return { width, height, data: out };
}

export function comparePngFiles(fileA, fileB, aaThreshold = 4) {
  const a = decodePng(fs.readFileSync(fileA));
  const b = decodePng(fs.readFileSync(fileB));
  if (a.width !== b.width || a.height !== b.height) {
    return {
      sameDimensions: false,
      widthA: a.width,
      heightA: a.height,
      widthB: b.width,
      heightB: b.height,
    };
  }

  const totalPixels = a.width * a.height;
  let exactDiffPixels = 0;
  let aboveAaPixels = 0;
  let maxChannelDiff = 0;
  let sumAbsDiff = 0;

  for (let i = 0; i < a.data.length; i += 4) {
    const dr = Math.abs(a.data[i] - b.data[i]);
    const dg = Math.abs(a.data[i + 1] - b.data[i + 1]);
    const db = Math.abs(a.data[i + 2] - b.data[i + 2]);
    const da = Math.abs(a.data[i + 3] - b.data[i + 3]);
    const m = Math.max(dr, dg, db, da);
    if (m > 0) {
      exactDiffPixels++;
      sumAbsDiff += (dr + dg + db + da) / 4;
      if (m > maxChannelDiff) maxChannelDiff = m;
      if (m > aaThreshold) aboveAaPixels++;
    }
  }

  return {
    sameDimensions: true,
    width: a.width,
    height: a.height,
    totalPixels,
    exactDiffPixels,
    exactDiffPct: Number(((exactDiffPixels / totalPixels) * 100).toFixed(4)),
    aboveAaPixels,
    aboveAaPct: Number(((aboveAaPixels / totalPixels) * 100).toFixed(4)),
    maxChannelDiff,
    meanChannelDiff: Number((sumAbsDiff / totalPixels).toFixed(4)),
  };
}

function parseArgs(argv) {
  const opts = {
    url: null,
    dist: null,
    query: "",
    times: [0, 300, 700, 1100],
    out: null,
    mode: "virtual",
    width: 1280,
    height: 800,
    theme: "dark",
    perf: "full",
    reducedMotion: false,
    chrome: null,
    trace: null,
    compare: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url") opts.url = argv[++i];
    else if (arg === "--dist") opts.dist = argv[++i];
    else if (arg === "--query") opts.query = argv[++i];
    else if (arg === "--times") {
      opts.times = argv[++i]
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .sort((a, b) => a - b);
    } else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--mode") opts.mode = argv[++i];
    else if (arg === "--width") opts.width = Number(argv[++i]);
    else if (arg === "--height") opts.height = Number(argv[++i]);
    else if (arg === "--theme") opts.theme = argv[++i];
    else if (arg === "--perf") opts.perf = argv[++i];
    else if (arg === "--lite") opts.perf = "lite";
    else if (arg === "--reduced-motion") opts.reducedMotion = true;
    else if (arg === "--chrome") opts.chrome = argv[++i];
    else if (arg === "--trace") opts.trace = argv[++i];
    else if (arg === "--compare") {
      opts.compare = [argv[++i], argv[++i]];
    }
  }
  return opts;
}

async function advanceVirtualTime(cdp, budgetMs) {
  if (budgetMs <= 0) return;
  const expired = cdp.once("Emulation.virtualTimeBudgetExpired", () => true, 30000);
  await cdp.send("Emulation.setVirtualTimePolicy", {
    policy: "pauseIfNetworkFetchesPending",
    budget: budgetMs,
    maxVirtualTimeTaskStarvationCount: 10000,
  });
  await expired;
}

async function captureFrames(opts) {
  let staticSrv = null;
  let targetUrl = opts.url;
  if (opts.dist) {
    staticSrv = await startStaticServer(opts.dist);
    const q = opts.query ? (opts.query.startsWith("?") ? opts.query : `?${opts.query}`) : "";
    targetUrl = `${staticSrv.url}/${q}`;
  }
  if (!targetUrl) {
    throw new Error("Provide either --url or --dist");
  }
  if (!opts.out) {
    throw new Error("Provide --out <dir>");
  }

  fs.mkdirSync(opts.out, { recursive: true });
  const browser = await launchHeadlessChrome({
    chromePath: opts.chrome,
    width: opts.width,
    height: opts.height,
  });

  const traceChunks = [];
  try {
    const { cdp } = browser;

    if (opts.reducedMotion) {
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
    }

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        try {
          localStorage.setItem("sentinel-theme", ${JSON.stringify(opts.theme)});
          localStorage.setItem("sentinel-perf", ${JSON.stringify(opts.perf)});
          localStorage.setItem("sentinel-language", "tr");
          sessionStorage.removeItem("sentinel-intro-seen");
        } catch {}
      `,
    });

    if (opts.trace) {
      cdp.on("Tracing.dataCollected", (params) => {
        if (Array.isArray(params.value)) {
          traceChunks.push(...params.value);
        }
      });
      await cdp.send("Tracing.start", {
        categories: "devtools.timeline,blink.user_timing",
        transferMode: "ReportEvents",
      });
    }

    const captured = [];

    if (opts.mode === "virtual") {
      // Navigate first, wait for load, then lock both JS virtual clock and Web Animations to exact ms
      const loadDone = cdp.once("Page.loadEventFired", () => true, 15000);
      await cdp.send("Page.navigate", { url: targetUrl });
      await loadDone;

      await cdp.send("Emulation.setVirtualTimePolicy", {
        policy: "pause",
      });

      // Flush 1ms of virtual time so React passive useEffect timers (e.g. IntroSequence
      // LOCK_AT_MS/HANDOFF_AT_MS) are deterministically registered before t=0.
      await advanceVirtualTime(cdp, 1);

      // Install a WeakMap tracker in the page so newly spawned CSS/WAAPI animations
      // (e.g. at LOCK_AT_MS=1100 or HANDOFF_AT_MS=1650) are anchored to the virtual ms
      // at which they first appeared, eliminating compositor wall-clock drift during screenshots.
      await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const starts = new WeakMap();
          window.__captureSyncAnimations = (virtualMs) => {
            const anims = document.getAnimations();
            for (const a of anims) {
              if (!starts.has(a)) {
                starts.set(a, virtualMs);
              }
              const startMs = starts.get(a);
              const rel = Math.max(0, virtualMs - startMs);
              try {
                a.pause();
                a.currentTime = rel;
              } catch {}
            }
            return anims.length;
          };
          window.__captureSyncAnimations(0);
        })()`,
      });

      let currentVirtualMs = 0;
      for (const t of opts.times) {
        const delta = t - currentVirtualMs;
        if (delta > 0) {
          await advanceVirtualTime(cdp, delta);
          currentVirtualMs = t;
        }
        await cdp.send("Runtime.evaluate", {
          expression: `window.__captureSyncAnimations(${t})`,
        });
        // Flush a single frame of style/compositor commit before screenshot
        const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
        const outFile = toPosixPath(path.join(opts.out, `frame_${String(t).padStart(4, "0")}ms.png`));
        fs.writeFileSync(outFile, Buffer.from(data, "base64"));
        captured.push({ ms: t, path: outFile });
      }
    } else {
      // "seek" mode: load normally, wait for mount, then use window.__motion.seek(ms) or getAnimations()
      const loadDone = cdp.once("Page.loadEventFired", () => true, 20000);
      await cdp.send("Page.navigate", { url: targetUrl });
      await loadDone;
      await new Promise((r) => setTimeout(r, 150));

      for (const t of opts.times) {
        await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            if (window.__motion && typeof window.__motion.seek === "function") {
              window.__motion.seek(${t});
            } else {
              for (const a of document.getAnimations()) {
                try { a.pause(); a.currentTime = ${t}; } catch {}
              }
            }
          })()`,
        });
        await new Promise((r) => setTimeout(r, 50));
        const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
        const outFile = toPosixPath(path.join(opts.out, `frame_${String(t).padStart(4, "0")}ms.png`));
        fs.writeFileSync(outFile, Buffer.from(data, "base64"));
        captured.push({ ms: t, path: outFile });
      }
    }

    let traceSummary = null;
    if (opts.trace) {
      const traceDone = cdp.once("Tracing.tracingComplete", () => true, 15000);
      await cdp.send("Tracing.end");
      await traceDone;
      let layoutCount = 0;
      let paintCount = 0;
      let compositeCount = 0;
      for (const ev of traceChunks) {
        if (ev.ph !== "X" && ev.ph !== "B") continue;
        if (ev.name === "Layout") layoutCount++;
        else if (ev.name === "Paint") paintCount++;
        else if (ev.name === "CompositeLayers") compositeCount++;
      }
      traceSummary = {
        totalEvents: traceChunks.length,
        layoutCount,
        paintCount,
        compositeCount,
      };
      fs.writeFileSync(
        opts.trace,
        JSON.stringify({ summary: traceSummary }, null, 2),
        "utf8",
      );
    }

    return { captured, traceSummary };
  } finally {
    await browser.close();
    if (staticSrv) {
      await staticSrv.close();
    }
  }
}

async function runCompare(dirA, dirB) {
  const filesA = fs
    .readdirSync(dirA)
    .filter((f) => f.endsWith(".png"))
    .sort();
  const results = [];
  for (const file of filesA) {
    const pA = toPosixPath(path.join(dirA, file));
    const pB = toPosixPath(path.join(dirB, file));
    if (!fs.existsSync(pB)) {
      results.push({ file, error: "Missing in dirB" });
      continue;
    }
    results.push({ file, ...comparePngFiles(pA, pB) });
  }
  return results;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare) {
    const results = await runCompare(opts.compare[0], opts.compare[1]);
    console.log(JSON.stringify(results, null, 2));
  } else {
    const result = await captureFrames(opts);
    console.log(JSON.stringify(result, null, 2));
  }
}
