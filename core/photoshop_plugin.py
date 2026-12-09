"""
Sentinel - Photoshop eklentisi (core/photoshop_plugin.py)

Claude Code'un kullandığı Photoshop MCP sunucusunu (@alisaitteke/photoshop-mcp) Sentinel'e bağlar.
Sunucu Node ile çalışır, Photoshop'u Windows'ta yerel olarak sürer; Photoshop açık olmalıdır.

Sunucunun 128 aracı 16K bağlamlı yerel modele sığmaz. Bu yüzden:
- CURATED: sık kullanılan ~20 araç doğrudan Sentinel aracı olur (Türkçe kısa açıklamayla).
- photoshop_find + photoshop_run: kalan her araca erişim. photoshop_run onaylıdır (ne çalışacağı
  onay mesajında görünür); kod çalıştıran ve Adobe kredisi harcayan araçlar da bu yoldan gider.

Risk: Photoshop içi düzenlemeler geçmişten (Ctrl+Z) geri alınabildiği için REVERSIBLE sayılır.
Var olan bir dosyanın üzerine yazmak ve kaydedilmemiş belgeyi kapatmak DESTRUCTIVE'dir.
"""
import base64
import json
import os
import time
from typing import Optional

from core.agent.mcp_client import MCPClient, MCPError, content_text
from core.agent.tools import DESTRUCTIVE, READ, REVERSIBLE, Tool, ToolResult

COMMAND = ["npx", "-y", "@alisaitteke/photoshop-mcp"]
PREFIX = "photoshop_"
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PREVIEW_DIR = os.path.join(ROOT_DIR, "agent_workspace", "photoshop")

_client: Optional[MCPClient] = None


def client() -> MCPClient:
    global _client
    if _client is None:
        _client = MCPClient("photoshop", COMMAND, env={"LOG_LEVEL": "1"})
    return _client


# Eski (CALL_TOOL) yol için: bu eklenti yalnızca ajan modunda araç olarak çalışır.
def handle(query: str) -> str:
    return "ERROR: Photoshop araçları yalnızca ajan modunda kullanılabilir."


# --- risk yardımcıları ---------------------------------------------------------
def _overwrite_risk(key: str):
    """Var olan bir dosyanın üzerine yazacaksa yıkıcı (onaylı), yeni dosyaysa geri alınabilir."""
    def risk(args: dict) -> int:
        path = str(args.get(key) or "").strip()
        return DESTRUCTIVE if path and os.path.exists(path) else REVERSIBLE
    return risk


# Sentinel adı -> (MCP aracı, kısa açıklama, risk, risk_fn)
# Açıklamalar kısa tutulur: her araç modelin bağlamına her turda girer.
CURATED = [
    ("get_state", "Photoshop'ta açık belge, katmanlar, aktif katman (yalnız bilgi için)", READ, None),
    ("list_documents", "Açık tüm belgeler (id, boyut, kaydedildi mi)", READ, None),
    ("get_preview", "Belgenin önizlemesini dosyaya kaydeder (yolu kullanıcıya ver)", READ, None),
    ("undo", "Photoshop'ta son işlem(ler)i geri al (steps)", REVERSIBLE, None),
    ("redo", "Yinele", REVERSIBLE, None),
    ("export_as", "Belgenin kopyasını PNG/JPEG/WEBP olarak dışa aktarır (belge değişmez)", REVERSIBLE,
     _overwrite_risk("path")),
    ("save_document", "Belgeyi PSD/JPEG/PNG olarak kaydeder", REVERSIBLE, _overwrite_risk("path")),
    ("close_document", "Belgeyi kapatır (kaydedilmemiş değişiklik kaybolabilir)", DESTRUCTIVE, None),
]

# Bu araçlar listede olsa bile her zaman onaylı: kod çalıştırır ya da Adobe hesabından kredi harcar.
ALWAYS_APPROVE = ("execute_script", "generative_", "generate_image", "sky_replacement", "neural_filter",
                  "install_font", "submit_feedback")

_WRITES_PATH = {PREFIX + n for n in ("export_as", "save_document", "recipe_prepare_for_web")}

