"""
Sentinel Agent Runtime - Kendi yazdığı araçlar (core/agent/skills.py)

Ajan, ihtiyaç duyduğu ama elinde olmayan bir yeteneği küçük bir Python betiği olarak yazabilir
(örn. "ekrana büyük bir uyarı penceresi aç", "duvar kâğıdına not yaz", "şu klasörü özetle").

Akış:
  1. skill_write   : betik agent_tools/<ad>/ altına TASLAK olarak yazılır, sözdizimi kontrol edilir.
  2. skill_test    : taslak, verilen deneme argümanlarıyla çalıştırılır. KULLANICI ONAYI gerekir: onay mesajında
                     kod görünür. Modelin yazdığı kod, kullanıcı görmeden hiçbir zaman çalışmaz. Dışarıya
                     gönderen/yıkıcı beyan edilen taslaklar kurulmadan hiç denenmez.
  3. skill_install : KULLANICI ONAYI gerekir (yıkıcı seviye). Onay mesajında kodun kendisi görünür.
                     Onaylanınca kodun SHA-256 özeti kaydedilir.
  4. Kurulu araç "x_<ad>" adıyla ajanın araç listesine girer. Her çalıştırmada özet kontrol edilir:
     dosya sonradan değişmişse araç çalışmaz (ajan onaylı kodu sessizce değiştiremez).
  is_channel=true olan araçlar ayrıca ulaşma kanalı olur (core/agent/reach.py, kademe >= 1).

Betik sözleşmesi: argümanlar stdin'den JSON olarak gelir; sonuç stdout'a yazılır; çıkış kodu 0 = başarı.
Betik ayrı bir süreçte, zaman aşımıyla çalışır. Windows işleri için içinden powershell.exe çağırabilir.

Risk: kurulu bir aracın riski kurulumda beyan edilir ve kullanıcı onaylar; en düşük "geri alınabilir"dir
(kod çalıştıran hiçbir şey "okuma" sayılmaz). Dışarıya gönderen ya da yıkıcı araçlar her çalıştırmada
yine onaya düşer.
"""
import datetime
import hashlib
import json
import os
import py_compile
import re
import subprocess
import sys
import tempfile
import threading
from typing import Callable, Optional

from core.agent.tools import DESTRUCTIVE, OUTBOUND, READ, REVERSIBLE, RISK_NAMES, Tool, ToolResult

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SKILLS_DIR = os.path.join(ROOT, "agent_tools")

NAME_RE = re.compile(r"^[a-z][a-z0-9_]{2,30}$")
MAX_CODE_CHARS = 8000
MAX_SKILLS = 30
RUN_TIMEOUT_SEC = 60
OUTPUT_CHARS = 1500
PREVIEW_CHARS = 2500
RISK_BY_NAME = {"reversible": REVERSIBLE, "geri_alinabilir": REVERSIBLE, "outbound": OUTBOUND,
                "disari": OUTBOUND, "destructive": DESTRUCTIVE, "yikici": DESTRUCTIVE}
TOOL_PREFIX = "x_"

PENDING, INSTALLED, REVOKED = "draft", "installed", "revoked"

_lock = threading.RLock()


# ---------------------------------------------------------------------------
# Dosyalar
# ---------------------------------------------------------------------------
def _dir(name: str) -> str:
    return os.path.join(SKILLS_DIR, name)


