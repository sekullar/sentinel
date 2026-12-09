"""
Sentinel - Tasarım şablonları, paletler ve okunabilirlik (core/design_layouts.py)

Karşılaştırmada (2026-11-09) iki yerel model de "neye benzemeli" sorusunda iyi, "nereye konmalı"
sorusunda kötüydü: anlamsız şekiller, yazının üstüne binen daireler, aynı renk zemine aynı renk yazı.
Bu yüzden iş bölümü:
- Model İÇERİK seçer: ürün adı, slogan, özellikler, fiyat, CTA, palet, düzen türü, başlık fontu.
- Kod GEOMETRİ kurar: denenmiş 5 düzenden birini tuval boyutuna göre ölçekler.
- Kod OKUNABİLİRLİĞİ garanti eder: her yazının altındaki rengi hesaplar, kontrast düşükse rengi değiştirir.

Çıktı photoshop_design.normalize/Renderer'ın beklediği plan yapısıdır.
"""
import colorsys
import math
import random
from typing import Optional

LAYOUTS = ("hero_circle", "split", "bottom_band", "minimal", "dynamic", "quote", "thumbnail",
           "quote_side", "thumbnail_mirror", "invitation_card")
HERO_LAYOUTS = ("hero_circle", "split", "bottom_band", "thumbnail", "thumbnail_mirror")   # ürün fotoğrafına yeri olan düzenler

# Tasarım türleri: model düzeni yalnız serbest türlerde seçer; bazı türlerin düzeni sabittir.
KINDS = ("product", "event", "invitation", "quote", "thumbnail", "sale", "announcement")
# Sabit düzenli türlerin alternatifleri: her istekte biri seçilir (content["layout"] verilmişse o).
KIND_LAYOUT = {"quote": ("quote", "quote_side"), "thumbnail": ("thumbnail", "thumbnail_mirror"),
               "invitation": ("minimal", "invitation_card")}
KIND_PHOTO = ("product", "event", "thumbnail", "sale")       # varsayılan olarak fotoğraf üretilen türler

# Elle seçilmiş, uyumu bilinen paletler: zayıf modelin rengi "uydurması" yerine ilham/yedek.
PALETTES = {
    "neon_gece": {"bg_from": [12, 10, 36], "bg_to": [46, 12, 84], "accent": [0, 229, 255], "accent2": [255, 46, 160]},
    "gun_batimi": {"bg_from": [44, 12, 54], "bg_to": [120, 32, 70], "accent": [255, 140, 50], "accent2": [255, 214, 90]},
    "okyanus": {"bg_from": [4, 30, 56], "bg_to": [8, 74, 110], "accent": [0, 214, 190], "accent2": [255, 255, 255]},
    "orman": {"bg_from": [10, 38, 28], "bg_to": [28, 74, 50], "accent": [170, 230, 90], "accent2": [250, 220, 120]},
    "luks_altin": {"bg_from": [14, 14, 16], "bg_to": [36, 32, 30], "accent": [212, 175, 90], "accent2": [245, 235, 215]},
    "elektrik": {"bg_from": [8, 14, 48], "bg_to": [20, 40, 120], "accent": [60, 140, 255], "accent2": [255, 220, 0]},
    "mercan": {"bg_from": [255, 236, 226], "bg_to": [255, 210, 196], "accent": [255, 94, 77], "accent2": [40, 40, 70]},
    "nane": {"bg_from": [228, 250, 242], "bg_to": [196, 238, 222], "accent": [0, 150, 120], "accent2": [255, 120, 90]},
    "lavanta": {"bg_from": [40, 26, 72], "bg_to": [92, 60, 150], "accent": [200, 160, 255], "accent2": [255, 200, 120]},
    "kirmizi_guc": {"bg_from": [20, 6, 8], "bg_to": [70, 10, 16], "accent": [240, 30, 50], "accent2": [255, 255, 255]},
    "krem_altin": {"bg_from": [252, 246, 234], "bg_to": [240, 228, 206], "accent": [176, 134, 52], "accent2": [70, 52, 40]},
}