_PARAM_DESC_MAX = 50
# Çok parametreli araçlarda modele gösterilecekler (sıra önemli); diğerleri yine gönderilebilir.
_PREFERRED_PARAMS = {
    PREFIX + "create_text_layer": ["text", "x", "y", "fontSize", "fontName", "alignment", "red", "green", "blue"],
}
_MAX_PARAMS = 8          # zorunlular önce; geri kalan şema alanları yine de gönderilebilir


def _schema(mcp_name: str) -> dict:
    for t in client().list_tools():
        if t.get("name") == mcp_name:
            return t
    raise LookupError(mcp_name)


def _param_specs(schema: dict) -> dict:
    """MCP JSON şemasını Sentinel'in {parametre: açıklama} biçimine çevirir (document_id gizli)."""
    props = (schema.get("inputSchema") or {}).get("properties", {}) or {}
    required = set((schema.get("inputSchema") or {}).get("required") or [])
    out = {}
    preferred = _PREFERRED_PARAMS.get(schema.get("name"))
    order = [n for n in preferred if n in props] if preferred else sorted(props, key=lambda n: n not in required)
    limit = len(order) if preferred else _MAX_PARAMS
    for name in order:
        spec = props[name]
        if name == "document_id":
            continue
        if len(out) >= limit:
            break
        kind = spec.get("type")
        kind = "/".join(k for k in kind if k != "null") if isinstance(kind, list) else (kind or "")
        desc = (spec.get("description") or "").split(". ")[0][:_PARAM_DESC_MAX]
        enum = spec.get("enum")
        text = f"{kind}{', ZORUNLU' if name in required else ''}; {desc}"
        if enum:
            text += " [" + "|".join(map(str, enum[:8])) + "]"
        out[name] = text
    return out


def _clean_args(schema: Optional[dict], args: dict) -> dict:
    """Şemada olmayan anahtarları atar (sunucu additionalProperties=false), document_id'yi doldurur."""
    args = dict(args or {})
    props = ((schema or {}).get("inputSchema") or {}).get("properties")
    if props is not None:
        args = {k: v for k, v in args.items() if k in props}
        if "document_id" in props and "document_id" not in args:
            args["document_id"] = None                       # aktif belge
    return args


def _save_images(result: dict, mcp_name: str) -> list:
    paths = []
    for block in result.get("content", []) or []:
        if block.get("type") != "image" or not block.get("data"):
            continue
        os.makedirs(PREVIEW_DIR, exist_ok=True)
        ext = "png" if "png" in (block.get("mimeType") or "") else "jpg"
        path = os.path.join(PREVIEW_DIR, f"{mcp_name.replace(PREFIX, '')}_{time.strftime('%Y%m%d_%H%M%S')}.{ext}")
        with open(path, "wb") as f:
            f.write(base64.b64decode(block["data"]))
        paths.append(path)
    return paths


def call(mcp_name: str, args: dict) -> ToolResult:
    try:
        schema = _schema(mcp_name)
    except LookupError:
        return ToolResult(False, error=f"Photoshop'ta '{mcp_name}' diye bir araç yok; photoshop_find ile ara")
    except MCPError as e:
        return ToolResult(False, error=f"Photoshop sunucusu başlatılamadı: {e}")
    args = _clean_args(schema, args)
    if mcp_name == PREFIX + "get_preview" and "quality" in args:
        # Model 0-100 ölçeği sanıyor (90 verdi); Photoshop 1-12 istiyor.
        try:
            q = float(args["quality"])
            args["quality"] = int(round(q / 100 * 12)) if q > 12 else int(q)
            args["quality"] = max(1, min(12, args["quality"]))
        except (TypeError, ValueError):
            args.pop("quality")
    out_path = str(args.get("path") or "").strip()
    if out_path and not os.path.isabs(out_path) and mcp_name in _WRITES_PATH:
        # Göreli yol Photoshop'un kendi klasörüne gidip zaman aşımına düşüyordu; çalışma klasörüne yaz.
        from core.photoshop_design import OUT_DIR
        out_path = args["path"] = os.path.join(OUT_DIR, out_path)
    if out_path and os.path.isabs(out_path) and mcp_name in _WRITES_PATH:
        # Photoshop yok olan klasöre yazamıyor ve bunu "kullanıcı işlemi iptal etti" diye bildiriyor.
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
    try:
        result = client().call_tool(mcp_name, args)
    except MCPError as e:
        return ToolResult(False, error=str(e))
    text = content_text(result)
    images = _save_images(result, mcp_name)
    if images:
        text = (text + "\n" if text else "") + "Görsel kaydedildi: " + ", ".join(images)
    if result.get("isError"):
        return ToolResult(False, error=text or "Photoshop hata döndü")
    return ToolResult(True, data=text or "tamam")