def _sha(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def _manifest_path(name: str) -> str:
    return os.path.join(_dir(name), "manifest.json")


def load_manifest(name: str) -> Optional[dict]:
    try:
        with open(_manifest_path(name), "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _save_manifest(name: str, manifest: dict) -> None:
    os.makedirs(_dir(name), exist_ok=True)
    tmp = _manifest_path(name) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    os.replace(tmp, _manifest_path(name))


def list_skills() -> list:
    if not os.path.isdir(SKILLS_DIR):
        return []
    out = []
    for name in sorted(os.listdir(SKILLS_DIR)):
        manifest = load_manifest(name)
        if manifest:
            out.append(manifest)
    return out


def _draft_path(name: str) -> str:
    return os.path.join(_dir(name), "draft.py")


def _installed_path(name: str) -> str:
    return os.path.join(_dir(name), "tool.py")


# ---------------------------------------------------------------------------
# Yazma / test / kurulum
# ---------------------------------------------------------------------------
def _parse_params(params) -> dict:
    if isinstance(params, dict):
        return {str(k)[:40]: str(v)[:200] for k, v in list(params.items())[:10]}
    text = str(params or "").strip()
    if not text:
        return {}
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            return _parse_params(data)
    except ValueError:
        pass
    out = {}
    for part in text.split(";"):
        key, _, desc = part.partition(":")
        if key.strip():
            out[key.strip()[:40]] = desc.strip()[:200]
    return out


def write_draft(name: str, description: str, code: str, params, risk: str = "reversible",
                is_channel: bool = False, now: Optional[datetime.datetime] = None) -> dict:
    now = now or datetime.datetime.now()
    name = (name or "").strip().lower()
    if not NAME_RE.match(name):
        raise ValueError("name küçük harf, rakam ve _ olmalı, harfle başlamalı (3-31 karakter)")
    code = code or ""
    if not code.strip():
        raise ValueError("code boş")
    if len(code) > MAX_CODE_CHARS:
        raise ValueError(f"kod çok uzun ({len(code)} > {MAX_CODE_CHARS} karakter); daha küçük bir araç yaz")
    risk_key = (risk or "reversible").strip().lower()
    if risk_key not in RISK_BY_NAME:
        raise ValueError(f"risk şunlardan biri olmalı: reversible, outbound, destructive")
    channel = bool(is_channel) and str(is_channel).lower() not in ("false", "0", "hayır", "no")
    if channel and RISK_BY_NAME[risk_key] > REVERSIBLE:
        raise ValueError("ulaşma kanalı yalnız kullanıcının KENDİ ekranında/hoparlöründe/cihazında çalışır, başkasına "
                         "bir şey göndermez: risk=reversible yaz. Başkasına gönderen bir şey kanal olamaz")
    with _lock:
        existing = load_manifest(name)
        if existing is None and len(list_skills()) >= MAX_SKILLS:
            raise ValueError(f"en fazla {MAX_SKILLS} araç olabilir")
        os.makedirs(_dir(name), exist_ok=True)
        with open(_draft_path(name), "w", encoding="utf-8", newline="\n") as f:
            f.write(code)
        try:
            py_compile.compile(_draft_path(name), doraise=True, cfile=os.path.join(tempfile.gettempdir(),
                                                                                  f"sentinel_skill_{name}.pyc"))
        except py_compile.PyCompileError as e:
            raise ValueError(f"sözdizimi hatası: {str(e)[-400:]}")
        manifest = existing or {"name": name, "created": now.isoformat(timespec="seconds"), "status": PENDING}
        manifest.update({
            "description": (description or "").strip()[:300],
            "params": _parse_params(params),
            "risk": RISK_BY_NAME[risk_key],
            "is_channel": channel,
            "draft_sha": _sha(_draft_path(name)),
            "draft_updated": now.isoformat(timespec="seconds"),
            "tested": False,
        })
        _save_manifest(name, manifest)
        return manifest


def _execute(path: str, args: dict, timeout: int = RUN_TIMEOUT_SEC) -> ToolResult:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    try:
        # -I ortam değişkenlerini (PYTHONUTF8 dahil) yok sayar; UTF-8'i -X utf8 bayrağı açar (Windows'ta şart).
        proc = subprocess.run([sys.executable, "-I", "-X", "utf8", path], input=json.dumps(args or {}, ensure_ascii=False),
                              capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=timeout, cwd=os.path.dirname(path), env=env)
    except subprocess.TimeoutExpired:
        return ToolResult(False, error=f"zaman aşımı ({timeout} sn)")
    except OSError as e:
        return ToolResult(False, error=f"çalıştırılamadı: {e}")
    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    if proc.returncode != 0:
        return ToolResult(False, error=(f"çıkış kodu {proc.returncode}: " + (err or out))[:OUTPUT_CHARS])
    return ToolResult(True, (out or "(çıktı yok)")[:OUTPUT_CHARS])


def test_draft(name: str, args: dict) -> ToolResult:
    manifest = load_manifest(name)
    if manifest is None or not os.path.exists(_draft_path(name)):
        return ToolResult(False, error=f"'{name}' diye bir taslak yok")
    if manifest["risk"] > REVERSIBLE:
        return ToolResult(False, error=("bu taslak dışarıya gönderen/yıkıcı olarak beyan edildi; kurulmadan "
                                        "çalıştırılamaz. Kurulum onayından sonra çalıştır."))
    if _sha(_draft_path(name)) != manifest.get("draft_sha"):
        return ToolResult(False, error="taslak dosyası skill_write dışında değişmiş; tekrar skill_write ile yaz")
    result = _execute(_draft_path(name), args)
    if result.ok:
        manifest["tested"] = True
        _save_manifest(name, manifest)
    return result


def install(name: str, now: Optional[datetime.datetime] = None) -> ToolResult:
    """Yalnız kullanıcı onayından sonra çalışır (araç DESTRUCTIVE seviyesinde)."""
    now = now or datetime.datetime.now()
    with _lock:
        manifest = load_manifest(name)
        if manifest is None or not os.path.exists(_draft_path(name)):
            return ToolResult(False, error=f"'{name}' diye bir taslak yok")
        if _sha(_draft_path(name)) != manifest.get("draft_sha"):
            return ToolResult(False, error="taslak onay isteğinden sonra değişmiş; kurulmadı")
        with open(_draft_path(name), "rb") as src, open(_installed_path(name), "wb") as dst:
            dst.write(src.read())
        manifest.update({"status": INSTALLED, "sha": _sha(_installed_path(name)),
                         "installed": now.isoformat(timespec="seconds"),
                         "installed_risk": manifest["risk"], "installed_params": manifest["params"],
                         "installed_description": manifest["description"],
                         "installed_is_channel": manifest.get("is_channel", False)})
        _save_manifest(name, manifest)
    kind = "araç ve ulaşma kanalı" if manifest.get("is_channel") else "araç"
    return ToolResult(True, f"{TOOL_PREFIX}{name} kuruldu ({kind}, risk: {RISK_NAMES[manifest['risk']]})")


def uninstall(name: str) -> ToolResult:
    with _lock:
        manifest = load_manifest(name)
        if manifest is None or manifest.get("status") != INSTALLED:
            return ToolResult(False, error=f"'{name}' kurulu değil")
        manifest["status"] = REVOKED
        _save_manifest(name, manifest)
        try:
            os.remove(_installed_path(name))
        except OSError:
            pass
    return ToolResult(True, f"{TOOL_PREFIX}{name} kaldırıldı")


def run_installed(name: str, args: dict) -> ToolResult:
    manifest = load_manifest(name)
    path = _installed_path(name)
    if manifest is None or manifest.get("status") != INSTALLED or not os.path.exists(path):
        return ToolResult(False, error=f"'{name}' kurulu değil")
    if _sha(path) != manifest.get("sha"):
        return ToolResult(False, error="kurulu kod onaylandıktan sonra değişmiş; güvenlik için çalıştırılmadı. "
                                       "Yeniden skill_write + skill_install gerekir")
    return _execute(path, args)


def preview(name: str) -> str:
    """Onay mesajına eklenen ayrıntı: açıklama, risk, parametreler ve kodun kendisi."""
    manifest = load_manifest(name)
    if manifest is None or not os.path.exists(_draft_path(name)):
        return f"(taslak bulunamadı: {name})"
    with open(_draft_path(name), "r", encoding="utf-8") as f:
        code = f.read()
    if len(code) > PREVIEW_CHARS:
        code = code[:PREVIEW_CHARS] + f"\n... (kısaltıldı, tamamı: agent_tools/{name}/draft.py)"
    params = ", ".join(f"{k}: {v}" for k, v in manifest["params"].items()) or "yok"
    flags = []
    if manifest.get("is_channel"):
        flags.append("ULAŞMA KANALI olacak (sana ulaşmak için kullanabilir)")
    flags.append("denendi" if manifest.get("tested") else "DENENMEDİ")
    old = ""
    if manifest.get("status") == INSTALLED:
        old = "\nNOT: bu adla kurulu bir araç var; onaylarsan yenisiyle değişir."
    return (f"Kurulacak araç: {TOOL_PREFIX}{name}\nNe yapar: {manifest['description']}\n"
            f"Risk: {RISK_NAMES[manifest['risk']]}  |  {'; '.join(flags)}\nParametreler: {params}{old}\n"
            f"--- KOD ---\n{code}\n--- KOD SONU ---")


# ---------------------------------------------------------------------------
# Ajan araçları
# ---------------------------------------------------------------------------
SKILL_RULES = (
    "Betik sözleşmesi: argümanlar stdin'den JSON gelir (import json, sys; args = json.load(sys.stdin)); sonucu "
    "print ile yaz; hata varsa sys.exit(1). Sadece Python standart kütüphanesi. GERÇEKTEN çalışan kod yaz: yer "
    "tutucu, 'örnek olarak sadece yazdırıyorum' gibi yarım kod YAZMA, kullanıcı kodu görüp reddeder. Windows işleri "
    "için subprocess.run(['powershell.exe', '-NoProfile', '-Command', betik]) kullan (örn. pencere: "
    "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(metin, 'Sentinel')). Pencere "
    "kullanıcı kapatana kadar bekletir: böyle şeyleri subprocess.Popen ile başlatıp beklemeden çık (60 sn sınır var). "
    "Kanal araçları 'text' argümanı alır ve risk=reversible olur."
)


def agent_tools(clock: Callable[[], datetime.datetime] = datetime.datetime.now) -> list:
    def write(args):
        try:
            m = write_draft(str(args.get("name") or ""), str(args.get("description") or ""),
                            str(args.get("code") or ""), args.get("params") or "",
                            str(args.get("risk") or "reversible"), args.get("is_channel") or False, clock())
        except ValueError as e:
            return ToolResult(False, error=str(e))
        nxt = ("skill_test ile denemek için onay iste ya da doğrudan skill_install ile kurulum onayı iste"
               if m["risk"] <= REVERSIBLE
               else "riskli beyan edildiği için denenemez; skill_install ile kurulum onayı iste")
        return ToolResult(True, f"taslak yazıldı: {m['name']} (risk: {RISK_NAMES[m['risk']]}). Sıradaki: {nxt}")

    def test(args):
        name = str(args.get("name") or "").strip().lower()
        raw = args.get("args") or {}
        if isinstance(raw, str):
            try:
                raw = json.loads(raw) if raw.strip() else {}
            except ValueError:
                return ToolResult(False, error="args JSON nesnesi olmalı")
        return test_draft(name, raw if isinstance(raw, dict) else {})

    def do_install(args):
        return install(str(args.get("name") or "").strip().lower(), clock())

    def do_list(_args):
        rows = list_skills()
        if not rows:
            return ToolResult(True, "(henüz kendi aracın yok)")
        return ToolResult(True, "\n".join(
            f"- {TOOL_PREFIX}{m['name']} [{m['status']}{', kanal' if m.get('is_channel') else ''}, "
            f"{RISK_NAMES[m['risk']]}]: {m.get('description', '')}" for m in rows))

    def do_uninstall(args):
        return uninstall(str(args.get("name") or "").strip().lower())

    tools = [
        Tool("skill_write",
             "Elinde olmayan bir yetenek için KENDİ aracını yazar (taslak). " + SKILL_RULES,
             {"name": "araç adı (küçük harf, _)", "description": "ne yapar (kullanıcı onayda bunu görecek)",
              "code": "Python betiği", "params": "parametreler: 'ad: açıklama; ad2: açıklama'",
              "risk": "reversible | outbound (dışarıya gönderir) | destructive (siler/kapatır)",
              "is_channel": "true ise kullanıcıya ulaşma kanalı olur"},
             write, REVERSIBLE),
        Tool("skill_test", "Taslak aracı deneme argümanlarıyla çalıştırır ve çıktısını gösterir (kullanıcı kodu "
             "görüp onaylar)",
             {"name": "araç adı", "args": "deneme argümanları (JSON nesnesi)"}, test, DESTRUCTIVE,
             approval_detail=lambda a: preview(str(a.get("name") or "").strip().lower())),
        Tool("skill_install", "Taslağı kalıcı araç olarak kurar (kullanıcı kodu görüp onaylar)",
             {"name": "araç adı"}, do_install, DESTRUCTIVE,
             approval_detail=lambda a: preview(str(a.get("name") or "").strip().lower())),
        Tool("skill_list", "Kendi yazdığın araçları ve durumlarını listeler", {}, do_list, READ),
        Tool("skill_uninstall", "Kendi kurduğun bir aracı kaldırır", {"name": "araç adı"}, do_uninstall, REVERSIBLE),
    ]
    for m in list_skills():
        if m.get("status") != INSTALLED:
            continue
        name = m["name"]
        tools.append(Tool(f"{TOOL_PREFIX}{name}", f"(kendi aracın) {m.get('installed_description', '')}",
                          m.get("installed_params", {}), lambda a, _n=name: run_installed(_n, a),
                          max(REVERSIBLE, int(m.get("installed_risk", REVERSIBLE)))))
    return tools


def channels() -> dict:
    """Kurulu kanal araçları: {ad: (açıklama, send(text) -> (ok, detay))} (core/agent/reach.py kullanır).
    Yalnız 'geri alınabilir' kanallar: dışarıya gönderen kanal (başkasına mesaj) ulaşmada kullanılamaz."""
    out = {}
    for m in list_skills():
        if m.get("status") != INSTALLED or not m.get("installed_is_channel"):
            continue
        if int(m.get("installed_risk", REVERSIBLE)) > REVERSIBLE:
            continue
        name = m["name"]

        def send(text, _n=name):
            result = run_installed(_n, {"text": text})
            return result.ok, (result.data if result.ok else result.error)
        out[f"{TOOL_PREFIX}{name}"] = (m.get("installed_description", ""), send)
    return out