# İstekte açıkça geçen renk sözcüğü modelin palet seçiminden önce gelir ("krem davetiye" koyu çıkıyordu).
REQUEST_PALETTE = (
    (r"krem|fildişi|ivory|cream|bej|beige|pastel|açık renk", "krem_altin"),
    (r"altın|gold|lüks|luxury", "luks_altin"),
    (r"neon|gece|cyberpunk", "neon_gece"),
    (r"gün ?batımı|sunset|turuncu", "gun_batimi"),
    (r"okyanus|deniz|\bmavi|ocean", "okyanus"),
    (r"orman|yeşil|doğa|forest", "orman"),
    (r"mercan|pembe|coral", "mercan"),
    (r"\bnane|\bmint\b", "nane"),
    (r"lavanta|\bmor\b|lila|purple", "lavanta"),
    (r"kırmızı|\bred\b", "kirmizi_guc"),
)


def tr_upper(text) -> str:
    """Türkçe büyük harf: str.upper() 'i'yi 'I' yapıyordu ("İNDIRIMI")."""
    return str(text or "").replace("i", "İ").replace("ı", "I").upper()


def palette_from_request(text) -> str:
    import re
    t = str(text or "").lower()
    return next((key for pat, key in REQUEST_PALETTE if re.search(pat, t)), "")

CONTENT_PROMPT = """Sen ödüllü bir sanat yönetmeni ve metin yazarısın. Verilen istek için bir görselin
İÇERİĞİNİ ve GÖRSEL KİMLİĞİNİ belirle. Yerleşimi ve koordinatları SEN YAPMAYACAKSIN; hazır profesyonel
düzenlerden birini seçeceksin, gerisini sistem çizer.

TÜR: {kind}. Alanların bu türdeki anlamı:
- product: headline=ürün adı (en fazla 16 karakter), tagline=slogan, features=2-3 fayda, price, cta=SATIN AL vb.
- event: headline=etkinlik adı, tagline=alt başlık, features=[tarih, saat, yer], price=bilet ücreti ya da boş, cta=BİLET AL/KAYIT OL
- invitation: headline=kimin/neyin daveti (ör. "Ayşe & Mehmet"), tagline=davet cümlesi, features=[tarih, saat, yer], price ve cta BOŞ
- quote: headline=alıntının kendisi (160 karaktere kadar), tagline=söyleyen kişi, features/price/cta BOŞ
- thumbnail: headline=2-5 kelimelik çarpıcı başlık, tagline=istekteki bölüm/seri/kısa vurgu (istekte yoksa
  konudan 1-3 kelimelik bir vurgu; bölüm numarası UYDURMA), price/cta BOŞ
- sale: headline=kampanya adı, price=indirim ("%50"), tagline, features=koşullar, cta=ALIŞVERİŞE BAŞLA vb.
- announcement: headline=duyuru başlığı, tagline=tek cümle, features=2-3 bilgi satırı, cta isteğe bağlı
Kullanıcının verdiği ad, tarih, saat, yer, fiyat ve yazıları AYNEN kullan. Verilmeyen tarih/adres/fiyat UYDURMA, boş bırak.

METİN (Türkçe, Latin harfleri, KISA ve vurucu): tagline en fazla 40, her features en fazla 26 karakter, cta en fazla 14.
- image_prompt: görselin ana nesnesi için İNGİLİZCE kısa tarif (ürün, etkinliğin simgesi, konu; yazı/logo yok).
  Örn: "sleek matte black wireless over-ear headphones with cyan accents"

DÜZEN (layout) - havaya göre seç (quote/thumbnail/invitation türlerinde sistem seçer):
- hero_circle: ürün odaklı, ortada parlayan sahne dairesi
- split: solda yazılar, sağda büyük daire; teknoloji, bilgi yoğun
- bottom_band: kampanya/indirim, altta renkli bant
- minimal: lüks, sade, premium
- dynamic: enerjik, spor, genç; çapraz renk bantları

PALET: arka plan gradyanı (bg_from -> bg_to) + iki vurgu (accent, accent2). Vurgular DOYGUN ve parlak,
arka planla güçlü zıtlık; gri/soluk renk yok. İstersen şu hazır paletlerden birinin adını "palette_name"
olarak ver ya da kendi renklerini yaz: {palettes}

BAŞLIK FONTU şunlardan: {fonts}

ÇIKTI yalnızca JSON:
{{"product": "...", "mood": "tek cümle hava/konsept", "headline": "...", "tagline": "...",
  "features": ["...", "..."], "price": "...", "cta": "...", "image_prompt": "...", "layout": "...", "headline_font": "...",
  "palette_name": "", "palette": {{"bg_from": [r,g,b], "bg_to": [r,g,b], "accent": [r,g,b], "accent2": [r,g,b]}}}}

İSTEK: {brief}"""


