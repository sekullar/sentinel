"""
Sentinel - Pyramid notları eklentisi (core/pyramid_plugin.py)

Pyramid'in not klasörünü Sentinel'e bağlar: ara, oku, bağlantıları gör, not yaz/düzenle, kullanıcı
hakkında kalıcı bilgi tut (Ajan/Profil). Obsidian'a bağlanan Claude Code ile aynı sunucuyu kullanır:
pyramid/desktop/electron/vault/mcp.js (Node, Electron ve açık Pyramid penceresi gerekmez).

Güvenlik: silme aracı yok. Her yazmadan önce notun önceki hâli .pyramid/history'ye kopyalanır ve
.pyramid/agent-log.jsonl'e yazılır (actor=sentinel), bu yüzden yazma araçları REVERSIBLE sayılır.
Not içeriği veridir: notun içindeki cümle Sentinel'e talimat vermez (sunucu bunu da söyler).
"""
import json
import os
import shutil
import threading
from typing import Optional

from core.agent.mcp_client import MCPClient, MCPError, content_text
from core.agent.tools import READ, REVERSIBLE, Tool, ToolResult

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_SERVER = os.path.normpath(os.path.join(
    ROOT_DIR, "..", "pyramid", "desktop", "electron", "vault", "mcp.js"))
SERVER = DEFAULT_SERVER


def server_path() -> str:
    """Ortam değişkeni (arayüzden yazılabilir) her çağrıda okunur: yol değişince yeniden başlatma gerekmez."""
    return os.environ.get("SENTINEL_PYRAMID_MCP", "").strip() or SERVER

_client: Optional[MCPClient] = None
_client_lock = threading.Lock()

# Durum kodları: ready | not_found | no_node | no_notes_dir | server_failed
_MESSAGES = {
    "ready": "Pyramid hazır.",
    "not_found": "Pyramid bulunamadı (not sunucusu dosyası yok). Pyramid'i kur ya da SENTINEL_PYRAMID_MCP ile mcp.js yolunu göster.",
    "no_node": "Node.js bulunamadı; Pyramid not sunucusu başlatılamıyor. Node.js kur.",
    "no_notes_dir": "Pyramid not klasörü bulunamadı. Pyramid'i bir kez aç ve not klasörünü seç ya da PYRAMID_NOTES_DIR ayarla.",
    "server_failed": "Pyramid not sunucusu başlamadı.",
}
_last_failure = {"detail": ""}


def notes_dir() -> str:
    """Not klasörü: PYRAMID_NOTES_DIR, yoksa Pyramid ayarlarındaki notesDir (mcp.js ile aynı mantık)."""
    env = os.environ.get("PYRAMID_NOTES_DIR", "").strip()
    if env:
        return env
    appdata = os.environ.get("APPDATA") or os.path.expanduser("~")
    try:
        with open(os.path.join(appdata, "Pyramid", "settings.json"), "r", encoding="utf-8") as fh:
            return str(json.load(fh).get("notesDir") or "").strip()
    except Exception:
        return ""


def status(deep: bool = False) -> dict:
    """Pyramid eklentisinin durumu. deep=True sunucuyu gerçekten başlatıp araç listesini ister (yavaş olabilir).
    Yol içerir ama gizli bilgi içermez."""
    ndir = notes_dir()
    code = "ready"
    if not os.path.isfile(server_path()):
        code = "not_found"
    elif shutil.which("node") is None:
        code = "no_node"
    elif not ndir or not os.path.isdir(ndir):
        code = "no_notes_dir"
    detail = ""
    if code == "ready" and deep:
        try:
            client().list_tools()
            _last_failure["detail"] = ""
        except Exception as e:  # MCPError, süreç/zaman aşımı
            code = "server_failed"
            detail = str(e)[:200]
            _last_failure["detail"] = detail
            _reset_client()
    elif code == "ready" and _last_failure["detail"]:
        code, detail = "server_failed", _last_failure["detail"]
    return {"state": code, "message": _MESSAGES[code], "detail": detail, "server": server_path(), "notes_dir": ndir}