def _make_tool(short: str, desc: str, risk: int, risk_fn) -> Optional[Tool]:
    mcp_name = PREFIX + short
    try:
        params = _param_specs(_schema(mcp_name))
    except (LookupError, MCPError):
        return None
    return Tool(mcp_name, desc, params,
                lambda a, n=mcp_name: call(n, a), risk, risk_fn=risk_fn)


def _find(args: dict) -> ToolResult:
    words = [w for w in str(args.get("query", "")).lower().split() if w]
    try:
        tools = client().list_tools()
    except MCPError as e:
        return ToolResult(False, error=str(e))
    curated = {PREFIX + c[0] for c in CURATED}
    scored = []
    for t in tools:
        if t["name"] in curated:
            continue
        hay = (t["name"] + " " + (t.get("description") or "")).lower()
        score = sum(hay.count(w) for w in words) if words else 1
        if score:
            scored.append((score, t))
    scored.sort(key=lambda x: -x[0])
    if not scored:
        return ToolResult(True, "eşleşen araç yok; başka kelimeyle (İngilizce de olur) ara")
    lines = []
    for _, t in scored[:6]:
        first = (t.get("description") or "").split("\n")[0][:140]
        params = "; ".join(f"{k}: {v}" for k, v in _param_specs(t).items()) or "parametre yok"
        lines.append(f"- {t['name']}: {first}\n  parametreler: {params}")
    return ToolResult(True, "\n".join(lines) + "\nKullanmak için: photoshop_run(tool=ad, args={...})")


def _run_args(args: dict):
    name = str(args.get("tool") or "").strip()
    if name and not name.startswith(PREFIX):
        name = PREFIX + name
    inner = args.get("args") or {}
    if isinstance(inner, str):
        try:
            inner = json.loads(inner) if inner.strip() else {}
        except ValueError:
            inner = None
    return name, inner


def _run(args: dict) -> ToolResult:
    name, inner = _run_args(args)
    if not name:
        return ToolResult(False, error="tool boş")
    if not isinstance(inner, dict):
        return ToolResult(False, error="args bir JSON nesnesi olmalı")
    return call(name, inner)


def _run_detail(args: dict) -> str:
    name, inner = _run_args(args)
    body = json.dumps(inner, ensure_ascii=False, indent=1) if isinstance(inner, dict) else str(inner)
    warn = ""
    if any(k in name for k in ALWAYS_APPROVE):
        warn = "\n⚠️ Bu araç Photoshop içinde kod çalıştırır ya da Adobe hesabından üretken kredi harcar."
    return f"Photoshop aracı: {name}\nArgümanlar:\n{body[:1500]}{warn}"


def agent_tools() -> list:
    """Sunucu başlatılamazsa (Node yok vb.) boş liste: Sentinel'in geri kalanı etkilenmez."""
    try:
        client().list_tools()
    except MCPError:
        return []
    from core import photoshop_studio
    # Tek giriş kapısı: planlayıcı + sağlam hazır işlemler. Atomik araçlar yalnız bilgi/geri al/kaydet için.
    tools = [photoshop_studio.agent_tool(call)]
    tools += [t for t in (_make_tool(*c) for c in CURATED) if t is not None]
    tools.append(Tool("photoshop_find",
                      "YALNIZ photoshop_studio bir işi yapamadığını söylerse: 100+ Photoshop aracı içinde arar. "
                      "Sonra photoshop_run ile çalıştır",
                      {"query": "ne yapmak istiyorsun (İngilizce kelimeler daha iyi eşleşir)"}, _find, READ))
    tools.append(Tool("photoshop_run", "photoshop_find ile bulunan bir aracı çalıştırır (kullanıcı onaylar)",
                      {"tool": "araç adı", "args": "JSON nesnesi, ör. {\"radius\": 5}"}, _run, DESTRUCTIVE,
                      approval_detail=_run_detail))
    return tools