# --- renk yardımcıları ---------------------------------------------------------
def luminance(c) -> float:
    def ch(v):
        v = v / 255
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = c[:3]
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)


def contrast(a, b) -> float:
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def mix(a, b, t: float) -> list:
    return [int(round(a[i] * (1 - t) + b[i] * t)) for i in range(3)]


def vivid(c, min_sat: float = 0.55, min_val: float = 0.8) -> list:
    """Soluk vurgu rengini doygunlaştırır (beyaz/siyaha yakın nötr vurgular dokunulmadan kalır)."""
    h, s, v = colorsys.rgb_to_hsv(*(x / 255 for x in c[:3]))
    if s < 0.12 and (v > 0.9 or v < 0.15):
        return list(c[:3])
    s, v = max(s, min_sat), max(v, min_val)
    return [int(round(x * 255)) for x in colorsys.hsv_to_rgb(h, s, v)]


def _inside(shape, x, y) -> bool:
    l, t, r, b = shape["box"]
    angle = shape.get("angle") or 0
    if angle:
        # Photoshop'ta pozitif açı saat yönünde; noktayı ters yönde döndürüp düz kutuda test et.
        cx, cy = (l + r) / 2, (t + b) / 2
        a = math.radians(-angle)
        dx, dy = x - cx, y - cy
        x, y = cx + dx * math.cos(a) - dy * math.sin(a), cy + dx * math.sin(a) + dy * math.cos(a)
    if shape["kind"] == "rect":
        return l <= x <= r and t <= y <= b
    cx, cy, rx, ry = (l + r) / 2, (t + b) / 2, (r - l) / 2, (b - t) / 2
    return rx > 0 and ry > 0 and ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1


def color_at(plan: dict, x: float, y: float, w: int, h: int) -> list:
    """Tuvalde (x, y) noktasında yazının altında kalan renk: gradyan + üstteki şekiller (opaklıkla)."""
    bg = plan["background"]
    d = bg["direction"]
    t = {"top_to_bottom": y / h, "bottom_to_top": 1 - y / h,
         "left_to_right": x / w, "right_to_left": 1 - x / w}.get(d, y / h)
    color = mix(bg["from"], bg["to"], max(0.0, min(1.0, t)))
    for shape in plan["shapes"] + [dict(kind="rect", box=b["box"], color=b["color"], opacity=100)
                                   for b in plan.get("buttons", [])]:
        if _inside(shape, x, y):
            color = mix(color, shape["color"], shape.get("opacity", 100) / 100)
    return color


def _text_center(t: dict, width_fn) -> tuple:
    w = width_fn(t["text"], t["size"], t["font"])
    x = {"LEFT": t["x"] + w / 2, "RIGHT": t["x"] - w / 2}.get(t["align"], t["x"])
    return x, t["y"] - t["size"] * 0.35


def ensure_contrast(plan: dict, w: int, h: int, width_fn, min_ratio: float = 3.0) -> list:
    """Okunmayan yazının rengini değiştirir. Değişiklik listesini döner (rapor için)."""
    fixes = []
    candidates = [[255, 255, 255], [16, 16, 24], plan.get("_accent"), plan.get("_accent2")]
    candidates = [c for c in candidates if c]

    def best_for(unders, current):
        if min(contrast(current, u) for u in unders) >= min_ratio:
            return None
        return max(candidates, key=lambda c: min(contrast(c, u) for u in unders))

    for t in plan["texts"]:
        x, y = _text_center(t, width_fn)
        # Yazının ortası ve iki ucu: en kötü kontrast esas alınır.
        tw = width_fn(t["text"], t["size"], t["font"])
        unders = [color_at(plan, px, py, w, h) for px in (x - tw * 0.45, x - tw * 0.2, x, x + tw * 0.2, x + tw * 0.45)
                  for py in (y - t["size"] * 0.25, y + t["size"] * 0.25)]
        new = best_for(unders, t["color"])
        if new:
            fixes.append(f"\"{t['text']}\" rengi okunmuyordu, değiştirildi")
            t["color"] = list(new)
    for b in plan.get("buttons", []):
        if contrast(b["text_color"], b["color"]) < 4.0:
            b["text_color"] = max(([255, 255, 255], [16, 16, 24]), key=lambda c: contrast(c, b["color"]))
            fixes.append(f"\"{b['text']}\" buton yazısı rengi düzeltildi")
    return fixes


