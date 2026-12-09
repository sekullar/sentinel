"""
Sentinel - Photoshop tasarım aracı (core/photoshop_design.py)

"Ürün tanıtımı yap" gibi sıfırdan tasarım isteklerinde küçük model 15 Photoshop adımını tek tek
yürütürken dağılıyordu (tek bir siyah yazı bırakıp "bitti" diyordu). Burada iş ikiye bölünür:

1) SANAT YÖNETMENİ: model isteği zengin bir tasarım planına (JSON) çevirir:
   ürün, slogan, palet, şekiller, koordinatlar, yazı boyutları. Yalnızca düşünür, araç çağırmaz.
2) UYGULAYICI: kod planı doğrular (renk/koordinat sınırları, font var mı, yazı taşıyor mu)
   ve Photoshop MCP çağrılarına döker. Buton yazısını ortalamak gibi hesaplar koddadır.

Sonuç: dışa aktarılmış PNG + aynı adla .json plan (sonradan düzenleme için).
"""
import json
import os
import re
import time
from typing import Callable, Optional

from core.agent.tools import DESTRUCTIVE, REVERSIBLE, Tool, ToolResult

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT_DIR, "agent_workspace", "photoshop")
# Tasarım planını yazan model. Ana modelden farklıysa her tasarımda modeller yer değiştirir (VRAM tek model).
PLANNER_MODEL = os.environ.get("SENTINEL_DESIGN_MODEL") or os.environ.get("OLLAMA_MODEL_NAME", "qwen3-coder:30b")

# Photoshop'ta yüklü olduğu doğrulanan, tasarıma uygun fontlar (2026-11-09 list_fonts).
FONTS = ["Arial Black", "Arial Bold", "Arial", "Impact", "Segoe UI Black", "Segoe UI Bold", "Segoe UI Semibold",
         "Segoe UI", "Segoe UI Light", "Bahnschrift", "Century Gothic Bold", "Century Gothic",
         "Franklin Gothic Heavy", "Franklin Gothic Demi", "Rockwell Extra Bold", "Rockwell", "Georgia Bold",
         "Georgia", "Bodoni MT", "Gill Sans MT Bold", "Trebuchet MS", "Calibri Bold", "Tw Cen MT"]
DEFAULT_FONT = "Arial Bold"

# Ortalama harf genişliği / punto (72 dpi'da 1 pt = 1 px). Taşma tahmini için, kabaca.
_WIDTH_FACTOR = {"Impact": 0.48, "Bahnschrift": 0.52, "Tw Cen MT": 0.48, "Arial Black": 0.72,
                 "Franklin Gothic Heavy": 0.62, "Rockwell Extra Bold": 0.70, "Segoe UI Black": 0.66,
                 "Century Gothic Bold": 0.66, "Century Gothic": 0.60}
MARGIN = 60
MAX_SHAPES, MAX_TEXTS, MAX_BUTTONS = 10, 10, 2

from core import design_layouts as layouts  # noqa: E402  (şablonlar, paletler, okunabilirlik)
from core import product_photo  # noqa: E402  (ürün fotoğrafı üretimi + dekupe)
from core import design_review  # noqa: E402  (bitmiş tasarımın kontrolü: kod ölçümü + gemma3 gözü)

PHOTO_DIR = os.path.join(OUT_DIR, "urun")
_NO = ("hayir", "hayır", "no", "false", "0", "yok", "off", "istemiyorum")


# --- doğrulama -----------------------------------------------------------------
def _num(v, lo, hi, default):
    try:
        return max(lo, min(hi, float(v)))
    except (TypeError, ValueError):
        return default


def _color(v, default=(255, 255, 255)) -> list:
    if isinstance(v, str):
        m = re.fullmatch(r"#?([0-9a-fA-F]{6})", v.strip())
        if m:
            h = m.group(1)
            return [int(h[i:i + 2], 16) for i in (0, 2, 4)]
        return list(default)
    if isinstance(v, (list, tuple)) and len(v) >= 3:
        return [int(_num(c, 0, 255, 0)) for c in v[:3]]
    return list(default)


