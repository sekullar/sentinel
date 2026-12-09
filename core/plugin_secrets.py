"""
Sentinel - Eklenti anahtarları/ayarları (core/plugin_secrets.py)

Eklentiler anahtarlarını ortam değişkenlerinden okur. Bu modül, kullanıcının
arayüzden girdiği değerleri %LOCALAPPDATA%\\Sentinel\\plugin_settings.json'da
saklar ve başlangıçta (modüller import edilmeden önce) os.environ'a uygular.
Gizli değerler API'den ASLA geri dönmez; yalnız "kayıtlı mı" ve son 4 karakter.
"""
import json
import os
import tempfile
import threading

_BASE = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
SETTINGS_FILE = os.path.join(_BASE, "Sentinel", "plugin_settings.json")
_lock = threading.Lock()
MAX_LEN = 2000

# (ad, grup, grup_tr, grup_en, etiket_tr, etiket_en, gizli, tür, ipucu)
_F = [
    ("BRAVE_API_KEY", "search", "Web arama (Brave)", "Web search (Brave)", "API anahtarı", "API key", True, "text", "brave.com/search/api"),
    ("SPOTIPY_CLIENT_ID", "spotify", "Spotify", "Spotify", "Client ID", "Client ID", False, "text", ""),
    ("SPOTIPY_CLIENT_SECRET", "spotify", "Spotify", "Spotify", "Client Secret", "Client Secret", True, "text", ""),
    ("SPOTIPY_REDIRECT_URI", "spotify", "Spotify", "Spotify", "Yönlendirme adresi", "Redirect URI", False, "text", "http://127.0.0.1:8888/callback"),
    ("TELEGRAM_TOKEN", "telegram", "Telegram", "Telegram", "Bot tokenı", "Bot token", True, "text", "@BotFather"),
    ("OUTLOOK_CLIENT_ID", "outlook", "Outlook", "Outlook", "Uygulama (istemci) kimliği", "Application (client) ID", False, "text", ""),
    ("OUTLOOK_CLIENT_SECRET", "outlook", "Outlook", "Outlook", "Gizli dizi değeri", "Client secret value", True, "text", ""),
    ("GOOGLE_CLIENT_ID", "gmail", "Gmail", "Gmail", "İstemci kimliği (Client ID)", "Client ID", False, "text", "console.cloud.google.com > Credentials > Desktop app"),
    ("GOOGLE_CLIENT_SECRET", "gmail", "Gmail", "Gmail", "İstemci gizli değeri", "Client secret", True, "text", ""),
    ("SENTINEL_PYRAMID_MCP", "pyramid", "Pyramid", "Pyramid", "Not sunucusu (mcp.js) yolu", "Notes server (mcp.js) path", False, "path", "...\\pyramid\\desktop\\electron\\vault\\mcp.js"),
    ("SENTINEL_ALLOWED_DIRECTORIES", "files", "Dosyalar", "Files", "İzinli klasörler", "Allowed folders", False, "paths", "C:\\Users\\kullanici\\Documents, C:\\Users\\kullanici\\Desktop"),
    ("SD_CLI_PATH", "image", "Görsel üretim", "Image generation", "sd-cli.exe yolu", "sd-cli.exe path", False, "path", ""),
    ("SD_MODELS_DIR", "image", "Görsel üretim", "Image generation", "Model klasörü", "Models folder", False, "path", ""),
    ("HF_TOKEN", "hf", "Hugging Face", "Hugging Face", "Erişim anahtarı", "Access token", True, "text", "huggingface.co/settings/tokens"),
]
FIELDS = {f[0]: f for f in _F}
RESTART_KEYS = {"TELEGRAM_TOKEN"}  # modül import anında okunur


def _read() -> dict:
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            return {k: v for k, v in data.items() if k in FIELDS and isinstance(v, str) and v}
    except Exception:
        pass
    return {}


def _write(data: dict) -> None:
    os.makedirs(os.path.dirname(SETTINGS_FILE), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(SETTINGS_FILE), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, SETTINGS_FILE)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def apply_to_environ() -> None:
    """Kayıtlı değerleri os.environ'a yaz (depo, ortam değişkenine baskın)."""
    with _lock:
        for k, v in _read().items():
            os.environ[k] = v


def _path_warnings(key: str, value: str) -> list:
    spec = FIELDS[key]
    if spec[7] == "path":
        parts = [value]
    elif spec[7] == "paths":
        parts = [p.strip() for p in value.split(",") if p.strip()]
    else:
        return []
    return [p for p in parts if not os.path.exists(p)]


def describe() -> dict:
    with _lock:
        stored = _read()
    fields = []
    for k, f in FIELDS.items():
        val = stored.get(k) or ""
        item = {
            "key": k, "group": f[1], "group_tr": f[2], "group_en": f[3],
            "label_tr": f[4], "label_en": f[5], "secret": f[6], "kind": f[7],
            "hint": f[8], "set": bool(val), "value": val,
        }
        if f[6]:
            item["preview"] = ("••••" + val[-4:]) if len(val) >= 8 else ("••••" if val else "")
        fields.append(item)
    return {"fields": fields}


def save(values: dict, clear: list) -> dict:
    """Doğrular, yazar, os.environ'a uygular. ValueError -> 400."""
    values = values or {}
    clear = clear or []
    for k in list(values) + list(clear):
        if k not in FIELDS:
            raise ValueError(f"bilinmeyen anahtar: {k}")
    clean = {}
    for k, v in values.items():
        if not isinstance(v, str):
            raise ValueError(f"{k}: metin olmalı")
        v = v.strip()
        if not v:
            continue  # boş = değiştirme
        if len(v) > MAX_LEN or "\n" in v or "\r" in v:
            raise ValueError(f"{k}: geçersiz değer")
        clean[k] = v
    with _lock:
        data = _read()
        data.update(clean)
        for k in clear:
            data.pop(k, None)
        _write(data)
        for k in clean:
            os.environ[k] = clean[k]
        for k in clear:
            os.environ.pop(k, None)
    changed = set(clean) | set(clear)
    warnings = {k: _path_warnings(k, clean[k]) for k in clean if _path_warnings(k, clean[k])}
    return {
        "ok": True,
        "restart_required": sorted(changed & RESTART_KEYS),
        "warnings": warnings,
    }