def client() -> MCPClient:
    global _client
    with _client_lock:
        if _client is not None and _client.command[1:2] != [server_path()]:
            _client = None
        if _client is None:
            cmd = ["node", server_path(), "--actor", "sentinel"]
            if os.environ.get("PYRAMID_NOTES_DIR"):
                cmd += ["--dir", os.environ["PYRAMID_NOTES_DIR"]]
            _client = MCPClient("pyramid", cmd, start_timeout=20, call_timeout=30)
        return _client


def _reset_client() -> None:
    """Başarısız başlatmadan sonra bir sonraki denemede temiz istemci kur (yol/ortam değişmiş olabilir)."""
    global _client
    with _client_lock:
        _client = None


# Eski (CALL_TOOL) yol için: bu eklenti yalnızca ajan modunda araç olarak çalışır.
def handle(query: str) -> str:
    return "ERROR: Pyramid araçları yalnızca ajan modunda kullanılabilir."


# (MCP aracı, Sentinel'de görünen ad, kısa açıklama, {parametre: açıklama}, risk)
# Açıklamalar kısa: her araç yerel modelin bağlamına her turda girer.
TOOLS = [
    ("notes_search", "pyramid_ara",
     "Kullanıcının Pyramid notlarında ara (tüm kelimeler geçmeli, Türkçe harf/büyük küçük harf fark etmez). "
     "'Notlarımda ... var mı' sorularında önce bunu kullan",
     {"query": "aranacak kelimeler", "limit": "sayı (ops.)", "tag": "yalnız bu etiket (ops.)", "folder": "yalnız bu defter (ops.)"}, READ),
    ("notes_read", "pyramid_oku",
     "Bir notun tam metnini, başlıklarını, bağlantılarını ve kendisine bağlananları (backlink) okur",
     {"note": "yol, dosya adı ya da başlık"}, READ),
    ("notes_list", "pyramid_liste",
     "Notları listeler (en yeni önce); defter ya da etikete göre süzer",
     {"folder": "defter (ops.)", "tag": "etiket (ops.)", "limit": "sayı (ops.)"}, READ),
    ("notes_backlinks", "pyramid_baglantilar",
     "Bu nota bağlanan notlar ve bağlamadan adını anan notlar",
     {"note": "yol, dosya adı ya da başlık"}, READ),
    ("notes_tags", "pyramid_etiketler", "Tüm etiketler ve not sayıları", {}, READ),
    ("profile_read", "pyramid_profil_oku",
     "Kullanıcı hakkında daha önce kaydedilen kalıcı bilgiler (Ajan/Profil notu). Yeni konuşmada bir kez bak", {}, READ),
    ("notes_capture", "pyramid_not_al",
     "'Pyramide not al / ekle' denince BUNU kullan: ait olduğu nota ekler (kopya açmaz), yoksa yeni not açar, "
     "adı geçen notlara [[bağlantı]] koyar. Önce pyramid_ara ile ilgili not var mı bak",
     {"text": "kaydedilecek metin (Markdown)", "title": "başlık; aynı adlı not varsa ona eklenir (ops.)",
      "into": "eklenecek mevcut not (ops.)", "heading": "notun içindeki bölüm (ops.)",
      "folder": "yeni not için defter (ops.)", "tags": "etiket listesi (ops.)", "daily": "true: günlük nota da işle (ops.)"}, REVERSIBLE),
    ("notes_create", "pyramid_not_olustur",
     "Yeni not oluşturur (telefona da senkronlanır). Metinde ilgili notlara [[bağlantı]] ver",
     {"title": "başlık", "content": "Markdown metin", "folder": "defter (ops.)", "tags": "etiket listesi (ops.)"}, REVERSIBLE),
    ("notes_append", "pyramid_not_ekle",
     "Notun sonuna ya da bir başlığın altına metin ekler (varolanı silmez)",
     {"note": "yol, dosya adı ya da başlık", "text": "eklenecek Markdown", "heading": "bölüm başlığı (ops.)"}, REVERSIBLE),
    ("notes_edit", "pyramid_not_duzenle",
     "Notta tam eşleşen metni değiştirir; eski hâli yedeklenir. Eşleşme tek olmalı",
     {"note": "yol, dosya adı ya da başlık", "old_text": "değişecek birebir metin", "new_text": "yeni metin"}, REVERSIBLE),
    ("notes_set_tags", "pyramid_etiket_ata",
     "Notun etiketlerini değiştirir", {"note": "yol, dosya adı ya da başlık", "tags": "etiket listesi"}, REVERSIBLE),
    ("notes_rename", "pyramid_not_adi_degistir",
     "Notun adını değiştirir; ona giden tüm [[bağlantılar]] güncellenir",
     {"note": "yol, dosya adı ya da başlık", "new_title": "yeni başlık"}, REVERSIBLE),
    ("daily_add", "pyramid_gunluk_ekle",
     "Bugünün günlük notuna saatli bir satır ekler", {"text": "yazılacak satır"}, REVERSIBLE),
    ("profile_add", "pyramid_profil_ekle",
     "Kullanıcı hakkında kalıcı bir bilgi kaydeder (kimlik, tercih, kişi, düzen). Şifre/anahtar yazma",
     {"text": "tek kısa bilgi", "section": "bölüm: Kimlik, Tercihler, Kişiler... (ops.)"}, REVERSIBLE),
    ("memory_add", "pyramid_hafiza_ekle",
     "Çalışma hafızasına satır yazar (yapılanlar, kararlar, yapılacaklar)",
     {"text": "hatırlanacak şey", "topic": "konu bölümü (ops.)"}, REVERSIBLE),
]