def _box(v, w, h) -> Optional[list]:
    if not isinstance(v, (list, tuple)) or len(v) < 4:
        return None
    l, t, r, b = (_num(x, -w, 2 * w, 0) for x in v[:4])
    if r < l:
        l, r = r, l
    if b < t:
        t, b = b, t
    if r - l < 4 or b - t < 4:
        return None
    return [int(l), int(t), int(r), int(b)]


# Qwen arada Çince/Japonca kelime sızdırıyor ("Doğal成分"); Türkçe görselde yeri yok.
_CJK_RE = re.compile("[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+")


def clean_text(text) -> str:
    return re.sub(r"\s{2,}", " ", _CJK_RE.sub("", str(text or ""))).strip()


def _font(name) -> str:
    name = str(name or "").strip()
    if name in FONTS:
        return name
    low = name.lower()
    for f in FONTS:
        if f.lower() == low or (low and f.lower().startswith(low)):
            return f
    return DEFAULT_FONT


def text_width(text: str, size: float, font: str) -> float:
    factor = _WIDTH_FACTOR.get(font, 0.62 if any(k in font for k in ("Black", "Bold", "Heavy")) else 0.56)
    return len(text) * size * factor


def fit_size(text: str, size: float, font: str, max_width: float) -> int:
    """Yazı tuvale sığmıyorsa puntoyu küçültür (model koordinatları iyi, genişliği kötü tahmin ediyor)."""
    width = text_width(text, size, font)
    if width > max_width > 0:
        size = size * max_width / width
    return int(max(12, size))


def normalize(plan: dict, w: int, h: int) -> dict:
    """Modelin planını güvenli, çizilebilir hale getirir. Bozuk öğeler atılır, plan asla hata vermez."""
    plan = plan if isinstance(plan, dict) else {}
    bg = plan.get("background") or {}
    direction = bg.get("direction") if bg.get("direction") in (
        "top_to_bottom", "bottom_to_top", "left_to_right", "right_to_left") else "top_to_bottom"
    out = {
        "product": str(plan.get("product") or "")[:60],
        "concept": str(plan.get("concept") or "")[:200],
        "background": {"from": _color(bg.get("from"), (20, 24, 40)), "to": _color(bg.get("to"), (45, 30, 80)),
                       "direction": direction},
        "layout": str(plan.get("layout") or ""),
        "shapes": [], "texts": [], "buttons": [],
    }
    for key in ("_accent", "_accent2"):
        if plan.get(key):
            out[key] = _color(plan[key])
    hero = plan.get("hero")
    if isinstance(hero, dict) and _box(hero.get("box"), w, h):
        out["hero"] = {"box": _box(hero["box"], w, h), "after": int(_num(hero.get("after"), 0, MAX_SHAPES, 0))}
    for s in (plan.get("shapes") or [])[:MAX_SHAPES]:
        if not isinstance(s, dict):
            continue
        box = _box(s.get("box"), w, h)
        if box is None:
            continue
        out["shapes"].append({"kind": "rect" if s.get("kind") == "rect" else "ellipse", "box": box,
                              "color": _color(s.get("color")), "opacity": int(_num(s.get("opacity"), 5, 100, 100)),
                              "glow": bool(s.get("glow")), "shadow": bool(s.get("shadow")),
                              "angle": _num(s.get("angle"), -45, 45, 0)})
    for b in (plan.get("buttons") or [])[:MAX_BUTTONS]:
        if not isinstance(b, dict):
            continue
        box = _box(b.get("box"), w, h)
        if box is None:
            continue
        font = _font(b.get("font"))
        text = clean_text(b["text"])[:30]
        if not text:
            continue
        size = fit_size(text, _num(b.get("size"), 16, 80, 36), font, (box[2] - box[0]) * 0.85)
        out["buttons"].append({"text": text, "box": box, "color": _color(b.get("color")),
                               "text_color": _color(b.get("text_color"), (20, 20, 20)), "font": font, "size": size})
    for t in (plan.get("texts") or [])[:MAX_TEXTS]:
        if not isinstance(t, dict):
            continue
        text = clean_text(t.get("text"))[:70]
        if not text:
            continue
        font = _font(t.get("font"))
        align = str(t.get("align") or "CENTER").upper()
        align = align if align in ("CENTER", "LEFT", "RIGHT") else "CENTER"
        x = _num(t.get("x"), 0, w, w / 2)
        if align == "CENTER":
            avail = 2 * min(x, w - x) - 2 * MARGIN
        elif align == "LEFT":
            avail = w - x - MARGIN
        else:
            avail = x - MARGIN
        size = fit_size(text, _num(t.get("size"), 12, 260, 48), font, max(avail, w * 0.3))
        y = _num(t.get("y"), size, h - 10, h / 2)
        out["texts"].append({"text": text, "x": int(x), "y": int(y), "size": size, "font": font,
                             "color": _color(t.get("color")), "align": align, "shadow": bool(t.get("shadow"))})
    return out