# --- şablonlar -----------------------------------------------------------------
_PALETTE_ALIASES = {"electric": "elektrik", "neon": "neon_gece", "night": "neon_gece", "sunset": "gun_batimi",
                    "ocean": "okyanus", "forest": "orman", "gold": "luks_altin", "luxury": "luks_altin",
                    "coral": "mercan", "mint": "nane", "lavender": "lavanta", "red": "kirmizi_guc",
                    "krem": "krem_altin", "cream": "krem_altin", "ivory": "krem_altin"}


def palette_key(name) -> str:
    n = str(name or "").strip().lower().replace(" ", "_").replace("-", "_")
    n = n.translate(str.maketrans("çğıöşü", "cgiosu"))
    if n in PALETTES:
        return n
    for alias, key in _PALETTE_ALIASES.items():
        if alias in n:
            return key
    return next((k for k in PALETTES if n and (n in k or k in n)), "")


def _palette(content: dict) -> dict:
    name = palette_key(content.get("palette_name"))
    base = dict(PALETTES.get(name) or {})
    given = content.get("palette") if isinstance(content.get("palette"), dict) else {}
    if not base:
        base = dict(PALETTES["neon_gece"])
        for k in base:
            v = given.get(k)
            if isinstance(v, (list, tuple)) and len(v) >= 3:
                base[k] = [max(0, min(255, int(float(x)))) for x in v[:3]]
    base["accent"] = vivid(base["accent"])
    base["accent2"] = vivid(base["accent2"])
    return base


def _circle(cx, cy, r, color, opacity=100, glow=False, shadow=False):
    return {"kind": "ellipse", "box": [int(cx - r), int(cy - r), int(cx + r), int(cy + r)], "color": color,
            "opacity": opacity, "glow": glow, "shadow": shadow}


def _rect(l, t, r, b, color, opacity=100, angle=0, shadow=False):
    return {"kind": "rect", "box": [int(l), int(t), int(r), int(b)], "color": color, "opacity": opacity,
            "glow": False, "shadow": shadow, "angle": angle}


def _text(text, x, y, size, font, color, align="CENTER", shadow=False):
    return {"text": text, "x": int(x), "y": int(y), "size": int(size), "font": font, "color": color,
            "align": align, "shadow": shadow}


def _button(text, cx, top, w, h, color, text_color, font="Segoe UI Black", size=None, left=None):
    l = left if left is not None else cx - w / 2
    return {"text": text, "box": [int(l), int(top), int(l + w), int(top + h)], "color": color,
            "text_color": text_color, "font": font, "size": int(size or h * 0.42)}


def _sq(cx, cy, size) -> list:
    return [int(cx - size / 2), int(cy - size / 2), int(cx + size / 2), int(cy + size / 2)]


def _badge_text(text, bx, by, br, m, color, width_fn):
    """Rozet yazısı dairenin iç genişliğine (%78) sığdırılır, dikeyde ortalanır."""
    size = m * 0.036
    width = width_fn(text, size, "Arial Black")
    if width > br * 1.56:
        size *= br * 1.56 / width
    return _text(text, bx, by + size * 0.36, size, "Arial Black", color)


def wrap(text: str, size: float, font: str, max_w: float, width_fn) -> list:
    """Kelime kelime satırlara böler (her satır max_w genişliğini aşmaz; tek uzun kelime kendi satırında)."""
    lines, cur = [], ""
    for word in str(text or "").split():
        cand = (cur + " " + word).strip()
        if cur and width_fn(cand, size, font) > max_w:
            lines.append(cur)
            cur = word
        else:
            cur = cand
    if cur:
        lines.append(cur)
    return lines


def _clean(v, n) -> str:
    """Boşlukları toplar, n karakteri aşarsa KELİME sınırında keser ("Kullandım" -> "Kullan" olmasın)."""
    text = " ".join(str(v or "").split())
    if len(text) <= n:
        return text
    cut = text[:n + 1].rsplit(" ", 1)[0]
    return cut if len(cut) >= n * 0.5 else text[:n]