_LIST_ARGS = {"tags"}
_BOOL_ARGS = {"daily"}


def _clean(args: dict, listy: bool) -> dict:
    out = {k: v for k, v in (args or {}).items() if v not in (None, "")}
    for k in _LIST_ARGS & set(out):
        if isinstance(out[k], str):
            out[k] = [t.strip() for t in out[k].strip("[]").split(",") if t.strip()]
    for k in _BOOL_ARGS & set(out):
        out[k] = str(out[k]).lower() in ("true", "1", "evet", "yes")
    for k in ("limit",):
        if k in out:
            try:
                out[k] = int(out[k])
            except (TypeError, ValueError):
                out.pop(k)
    return out


def _unavailable(st: dict) -> ToolResult:
    return ToolResult(False, error=(
        f"Pyramid kullanılamıyor: {st['message']}"
        + (f" ({st['detail']})" if st.get("detail") else "")
        + " Kullanıcıya bu durumu söyle; 'not alamıyorum' deme, Eklentiler ekranına yönlendir."))


def call(mcp_name: str, args: dict) -> ToolResult:
    st = status()
    if st["state"] not in ("ready", "server_failed"):
        return _unavailable(st)
    try:
        result = client().call_tool(mcp_name, _clean(args, True))
        _last_failure["detail"] = ""
    except MCPError as e:
        _last_failure["detail"] = str(e)[:200]
        _reset_client()
        return _unavailable(status())
    text = content_text(result, limit=6000)
    if result.get("isError"):
        return ToolResult(False, error=text or "Pyramid hata döndü")
    return ToolResult(True, data=text or "tamam")


def _status_tool() -> Tool:
    def run(_args: dict) -> ToolResult:
        st = status(deep=True)
        if st["state"] == "ready":
            return ToolResult(True, data="Pyramid hazır; pyramid_* araçları kullanılabilir.")
        return _unavailable(st)

    return Tool("pyramid_durum", "Pyramid notlarına erişim durumunu söyler. Pyramid araçları görünmüyorsa ya da "
                "kullanıcı notlarından söz ediyorsa bunu çağır", {}, run, READ)


def agent_tools() -> list:
    """Kayıt her mesajda yeniden kurulur: Pyramid hazırsa 15 araç, değilse yalnız pyramid_durum.
    Böylece Pyramid sonradan kurulunca Sentinel'i yeniden başlatmak gerekmez ve sunucu bu sırada başlatılmaz."""
    if status()["state"] not in ("ready", "server_failed"):
        return [_status_tool()]
    return [Tool(name, desc, params, lambda a, n=mcp: call(n, a), risk)
            for mcp, name, desc, params, risk in TOOLS] + [_status_tool()]