# --- planlama ------------------------------------------------------------------
def _extract_json(raw: str) -> dict:
    raw = re.sub(r"<think>.*?</think>", "", raw or "", flags=re.S)
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("planda JSON yok")
    return json.loads(raw[start:end + 1])


def make_content(brief: str, chat: Callable, kind: str = "product") -> dict:
    """chat(messages) -> metin. İlk deneme bozuk JSON verirse bir kez düzelttirir."""
    prompt = layouts.CONTENT_PROMPT.format(brief=brief, fonts=", ".join(FONTS), kind=kind,
                                           palettes=", ".join(layouts.PALETTES))
    messages = [{"role": "user", "content": prompt}]
    raw = chat(messages)
    try:
        content = _extract_json(raw)
    except ValueError:
        messages += [{"role": "assistant", "content": raw},
                     {"role": "user", "content": "Bu geçerli JSON değildi. SADECE istenen JSON nesnesini yaz."}]
        content = _extract_json(chat(messages))
    wanted = layouts.palette_from_request(brief)       # kullanıcının açıkça söylediği renk modelden önce gelir
    if wanted and isinstance(content, dict):
        content["palette_name"] = wanted
        content.pop("palette", None)
    return content


def build_plan(content: dict, w: int, h: int) -> tuple:
    """İçerik -> şablon -> doğrulanmış plan + okunabilirlik düzeltmeleri."""
    content = content if isinstance(content, dict) else {}
    if content.get("headline_font"):
        content["headline_font"] = _font(content["headline_font"])
    plan = normalize(layouts.build_layout(content, w, h, text_width), w, h)
    fixes = layouts.ensure_contrast(plan, w, h, text_width)
    return plan, fixes


def _ollama_host() -> str:
    """OLLAMA_HOST sunucunun DİNLEME adresi olabilir (bu makinede 0.0.0.0); istemci oraya bağlanamaz."""
    host = (os.environ.get("OLLAMA_HOST") or "").strip()
    if not host or host.split("://")[-1].split(":")[0] in ("0.0.0.0", "", "::"):
        return "http://127.0.0.1:11434"
    return host if "://" in host else f"http://{host}"


def _ollama_chat(messages: list, model: Optional[str] = None, temperature: float = 0.8) -> str:
    import ollama
    from core.llm import get_client, is_gemini_active
    model = model or PLANNER_MODEL
    kwargs = {"model": model, "messages": messages,
              # num_ctx ana sohbetle aynı (16384): farklı değer modeli yeniden yükletir.
              "options": {"num_ctx": 16384, "temperature": temperature}}
    if "gpt-oss" in model and not is_gemini_active():
        kwargs["think"] = "medium"      # gpt-oss düşünen model: format=json düşünmeyi bozabiliyor, JSON metinden ayıklanır
    else:
        kwargs["format"] = "json"
    client = get_client(ollama_factory=lambda: ollama.Client(host=_ollama_host()))
    for attempt in range(3):
        try:
            resp = client.chat(**kwargs)
            return resp["message"]["content"]
        except Exception as e:
            # Görsel üretimi/Photoshop VRAM'i yeni bıraktıysa model yüklenemeyebilir: kısa bekleyip yeniden dene.
            if attempt == 2 or not re.search(r"out of memory|CUDA|status code: 5\d\d|llama-server", str(e), re.I):
                raise
            time.sleep(10 * (attempt + 1))