def build_layout(content: dict, w: int, h: int, width_fn) -> dict:
    """İçerik + düzen adı -> çizilebilir plan. width_fn(text, size, font) yazı genişliği tahmini."""
    p = _palette(content)
    bg_from, bg_to, acc, acc2 = p["bg_from"], p["bg_to"], p["accent"], p["accent2"]
    m = min(w, h)
    head_font = content.get("headline_font") or "Arial Black"
    body_font, body_bold = "Segoe UI Semibold", "Segoe UI Bold"
    kind = content.get("_kind") if content.get("_kind") in KINDS else "product"
    headline = _clean(content.get("headline") or content.get("product"), 160 if kind == "quote" else 48 if kind == "thumbnail" else 32)
    if kind not in ("quote", "invitation"):
        headline = tr_upper(headline)
    tagline = _clean(content.get("tagline"), 60)
    features = [_clean(f, 40) for f in (content.get("features") or []) if _clean(f, 40)][:3]
    price = _clean(content.get("price"), 20)
    cta = _clean(content.get("cta") or ("HEMEN AL" if kind == "product" else ""), 16)
    cta = tr_upper(cta)
    options = KIND_LAYOUT.get(kind)
    if options:
        layout = content.get("layout") if content.get("layout") in options else random.choice(options)
    else:
        layout = content.get("layout") if content.get("layout") in LAYOUTS[:5] else "hero_circle"
    with_photo = bool(content.get("_photo"))
    if with_photo and layout not in HERO_LAYOUTS:
        layout = "hero_circle"          # fotoğraf için yeri olan bir düzene geç
    hero = None
    light_bg = luminance(mix(bg_from, bg_to, 0.5)) > 0.5
    ink = [20, 20, 30] if light_bg else [255, 255, 255]
    shapes, texts, buttons = [], [], []
    direction = "top_to_bottom"

    if layout == "hero_circle":
        cx, cy, r = w / 2, h * 0.45, m * 0.235
        shapes += [_circle(w * 0.03, h * 0.03, m * 0.17, acc2, 22), _circle(w * 0.97, h * 0.80, m * 0.15, acc2, 18),
                   _circle(cx, cy, r, acc, 100, glow=True), _circle(cx, cy, r * 0.74, mix(acc, [255, 255, 255], 0.45), 40)]
        hero = {"box": _sq(cx, cy, r * 2.15), "after": len(shapes)}
        texts.append(_text(headline, cx, h * 0.15, m * 0.115, head_font, ink, shadow=True))
        if price and len(price) <= 9:
            bx, by, br = cx + r * 0.78, cy - r * 0.78, m * 0.085
            shapes.append(_circle(bx, by, br, acc2, 100, shadow=True))
            texts.append(_badge_text(price, bx, by, br, m, bg_from, width_fn))
            price = ""
        texts.append(_text(tagline, cx, h * 0.795, m * 0.05, body_bold, ink))
        if features:
            texts.append(_text("  •  ".join(features), cx, h * 0.85, m * 0.029, body_font, acc))
        if price:
            texts.append(_text(price, cx, h * 0.735, m * 0.04, body_bold, acc2))
        if cta:
            buttons.append(_button(cta, cx, h * 0.885, w * 0.36, h * 0.07, acc2, bg_from))

    elif layout == "split":
        direction = "left_to_right"
        shapes += [_circle(w * 0.88, h * 0.5, m * 0.42, acc, 100, glow=True),
                   _circle(w * 0.88, h * 0.5, m * 0.30, mix(acc, [255, 255, 255], 0.4), 35),
                   _circle(w * 0.02, h * 1.0, m * 0.08, acc2, 25)]
        hero = {"box": _sq(w * 0.76, h * 0.5, m * 0.52), "after": len(shapes)}
        x0, col = w * 0.08, w * 0.44

        def fit(text, size, font):
            width = width_fn(text, size, font)
            return size * col / width if width > col else size
        size = m * 0.11
        words = headline.split()
        lines = [headline]
        if width_fn(headline, size, head_font) > col and len(words) > 1:
            half = (len(words) + 1) // 2
            lines = [" ".join(words[:half]), " ".join(words[half:])]
        size = min(fit(line, size, head_font) for line in lines)    # satırlar aynı boyda
        y = h * 0.26
        for line in lines:
            texts.append(_text(line, x0, y, size, head_font, ink, "LEFT", shadow=True))
            y += size * 1.05
        y += m * 0.035
        texts.append(_text(tagline, x0, y, fit(tagline, m * 0.045, body_bold), body_bold, acc, "LEFT"))
        y += m * 0.09
        for f in features:
            texts.append(_text("• " + f, x0, y, fit("• " + f, m * 0.034, body_font), body_font, ink, "LEFT"))
            y += m * 0.058
        if price:
            y += m * 0.02
            texts.append(_text(price, x0, y, m * 0.05, "Arial Black", acc2, "LEFT"))
        btn_top = min(max(h * 0.82, y + m * 0.04), h * 0.89)          # fiyat butona binmesin
        if cta:
            buttons.append(_button(cta, 0, btn_top, w * 0.34, h * 0.075, acc2, bg_from, left=x0))

    elif layout == "bottom_band":
        cx, cy, r = w / 2, h * 0.355, m * 0.24
        shapes += [_circle(w * 0.92, h * 0.06, m * 0.12, acc2, 25), _circle(cx, cy, r, acc, 100, glow=True),
                   _circle(cx, cy, r * 0.74, mix(acc, [255, 255, 255], 0.45), 40), _rect(0, h * 0.66, w, h, acc2, 100)]
        hero = {"box": _sq(cx, cy, r * 2.15), "after": len(shapes)}
        if features:
            texts.append(_text("  •  ".join(features), cx, h * 0.075, m * 0.029, body_font, ink))
        if price and len(price) <= 9:
            bx, by, br = cx + r * 0.8, cy - r * 0.8, m * 0.085
            shapes.append(_circle(bx, by, br, acc2, 100, shadow=True))
            texts.append(_badge_text(price, bx, by, br, m, bg_from, width_fn))
            price = ""
        texts.append(_text(headline, cx, h * 0.775, m * 0.1, head_font, bg_from))
        texts.append(_text(tagline + (f"  •  {price}" if price else ""), cx, h * 0.84, m * 0.04, body_bold, bg_from))
        if cta:
            buttons.append(_button(cta, cx, h * 0.875, w * 0.36, h * 0.07, bg_from, acc2))

    elif layout == "minimal":
        cx = w / 2
        lines_mode = kind in ("invitation", "announcement", "event") or any(len(f) > 22 for f in features)
        head_size = min(m * 0.12, m * 0.12 * 12 / max(len(headline), 12) * 1.4)
        tag_lines = wrap(tagline, m * 0.045, body_font, w * 0.8, width_fn)[:2]
        block = [("head", head_size * 1.25), ("rule", m * 0.06)] + [("tag", m * 0.065)] * len(tag_lines)
        if features:
            block += [("feat", m * 0.055)] * (len(features) if lines_mode else 1)
        if price:
            block.append(("price", m * 0.09))
        if cta:
            block.append(("btn", h * 0.068 + m * 0.03))
        y = (h - sum(v for _, v in block)) / 2 + head_size
        shapes.append(_circle(w * 0.84, h * 0.17, m * 0.07, acc2, 100, glow=True))
        if kind == "invitation":
            shapes += [_rect(w * 0.06, h * 0.06, w * 0.94, h * 0.065, acc), _rect(w * 0.06, h * 0.935, w * 0.94, h * 0.94, acc)]
            shapes = [x for x in shapes if x["kind"] == "rect"]       # davetiyede dekor daire yok, çerçeve var
        texts.append(_text(headline, cx, y, head_size, head_font, ink, shadow=True))
        y += m * 0.05
        shapes.append(_rect(cx - w * 0.07, y, cx + w * 0.07, y + h * 0.007, acc))
        y += m * 0.06 + m * 0.03
        for line in tag_lines:
            texts.append(_text(line, cx, y, m * 0.045, body_font, acc))
            y += m * 0.065
        if features:
            if lines_mode:
                for f in features:
                    texts.append(_text(f, cx, y, m * 0.034, body_font, ink))
                    y += m * 0.055
            else:
                texts.append(_text("  •  ".join(features), cx, y, m * 0.028, body_font, ink))
                y += m * 0.055
        if price:
            y += m * 0.03
            texts.append(_text(price, cx, y, m * 0.06, head_font, acc2))
            y += m * 0.06
        if cta:
            buttons.append(_button(cta, cx, y, w * 0.34, h * 0.068, acc, bg_from))

    elif layout == "quote":
        cx = w / 2
        font = head_font if head_font not in ("Impact", "Arial Black") else "Georgia Bold"
        size = m * (0.075 if len(headline) < 60 else 0.06 if len(headline) < 110 else 0.05)
        lines = wrap(headline, size, font, w * 0.78, width_fn)[:6]
        line_h = size * 1.3
        top = (h - line_h * len(lines)) / 2 + size * 0.5
        texts.append(_text("\u201c", cx, top - size * 0.2, m * 0.3, "Georgia Bold", acc))
        y = top + size * 0.7
        for line in lines:
            texts.append(_text(line, cx, y, size, font, ink))
            y += line_h
        if tagline:
            shapes.append(_rect(cx - w * 0.05, y - size * 0.25, cx + w * 0.05, y - size * 0.25 + h * 0.005, acc))
            texts.append(_text("\u2014 " + tagline, cx, y + m * 0.06, m * 0.038, body_bold, acc2))
        shapes += [_circle(w * 0.0, h * 0.0, m * 0.2, acc2, 15), _circle(w, h, m * 0.24, acc, 15)]

    elif layout == "thumbnail":
        direction = "left_to_right"
        x0, col = w * 0.05, w * 0.56
        shapes += [_circle(w * 0.78, h * 0.55, m * 0.55, acc, 100, glow=True),
                   _circle(w * 0.78, h * 0.55, m * 0.40, mix(acc, [255, 255, 255], 0.4), 35)]
        hero = {"box": _sq(w * 0.77, h * 0.54, m * 0.98), "after": len(shapes)}
        size = m * 0.2
        lines = wrap(headline, size, head_font, col, width_fn)
        while len(lines) > 3 and size > m * 0.1:
            size *= 0.88
            lines = wrap(headline, size, head_font, col, width_fn)
        lines = lines[:3]
        size = min([size] + [size * col / width_fn(l, size, head_font) for l in lines if width_fn(l, size, head_font) > col])
        y = (h - size * 1.02 * len(lines)) / 2 + size * 0.8 - (m * 0.06 if tagline else 0)
        for i, line in enumerate(lines):
            texts.append(_text(line, x0, y, size, head_font, ink if i % 2 == 0 else acc2, "LEFT", shadow=True))
            y += size * 1.02
        if tagline:
            tsize = m * 0.06
            tw = width_fn(tr_upper(tagline), tsize, "Arial Black")
            shapes.append(_rect(x0 - m * 0.02, y - tsize * 0.55, x0 + tw + m * 0.04, y + tsize * 0.75, acc2, 100, shadow=True))
            texts.append(_text(tr_upper(tagline), x0 + m * 0.01, y + tsize * 0.45, tsize, "Arial Black", bg_from, "LEFT"))

    elif layout == "quote_side":
        x0, col = w * 0.13, w * 0.78
        font = head_font if head_font not in ("Impact", "Arial Black") else "Georgia Bold"
        size = m * (0.066 if len(headline) < 60 else 0.055 if len(headline) < 110 else 0.046)
        lines = wrap(headline, size, font, col, width_fn)[:6]
        line_h = size * 1.28
        block = line_h * len(lines) + (m * 0.12 if tagline else 0)
        y = (h - block) / 2 + size * 0.8
        top = y - size * 1.1
        shapes += [_circle(w * 1.0, h * 0.0, m * 0.36, acc, 16), _circle(w * 0.0, h * 1.0, m * 0.18, acc2, 14)]
        texts.append(_text("\u201c", x0 - m * 0.01, top - m * 0.01, m * 0.16, "Georgia Bold", acc, "LEFT"))
        for line in lines:
            texts.append(_text(line, x0, y, size, font, ink, "LEFT"))
            y += line_h
        shapes.append(_rect(w * 0.075, top + m * 0.02, w * 0.075 + m * 0.012, y - line_h + size * 0.3, acc))
        if tagline:
            texts.append(_text("\u2014 " + tagline, x0, y + m * 0.04, m * 0.04, body_bold, acc2, "LEFT"))

    elif layout == "thumbnail_mirror":
        direction = "left_to_right"
        xr, col = w * 0.95, w * 0.5
        shapes += [_circle(w * 0.18, h * 0.55, m * 0.5, acc, 100, glow=True),
                   _circle(w * 0.18, h * 0.55, m * 0.36, mix(acc, [255, 255, 255], 0.4), 35)]
        hero = {"box": _sq(w * 0.2, h * 0.54, m * 0.92), "after": len(shapes)}
        size = m * 0.2
        lines = wrap(headline, size, head_font, col, width_fn)
        while len(lines) > 3 and size > m * 0.1:
            size *= 0.88
            lines = wrap(headline, size, head_font, col, width_fn)
        lines = lines[:3]
        size = min([size] + [size * col / width_fn(l, size, head_font) for l in lines if width_fn(l, size, head_font) > col])
        y = (h - size * 1.02 * len(lines)) / 2 + size * 0.8 - (m * 0.06 if tagline else 0)
        for i, line in enumerate(lines):
            texts.append(_text(line, xr, y, size, head_font, acc2 if i % 2 == 0 else ink, "RIGHT", shadow=True))
            y += size * 1.02
        if tagline:
            tsize = m * 0.06
            tw = width_fn(tr_upper(tagline), tsize, "Arial Black")
            shapes.append(_rect(xr - tw - m * 0.03, y - tsize * 0.55, xr + m * 0.02, y + tsize * 0.75, ink, 100, shadow=True))
            texts.append(_text(tr_upper(tagline), xr - m * 0.005, y + tsize * 0.45, tsize, "Arial Black",
                               bg_from if not light_bg else [255, 255, 255], "RIGHT"))

    elif layout == "invitation_card":
        cx = w / 2
        card = [255, 253, 248] if light_bg else [250, 245, 235]       # fildişi kart
        card_ink = [36, 30, 34]
        l, t, r, b = w * 0.08, h * 0.06, w * 0.92, h * 0.94
        shapes += [_rect(l, t, r, b, acc, 100, shadow=True),
                   _rect(l + m * 0.012, t + m * 0.012, r - m * 0.012, b - m * 0.012, card),
                   _rect(l + m * 0.03, t + m * 0.03, r - m * 0.03, t + m * 0.033, acc),
                   _rect(l + m * 0.03, b - m * 0.033, r - m * 0.03, b - m * 0.03, acc)]
        font = head_font if head_font not in ("Impact", "Arial Black") else "Georgia Bold"
        head_size = m * 0.1
        head_lines = wrap(headline, head_size, font, w * 0.7, width_fn)
        while len(head_lines) > 2 and head_size > m * 0.06:
            head_size *= 0.9
            head_lines = wrap(headline, head_size, font, w * 0.7, width_fn)
        head_lines = head_lines[:2]
        tag_lines = wrap(tagline, m * 0.042, body_font, w * 0.68, width_fn)[:3]
        block = (head_size * 1.15 * len(head_lines) + m * 0.09 + m * 0.06 * len(tag_lines)
                 + (m * 0.04 + m * 0.055 * len(features) if features else 0))
        y = (h - block) / 2 + head_size * 0.8
        for line in head_lines:
            texts.append(_text(line, cx, y, head_size, font, card_ink))
            y += head_size * 1.15
        y += m * 0.0
        shapes.append(_circle(cx, y - head_size * 0.35, m * 0.012, acc))
        shapes += [_rect(cx - w * 0.16, y - head_size * 0.35 - m * 0.002, cx - w * 0.03, y - head_size * 0.35 + m * 0.002, acc),
                   _rect(cx + w * 0.03, y - head_size * 0.35 - m * 0.002, cx + w * 0.16, y - head_size * 0.35 + m * 0.002, acc)]
        y += m * 0.07
        for line in tag_lines:
            texts.append(_text(line, cx, y, m * 0.042, body_font, card_ink))
            y += m * 0.06
        if features:
            y += m * 0.04
            for f in features:
                texts.append(_text(f, cx, y, m * 0.036, body_bold, mix(acc, card_ink, 0.35)))
                y += m * 0.055

    else:  # dynamic
        direction = "left_to_right"
        cx = w / 2
        shapes += [_rect(-w * 0.2, h * 0.42, w * 1.2, h * 0.62, acc, 100, angle=-10),
                   _rect(-w * 0.2, h * 0.655, w * 1.2, h * 0.68, acc2, 100, angle=-10),
                   _circle(w * 0.92, h * 0.12, m * 0.10, acc2, 30)]
        texts.append(_text(headline, cx, h * 0.25, m * 0.125, head_font, ink, shadow=True))
        texts.append(_text(tagline, cx, h * 0.545, m * 0.055, "Arial Black", bg_from))
        if features:
            texts.append(_text("  •  ".join(features), cx, h * 0.78, m * 0.03, body_font, ink))
        if price:
            texts.append(_text(price, cx, h * 0.33, m * 0.045, body_bold, acc2))
        if cta:
            buttons.append(_button(cta, cx, h * 0.84, w * 0.36, h * 0.072, acc2, bg_from))

    texts = [t for t in texts if t["text"]]
    return {"product": _clean(content.get("product"), 60), "concept": _clean(content.get("mood"), 200),
            "layout": layout, "background": {"from": bg_from, "to": bg_to, "direction": direction},
            "shapes": shapes, "texts": texts, "buttons": buttons, "_accent": acc, "_accent2": acc2,
            "hero": hero if with_photo else None}
