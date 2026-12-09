"""
Sentinel - Asgari MCP istemcisi (core/agent/mcp_client.py)

Claude Code'un kullandığı MCP sunucularını (Photoshop vb.) Sentinel'in de kullanabilmesi için.
Ek paket gerektirmez: MCP'nin stdio taşıması satır başına bir JSON-RPC mesajıdır.

- Sunucu ilk araç çağrısında başlatılır (tembel), ölürse sonraki çağrıda yeniden başlar.
- Tek kilit: aynı anda tek istek (Sentinel zaten araçları sırayla çağırır).
- Sunucunun stderr'i log dosyasına akar; stdout yalnız JSON-RPC içindir.
"""
import json
import os
import queue
import shutil
import subprocess
import threading
import time
from typing import Optional

from core.logs import log

PROTOCOL_VERSION = "2025-06-18"
CLIENT_INFO = {"name": "sentinel", "version": "1.0"}


class MCPError(RuntimeError):
    pass


class MCPClient:
    def __init__(self, name: str, command: list, env: Optional[dict] = None,
                 start_timeout: float = 90.0, call_timeout: float = 180.0):
        self.name = name
        self.command = command
        self.env = env or {}
        self.start_timeout = start_timeout
        self.call_timeout = call_timeout
        self._proc: Optional[subprocess.Popen] = None
        self._lines: "queue.Queue[Optional[str]]" = queue.Queue()
        self._next_id = 0
        self._lock = threading.RLock()
        self._tools: Optional[list] = None
        self.server_instructions = ""

    # -- süreç -----------------------------------------------------------------
    def _resolve(self) -> list:
        cmd = list(self.command)
        exe = shutil.which(cmd[0]) or cmd[0]      # Windows'ta npx -> npx.cmd
        return [exe] + cmd[1:]

    def alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _start(self):
        env = {**os.environ, **self.env}
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        self._proc = subprocess.Popen(
            self._resolve(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, creationflags=flags, bufsize=0)
        self._lines = queue.Queue()
        threading.Thread(target=self._read_stdout, args=(self._proc, self._lines), daemon=True).start()
        threading.Thread(target=self._read_stderr, args=(self._proc,), daemon=True).start()
        result = self._request("initialize", {
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {}, "clientInfo": CLIENT_INFO,
        }, timeout=self.start_timeout)
        self.server_instructions = (result or {}).get("instructions", "") or ""
        self._notify("notifications/initialized", {})
        log(f"[MCP] {self.name} başladı ({(result or {}).get('serverInfo', {})})")

    @staticmethod
    def _read_stdout(proc, lines):
        for raw in iter(proc.stdout.readline, b""):
            lines.put(raw.decode("utf-8", errors="replace"))
        lines.put(None)                                  # süreç kapandı

    def _read_stderr(self, proc):
        for raw in iter(proc.stderr.readline, b""):
            text = raw.decode("utf-8", errors="replace").rstrip()
            if text:
                log(f"[MCP:{self.name}] {text[:300]}")

    def close(self):
        with self._lock:
            if self._proc is not None:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None
            self._tools = None

    def _ensure(self):
        if not self.alive():
            self._proc = None
            self._tools = None
            self._start()

    # -- JSON-RPC --------------------------------------------------------------
    def _send(self, msg: dict):
        data = (json.dumps(msg, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            self._proc.stdin.write(data)
            self._proc.stdin.flush()
        except (OSError, ValueError) as e:
            raise MCPError(f"{self.name} sunucusuna yazılamadı: {e}")

    def _notify(self, method: str, params: dict):
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _request(self, method: str, params: dict, timeout: float) -> dict:
        self._next_id += 1
        req_id = self._next_id
        self._send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        deadline = time.time() + timeout
        while True:
            left = deadline - time.time()
            if left <= 0:
                raise MCPError(f"{self.name}: '{method}' {int(timeout)} sn içinde cevap vermedi")
            try:
                line = self._lines.get(timeout=left)
            except queue.Empty:
                continue
            if line is None:
                raise MCPError(f"{self.name} sunucusu kapandı")
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if "method" in msg and "id" in msg:
                # Sunucudan istek (ping, roots/list, sampling...): desteklemiyoruz, kibarca reddet.
                if msg["method"] == "ping":
                    self._send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
                else:
                    self._send({"jsonrpc": "2.0", "id": msg["id"],
                                "error": {"code": -32601, "message": "desteklenmiyor"}})
                continue
            if msg.get("id") != req_id:
                continue                                  # bildirim ya da eski cevap
            if "error" in msg:
                err = msg["error"] or {}
                raise MCPError(f"{self.name}: {err.get('message', err)}")
            return msg.get("result") or {}

    # -- MCP -------------------------------------------------------------------
    def list_tools(self) -> list:
        with self._lock:
            self._ensure()
            if self._tools is None:
                tools, cursor = [], None
                while True:
                    params = {"cursor": cursor} if cursor else {}
                    res = self._request("tools/list", params, timeout=self.call_timeout)
                    tools += res.get("tools", [])
                    cursor = res.get("nextCursor")
                    if not cursor:
                        break
                self._tools = tools
            return self._tools

    def call_tool(self, name: str, arguments: dict) -> dict:
        """Ham MCP sonucu: {"content": [...], "isError": bool}. Sunucu ölmüşse bir kez yeniden dener."""
        with self._lock:
            for attempt in (1, 2):
                try:
                    self._ensure()
                    return self._request("tools/call", {"name": name, "arguments": arguments or {}},
                                         timeout=self.call_timeout)
                except MCPError:
                    if attempt == 2 or self.alive():
                        raise
                    log(f"[MCP] {self.name} kapanmış, yeniden başlatılıyor", level="warning")
                    self._proc = None


def content_text(result: dict, limit: int = 4000) -> str:
    """MCP içerik bloklarını modele verilecek metne çevirir. Görseller yer tutucu olur
    (ana model görsel okuyamıyor); diske kaydedilmiş dosya yolları metinde zaten geçer."""
    parts = []
    for block in result.get("content", []) or []:
        kind = block.get("type")
        if kind == "text":
            parts.append(block.get("text", ""))
        elif kind == "image":
            parts.append(f"[görsel döndü: {block.get('mimeType', 'image')}, görüntüleyemiyorum]")
        elif kind == "resource":
            res = block.get("resource", {})
            parts.append(res.get("text") or f"[kaynak: {res.get('uri', '?')}]")
        else:
            parts.append(f"[{kind}]")
    if not parts and result.get("structuredContent") is not None:
        parts.append(json.dumps(result["structuredContent"], ensure_ascii=False))
    text = "\n".join(p for p in parts if p).strip()
    if len(text) > limit:
        text = text[:limit] + f"\n...(kısaltıldı, toplam {len(text)} karakter)"
    return text