# --- uygulama ------------------------------------------------------------------
class Renderer:
    def __init__(self, call: Callable[[str, dict], ToolResult]):
        self.call = call
        self.errors: list = []
        self.steps = 0
        self.doc_id = None   # her adım bu belgeye sabitlenir; araya başka sekme girerse oraya çizilmez

    def do(self, short: str, args: dict) -> bool:
        self.steps += 1
        if self.doc_id:
            args = dict(args, document_id=self.doc_id)
        res = self.call("photoshop_" + short, args)
        if short == "create_document" and res.ok:
            self.doc_id = product_photo.doc_id_in(res.data) or self._active_id()
        if not res.ok:
            self.errors.append(f"{short}: {(res.error or '')[:120]}")
        return res.ok

    def _active_id(self):
        res = self.call("photoshop_get_state", {})
        return (product_photo.json_in(res.data).get("document") or {}).get("id") if res.ok else None

    def render(self, plan: dict, w: int, h: int, output: str, photo: Optional[str] = None) -> Optional[int]:
        if not self.do("create_document", {"width": w, "height": h, "resolution": 72, "colorMode": "RGB"}):
            return None
        bg = plan["background"]
        if bg["from"] == bg["to"]:
            self.do("fill_layer", dict(zip(("red", "green", "blue"), bg["from"])))
        else:
            self.do("fill_gradient", {"fromRed": bg["from"][0], "fromGreen": bg["from"][1], "fromBlue": bg["from"][2],
                                      "toRed": bg["to"][0], "toGreen": bg["to"][1], "toBlue": bg["to"][2],
                                      "direction": bg["direction"]})
        hero = plan.get("hero") if photo else None
        for i, s in enumerate(plan["shapes"], 1):
            if hero and hero["after"] == i - 1:
                self._photo(photo, hero["box"])
                hero = None
            self._shape(f"şekil {i}", s["kind"], s["box"], s["color"], s["opacity"], s["glow"], s["shadow"],
                        s.get("angle", 0))
        if hero:
            self._photo(photo, hero["box"])
        for i, b in enumerate(plan["buttons"], 1):
            self._shape(f"buton {i}", "rect", b["box"], b["color"], 100, False, True)
            l, t, r, bt = b["box"]
            # Taban çizgisi: kutunun ortası + büyük harf yüksekliğinin yarısı (~0.36 punto).
            baseline = int((t + bt) / 2 + b["size"] * 0.36)
            self._text(b["text"], (l + r) // 2, baseline, b["size"], b["font"], b["text_color"], "CENTER", False)
        for t in plan["texts"]:
            self._text(t["text"], t["x"], t["y"], t["size"], t["font"], t["color"], t["align"], t["shadow"])
        os.makedirs(os.path.dirname(output), exist_ok=True)
        self.do("export_as", {"path": output, "format": "PNG"})
        return self.steps

    def _photo(self, path: str, box: list):
        """Dekupe ürün fotoğrafını kutuya sığdırır: yerleştir -> ölçekle -> ortala -> gölge."""
        l, t, r, b = box
        self.steps += 1
        res = self.call("photoshop_place_image", {"filePath": path, "x": l, "y": t, "document_id": self.doc_id})
        if not res.ok:
            self.errors.append(f"place_image: {(res.error or '')[:120]}")
            return
        bounds = _bounds(res.data) or _image_box(path, l, t)
        if not bounds:
            self.errors.append("place_image: katman sınırları okunamadı")
            return
        bl, bt, br, bb = bounds
        bw, bh = max(br - bl, 1), max(bb - bt, 1)
        scale = min((r - l) / bw, (b - t) / bh) * 100
        if abs(scale - 100) > 1:
            self.do("scale_layer", {"scalePercent": round(scale, 2), "centerAnchor": True})
        # Merkezden ölçekleme merkezi korur; kalan fark kutunun merkezine taşınır.
        dx, dy = (l + r) / 2 - (bl + br) / 2, (t + b) / 2 - (bt + bb) / 2
        if abs(dx) > 1 or abs(dy) > 1:
            self.do("move_layer", {"deltaX": round(dx), "deltaY": round(dy)})
        self.do("apply_layer_style", {"style": "drop_shadow", "red": 0, "green": 0, "blue": 0,
                                      "opacity": 55, "size": 40, "distance": 18, "angle": 100})

    def _shape(self, name, kind, box, color, opacity, glow, shadow, angle=0):
        if not self.do("create_layer", {"name": name}):
            return
        l, t, r, b = box
        self.do("select_ellipse" if kind == "ellipse" else "select_rectangle",
                {"left": l, "top": t, "right": r, "bottom": b})
        self.do("fill_layer", dict(zip(("red", "green", "blue"), color)))
        self.do("deselect", {})
        if angle:
            self.do("rotate_layer", {"degrees": angle})
        if opacity < 100:
            self.do("set_layer_opacity", {"opacity": opacity})
        if glow:
            self.do("apply_layer_style", {"style": "outer_glow", "red": color[0], "green": color[1], "blue": color[2],
                                          "opacity": 70, "size": 80})
        if shadow:
            self.do("apply_layer_style", {"style": "drop_shadow", "red": 0, "green": 0, "blue": 0,
                                          "opacity": 45, "size": 18, "distance": 8, "angle": 120})

    def _text(self, text, x, y, size, font, color, align, shadow):
        ok = self.do("create_text_layer", {"text": text, "x": x, "y": y, "fontSize": size, "fontName": font,
                                           "alignment": align, "red": color[0], "green": color[1], "blue": color[2]})
        if ok and shadow:
            self.do("apply_layer_style", {"style": "drop_shadow", "red": 0, "green": 0, "blue": 0,
                                          "opacity": 50, "size": 12, "distance": 6, "angle": 120})


def _image_box(path: str, x: float, y: float) -> Optional[list]:
    """Yanıtta sınır yoksa: yerleştirilen PNG'nin kendi boyutu (dekupe kırpılmış olduğu için doğru)."""
    try:
        from PIL import Image
        with Image.open(path) as img:
            return [x, y, x + img.size[0], y + img.size[1]]
    except Exception:
        return None


def _bounds(data) -> Optional[list]:
    """MCP yanıtındaki katman sınırlarını [sol, üst, sağ, alt] olarak bulur (biçim değişse de)."""
    obj = product_photo.json_in(data) or None

    def walk(o):
        if isinstance(o, dict):
            b = o.get("bounds")
            if isinstance(b, dict) and all(k in b for k in ("left", "top", "right", "bottom")):
                return [float(b[k]) for k in ("left", "top", "right", "bottom")]
            if isinstance(b, (list, tuple)) and len(b) == 4:
                return [float(v) for v in b]
            for v in o.values():
                found = walk(v)
                if found:
                    return found
        elif isinstance(o, list):
            for v in o:
                found = walk(v)
                if found:
                    return found
        return None
    return walk(obj)


def summarize(plan: dict) -> str:
    lines = [f"Ürün: {plan['product'] or '-'}", f"Fikir: {plan['concept'] or '-'}",
             f"Düzen: {plan.get('layout') or '-'}"]
    lines += [f"Yazı: \"{t['text']}\" ({t['font']}, {t['size']}pt)" for t in plan["texts"]]
    lines += [f"Buton: \"{b['text']}\"" for b in plan["buttons"]]
    lines.append(f"{len(plan['shapes'])} şekil, arka plan {plan['background']['from']} -> {plan['background']['to']}")
    return "\n".join(lines)


def _plan_texts(plan: dict) -> list:
    return [t["text"] for t in plan["texts"]] + [b["text"] for b in plan.get("buttons", [])]


def _review_fixes(content: dict, problems: list, plan: dict, kind: str, brief: str) -> tuple:
    """Sorunlara göre içeriği değiştirir. (yapılanlar listesi, ürün fotoğrafı yeniden üretilsin mi)"""
    done, retry_photo = [], False
    types = {p["type"] for p in problems}
    if "wrong_color" in types and layouts.palette_from_request(brief):
        content["palette_name"] = layouts.palette_from_request(brief)
        content.pop("palette", None)
        done.append("renk")
    facts = [f for p in problems if p["type"] == "missing_info" for f in p.get("facts", [])]
    if facts:
        if kind == "quote":
            content["headline"] = max(facts, key=len)
        else:
            feats, add = list(content.get("features") or []), []
            for f in facts:                                   # istekteki sırayla: tarih, saat, ...
                if re.search(r"%|TL|₺|\$|€", f) and not content.get("price"):
                    content["price"] = f
                elif f not in feats:
                    add.append(f"Saat {f}" if re.fullmatch(r"\d{1,2}[.:]\d{2}", f) else f)
            content["features"] = (add + feats)[:3]
        done.append("eksik bilgi")
    request_words = set(design_review._norm(brief).split())
    for p in problems:
        if p["type"] != "garbled":
            continue
        where = design_review._norm(p["where"])

        def bad(text):
            words = design_review._norm(text).split()
            return bool(words) and design_review._norm(text) in where and \
                sum(w in request_words for w in words) < 0.6 * len(words)    # istekten gelen yazı bozuk sayılmaz
        if bad(content.get("tagline")):
            content["tagline"] = ""
        content["features"] = [f for f in content.get("features") or [] if not bad(f)]
        done.append("bozuk yazı")
    if types & {"empty", "unreadable", "cut_off", "broken_image"}:
        if "broken_image" in types and not content.get("_photo_retried"):
            retry_photo = True
            content["_photo_retried"] = True
        options = list(layouts.KIND_LAYOUT.get(kind) or layouts.LAYOUTS[:5])
        if "broken_image" in types and not layouts.KIND_LAYOUT.get(kind):
            options = [o for o in options if o not in layouts.HERO_LAYOUTS] or options
        others = [o for o in options if o != plan.get("layout")]
        if others:
            content["layout"] = others[0]
            done.append("düzen")
    return done, retry_photo


def _review_and_fix(brief, kind, content, plan, fixes, renderer, photo, w, h, output, call, gen, wants_photo):
    """Bitmiş tasarımı kontrol eder; sorun varsa BİR KEZ düzeltip yeniden çizer."""
    problems = design_review.review(output, brief, _plan_texts(plan), kind)
    if not problems:
        return plan, fixes, renderer, photo, "Kontrol: sorun bulunmadı."
    done, retry_photo = _review_fixes(content, problems, plan, kind, brief)
    if not done:
        return plan, fixes, renderer, photo, f"Kontrol: {design_review.describe(problems)} (otomatik düzeltilemedi)"
    if retry_photo and wants_photo:
        try:
            photo, _ = product_photo.prepare(content, "", PHOTO_DIR, call, gen)
        except Exception:
            photo = None
        content["_photo"] = bool(photo)
        if not photo and content.get("layout") in layouts.HERO_LAYOUTS and not layouts.KIND_LAYOUT.get(kind):
            content["layout"] = "dynamic"           # fotoğraf yine yoksa boş daireli düzenden çık
    plan2, fixes2 = build_plan(content, w, h)
    if renderer.doc_id:
        call("photoshop_close_document", {"document_id": renderer.doc_id, "save": False})
    renderer2 = Renderer(call)
    if renderer2.render(plan2, w, h, output, photo=photo if plan2.get("hero") else None) is None:
        return plan, fixes, renderer, photo, (f"Kontrol: {design_review.describe(problems)}; "
                                              "düzeltme çizilemedi, ilk hali teslim edildi")
    remaining = design_review.review(output, brief, _plan_texts(plan2), kind)
    note = f"Kontrol: {design_review.describe(problems)} bulundu, düzeltildi ({', '.join(done)})."
    if remaining:
        note += f" Kalan şüphe: {design_review.describe(remaining)}"
    return plan2, fixes2, renderer2, photo, note


def design(args: dict, call: Callable[[str, dict], ToolResult], chat: Callable = _ollama_chat,
           gen: Optional[Callable] = None) -> ToolResult:
    brief = str(args.get("brief") or "").strip()
    if not brief:
        return ToolResult(False, error="brief boş: ne tasarlanacağını yaz")
    w = int(_num(args.get("width"), 200, 4000, 1080))
    h = int(_num(args.get("height"), 200, 4000, 1080))
    output = str(args.get("output") or "").strip() or os.path.join(OUT_DIR, f"tasarim_{time.strftime('%Y%m%d_%H%M%S')}.png")
    if not os.path.isabs(output):
        output = os.path.join(OUT_DIR, output)
    kind = str(args.get("kind") or "product").strip().lower()
    kind = kind if kind in layouts.KINDS else "product"
    try:
        content = make_content(brief, chat, kind)
    except Exception as e:
        return ToolResult(False, error=f"tasarım planı çıkarılamadı: {e}")
    if not isinstance(content, dict):
        content = {}
    content["_kind"] = kind
    photo, photo_note = None, ""
    photo_arg = str(args.get("photo") or "").strip()
    wants_photo = photo_arg.lower() not in _NO and (kind in layouts.KIND_PHOTO or photo_arg)
    if wants_photo:
        user_photo = photo_arg if os.path.isfile(photo_arg) else ""
        try:
            photo, photo_note = product_photo.prepare(content, user_photo, PHOTO_DIR, call, gen)
        except Exception as e:      # fotoğraf süs; tasarım onsuz da çıkar
            photo, photo_note = None, f"ürün fotoğrafı atlandı: {e}"
        content["_photo"] = bool(photo)
    plan, fixes = build_plan(content, w, h)
    if not plan["texts"] and not plan["buttons"]:
        return ToolResult(False, error="plan boş çıktı (yazı yok); isteği daha ayrıntılı yazıp tekrar dene")
    renderer = Renderer(call)
    if renderer.render(plan, w, h, output, photo=photo if plan.get("hero") else None) is None:
        return ToolResult(False, error="Photoshop'ta belge oluşturulamadı: " + "; ".join(renderer.errors))
    exported = os.path.exists(output)
    review_note = ""
    if exported and str(args.get("review", "")).lower() not in _NO:
        try:
            plan, fixes, renderer, photo, review_note = _review_and_fix(
                brief, kind, content, plan, fixes, renderer, photo, w, h, output, call, gen, wants_photo)
        except Exception as e:          # kontrol süs; tasarım yine teslim edilir
            review_note = f"Kontrol yapılamadı: {type(e).__name__}: {e}"[:200]
    with open(os.path.splitext(output)[0] + ".json", "w", encoding="utf-8") as f:
        json.dump(plan, f, ensure_ascii=False, indent=1)
    report = summarize(plan) + f"\nPhotoshop adımı: {renderer.steps}, hata: {len(renderer.errors)}"
    if review_note:
        report += "\n" + review_note
    if photo_note:
        report += "\n" + photo_note[0].upper() + photo_note[1:]
    if fixes:
        report += "\nOkunabilirlik: " + "; ".join(fixes)
    if renderer.errors:
        report += "\nHatalar: " + "; ".join(renderer.errors[:5])
    if not exported:
        return ToolResult(False, error=report + "\nDosya dışa aktarılamadı.")
    return ToolResult(True, data=report + f"\nDosya: {output}\nBelge Photoshop'ta açık, düzenlenebilir.")


def agent_tool(call: Callable[[str, dict], ToolResult]) -> Tool:
    def risk(args: dict) -> int:
        out = str(args.get("output") or "").strip()
        if out and not os.path.isabs(out):
            out = os.path.join(OUT_DIR, out)
        return DESTRUCTIVE if out and os.path.exists(out) else REVERSIBLE
    return Tool("photoshop_design",
                "SIFIRDAN tasarım (ürün tanıtımı, afiş, poster, sosyal medya görseli, davetiye) için BUNU kullan: "
                "tek çağrıda içerik/palet/düzen seçer, profesyonel şablonla Photoshop'ta çizer. Tek tek araçlarla "
                "tasarım yapma. Kullanıcı renk/üslup söylemediyse brief'e renk dayatma",
                {"brief": "isteğin ayrıntılı hali: ürün/konu, hedef kitle, ton, olmasını istediğin yazılar",
                 "width": "piksel (varsayılan 1080)", "height": "piksel (varsayılan 1080)",
                 "output": "PNG yolu (boşsa agent_workspace/photoshop)",
                 "kind": "product|event|invitation|quote|thumbnail|sale|announcement",
                 "photo": "ürün fotoğrafı: boş=yerel modelle üret, dosya yolu=kullanıcının fotoğrafı, 'hayır'=fotoğrafsız"},
                lambda a: design(a, call), REVERSIBLE, risk_fn=risk)
