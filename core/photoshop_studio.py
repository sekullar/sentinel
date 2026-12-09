"""
Sentinel - Photoshop stüdyosu (core/photoshop_studio.py)

Her Photoshop isteğinin tek giriş kapısı. Küçük yerel model 10-15 atomik MCP adımını tek tek
yürütürken dağılıyor (yanlış katman, uydurma koordinat, yarıda "bitti"). Burada iş üçe bölünür:

1) PLANLAYICI: model isteği + Photoshop'un o anki durumunu (açık belge, boyut, katmanlar) görür ve
   aşağıdaki HAZIR İŞLEMLERDEN bir plan (JSON) yazar. Koordinat hesaplamaz, araç çağırmaz.
2) YÜRÜTÜCÜ: her işlem kodda sağlamdır: doğru katmanı seçer, konum/boyut/renk hesaplar, yazı rengini
   önizlemeden zemine göre seçer, akıllı nesnede hata olursa rasterleştirip yeniden dener, her adımı
   aynı belgeye sabitler. Bir adım düşerse kalanlar yine denenir, rapor dürüsttür.
3) KONTROL: sonunda önizleme alınır, sonuç PNG olarak dışa aktarılır (belge açık ve düzenlenebilir kalır).

Görsel üretimi yereldir (sd-cli, core/image_gen.py). Adobe'nin kredili üretken araçları kullanılmaz.
"""
import json
import math
import os
import re
import time
from typing import Callable, Optional

from core import photoshop_design as pd
from core import photoshop_dialogs, product_photo
from core.agent.tools import REVERSIBLE, Tool, ToolResult

OUT_DIR = pd.OUT_DIR
GEN_DIR = os.path.join(OUT_DIR, "uretim")
GEN_PIXELS = 640 * 640          # 8 GB kartta Photoshop açıkken güvenli üretim alanı
MAX_STEPS = 12

SIZE_PRESETS = {
    "instagram_post": (1080, 1080), "instagram_portrait": (1080, 1350), "instagram_story": (1080, 1920),
    "story": (1080, 1920), "reels": (1080, 1920), "youtube_thumbnail": (1280, 720), "youtube": (1280, 720),
    "twitter": (1600, 900), "x_post": (1600, 900), "facebook": (1200, 630), "linkedin": (1200, 627),
    "a4": (2480, 3508), "a4_yatay": (3508, 2480), "poster": (1080, 1350), "banner": (1500, 500),
    "masaustu": (1920, 1080), "wallpaper": (1920, 1080), "telefon": (1080, 2340), "kare": (1080, 1080),
}
GRADES = ("cinematic", "vintage", "teal_orange", "bw", "warm_film", "cool_dusk")
POSITIONS = ("center", "top", "bottom", "left", "right", "top_left", "top_right", "bottom_left", "bottom_right")
SOCIAL = ("instagram_post", "instagram_story", "instagram_reel", "x_post", "facebook_post", "linkedin_post",
          "youtube_thumbnail", "pinterest_pin", "tiktok")

PLANNER_PROMPT = """Sen Sentinel'in Photoshop planlayıcısısın. Kullanıcının isteğini aşağıdaki HAZIR İŞLEMLERLE
adım adım bir plana çevir. Koordinat hesaplama, konumları kelimeyle ver; hesapları sistem yapar.

PHOTOSHOP DURUMU:
{state}

İŞLEMLER (op ve alanları; köşeli parantez = seçenekler; belirtilmeyen alanları yazma):
- open {{path}}: dosyayı aç
- new {{size: [{presets}] ya da width,height; color:[r,g,b] ya da gradient:[[r,g,b],[r,g,b]]}}: boş belge
- design {{brief, kind:[product|event|invitation|quote|thumbnail|sale|announcement], size, photo:true/false}}:
  SIFIRDAN tasarım. Ürün tanıtımı->product, konser/etkinlik afişi->event, davetiye->invitation, söz/alıntı kartı->quote,
  YouTube kapağı/thumbnail->thumbnail, indirim/kampanya->sale, duyuru->announcement. Bunlar için new/generate/add_text KULLANMA. brief'e kullanıcının
  verdiği TÜM bilgileri (ad, tarih, yer, fiyat, yazılar) aynen koy. Tek başına yeterli, ardına add_text ekleme.
- generate {{prompt (İNGİLİZCE ayrıntılı), place:[new_document|layer|background], size (new_document için), cutout:true/false,
  position:[{positions}], size_pct:10-100}}: yerel yapay zekâyla görsel ÜRETİR. Nesne eklemek için place=layer +
  cutout=true; sahne/manzara/doku arka planı için place=background; yalnız görsel isteniyorsa new_document
- place_image {{path, position, size_pct, cutout}}: diskteki görseli belgeye koy
- remove_background {{}}: ana görselin arka planını sil (dekupe)
- replace_background {{color:[r,g,b] | gradient:[[r,g,b],[r,g,b]] | prompt (İNGİLİZCE sahne) | path}}: arka planı
  KENDİSİ siler ve yerine koyar (önüne remove_background EKLEME). "gradyan/geçiş/X'ten Y'ye" istenirse gradient
  ver (iki renk), düz renk istenirse color, sahne/manzara istenirse prompt
- auto_enhance {{strength:[light|medium|strong]}}: otomatik iyileştir (ton, canlılık, netlik)
- adjust {{brightness, contrast, saturation, hue, lightness: -100..100; exposure: -3..3; vibrance: -100..100;
  warmth: -100(soğuk)..100(sıcak)}}: yalnız istenen alanları ver
- color_grade {{preset:[{grades}]}}: hazır renk tonu (bw = siyah-beyaz)
- filter {{kind:[blur|sharpen|noise|motion_blur|smart_blur|invert|grain], amount:1-100}}
- vignette {{strength:1-100}}: kenarları karart
- portrait_retouch {{intensity:[low|medium|high]}}: cilt/portre rötuşu
- remove_object {{region:[sol%,üst%,sağ%,alt%]}}: o bölgedeki nesneyi sil, boşluğu doldur
- add_text {{text, position, size:[small|medium|large|xl], color:[r,g,b] (boşsa zemine göre otomatik),
  font, effect:[shadow|stroke|none], bar:true/false, opacity:1-100}}: yazı ekle (filigran = küçük + opacity 40)
- edit_text {{find (değişecek mevcut yazı/katman adı), text, color, font, size}}: var olan yazıyı değiştir
- layer {{name, action:[hide|show|delete|opacity|rename|duplicate|to_top|to_bottom|blend], value}}
- resize {{size ya da width,height ya da scale_pct}}: belgeyi yeniden boyutlandır
- crop {{aspect:[1:1|4:5|9:16|16:9|3:2|2:3] ya da region:[sol%,üst%,sağ%,alt%]}}: kırp
- sticker {{}}: beyaz kenarlı çıkartma görünümü (önce remove_background)
- passport {{spec:[tr_50x60|eu_35x45|us_2x2]}}: vesikalık fotoğraf
- export {{format:[png|jpg|webp], name, platforms:[{social}]}}: dışa aktar (platforms = sosyal medya boyutları)
- save_psd {{name}}: katmanlı PSD kaydet
- undo {{steps}}: son işlemleri geri al

KURALLAR:
- Belge açık değilse ve istek mevcut bir görsel üzerinde çalışmayı gerektiriyorsa: dosya yolu verilmişse önce open;
  yoksa "question" alanında kullanıcıya hangi dosya olduğunu sor ve steps boş olsun.
- Sıfırdan tasarım isteğinde açık belgeye bakma, design kullan.
- YALNIZ İSTENENİ YAP: kullanıcı açıkça istemedikçe auto_enhance, adjust, color_grade, filter, vignette EKLEME.
- Yalnız görsel üretme isteği TEK adımdır: generate place=new_document (önüne new koyma; boyutu size'a yaz).
- En az adım: istenmeyeni ekleme. Sonuç PNG'si zaten otomatik dışa aktarılır, ayrıca export yazma (özel format,
  ad ya da sosyal medya boyutu istenmedikçe).
- Yazılar Türkçe ve kullanıcının verdiği gibi; generate/replace_background prompt'u İNGİLİZCE ve içinde YAZI/HARF
  istenmez (yapay zekâ yazı çizemez; yazı add_text ile eklenir).
- En fazla {max_steps} adım.

ÇIKTI yalnızca JSON:
{{"understanding": "isteği bir cümleyle", "question": "", "steps": [{{"op": "...", ...}}]}}

İSTEK: {request}"""


# Süsleme işlemleri yalnız istekte ilgili bir kelime geçiyorsa yapılır (model kendiliğinden ekliyordu).
EMBELLISH = {
    "auto_enhance": r"iyileştir|düzelt|güzelleştir|canlı|kalite|enhance|parlat",
    "adjust": r"parlak|karanl|koyu|aydınlat|kontrast|doygun|renk|sıcak|soğuk|canlı|pozlama|ışık|solgun|açık|soluk",
    "color_grade": r"ton|sinematik|cinematic|vintage|retro|siyah|beyaz|film|renk|nostalji|teal|bw|b&w",
    "filter": r"bulan|blur|net|keskin|gren|grain|noise|kumlu|ters|negatif|invert|hareket|yumuşat",
    "vignette": r"vinyet|vignette|kenar",
}
# Sıfırdan istenen bu işler hazır şablonla (design) çok daha iyi çıkıyor; planlayıcı new+generate+add_text
# ile kendisi kurmaya kalkarsa koddan tasarım adımına çevrilir.
DESIGN_KINDS = (
    ("thumbnail", r"kapa[kğ]|thumbnail|küçük resim"),
    ("invitation", r"davetiye|davet kartı"),
    ("quote", r"alıntı|söz kartı|özlü söz|quote"),
    ("sale", r"indirim|kampanya|fırsat|% ?\d+|\d+ ?%"),
    ("event", r"afiş|poster|konser|etkinlik|festival"),
    ("announcement", r"duyuru"),
    ("product", r"ürün tanıtım|tanıtım görseli|reklam görseli"),
)
AFTER_DESIGN = ("export", "save_psd", "resize", "crop")   # tasarım kendi yazılarını çizer; ardına yalnız bunlar


class OpError(Exception):
    pass


def _clamp(v, lo, hi, default):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))


def _rgb(v) -> Optional[list]:
    if isinstance(v, str) and re.fullmatch(r"#?[0-9a-fA-F]{6}", v.strip()):
        h = v.strip().lstrip("#")
        return [int(h[i:i + 2], 16) for i in (0, 2, 4)]
    if isinstance(v, (list, tuple)) and len(v) >= 3:
        try:
            return [int(_clamp(x, 0, 255, 0)) for x in v[:3]]
        except (TypeError, ValueError):
            return None
    return None


def _size(a: dict, default=None) -> Optional[tuple]:
    raw = a.get("size")
    if isinstance(raw, (list, tuple)) and len(raw) == 2:
        raw = f"{raw[0]}x{raw[1]}"
    preset = str(raw or "").strip().lower().replace(" ", "_")
    if preset in SIZE_PRESETS:
        return SIZE_PRESETS[preset]
    m = re.fullmatch(r"(\d{2,5})_*[x×*,]_*(\d{2,5})", preset)
    if m:
        return int(m.group(1)), int(m.group(2))
    w, h = a.get("width"), a.get("height")
    if w and h:
        return int(_clamp(w, 16, 8000, 1080)), int(_clamp(h, 16, 8000, 1080))
    return default


def _unique(path: str) -> str:
    base, ext = os.path.splitext(path)
    n = 2
    while os.path.exists(path):
        path = f"{base}_{n}{ext}"
        n += 1
    return path


def _gen_dims(w: int, h: int) -> tuple:
    """Belge oranında, ~640x640 piksel alanlı, 64'ün katı üretim boyutu."""
    ar = max(0.25, min(4.0, w / max(h, 1)))
    gw = math.sqrt(GEN_PIXELS * ar)
    gh = gw / ar
    snap = lambda v: int(max(256, min(1024, round(v / 64) * 64)))
    return snap(gw), snap(gh)


def _box_at(position: str, w: int, h: int, bw: float, bh: float, margin: float) -> tuple:
    """Konum kelimesi -> kutunun sol-üst köşesi."""
    p = position if position in POSITIONS else "center"
    x = {"left": margin, "right": w - margin - bw}.get(p.split("_")[-1] if "_" in p else p, (w - bw) / 2)
    y = (h - bh) / 2
    if p.startswith("top"):
        y = margin
    elif p.startswith("bottom"):
        y = h - margin - bh
    if p in ("left", "right"):
        y = (h - bh) / 2
    return x, y


class Studio:
    def __init__(self, call: Callable[[str, dict], ToolResult], chat: Optional[Callable] = None,
                 gen: Optional[Callable] = None):
        self.call = call
        self.chat = chat or (lambda m: pd._ollama_chat(m, temperature=0.2))
        self.gen = gen
        self.doc_id = None
        self.log: list = []          # kullanıcı raporu
        self.blank_doc = False       # bu çalışmada op_new ile açılmış boş belge
        self.request = ""
        self.exported: list = []

    # --- düşük seviye -----------------------------------------------------------------
    def raw(self, short: str, args: Optional[dict] = None, pin: bool = True) -> ToolResult:
        args = dict(args or {})
        if pin and self.doc_id and "document_id" not in args:
            args["document_id"] = self.doc_id
        return self.call("photoshop_" + short, args)

    def do(self, short: str, args: Optional[dict] = None, pin: bool = True) -> ToolResult:
        res = self.raw(short, args, pin)
        if not res.ok:
            err = (res.error or "")
            # Akıllı nesne / yazı katmanına piksel işlemi: rasterleştirip bir kez daha dene.
            if re.search(r"smart|raster|not directly editable|doğrudan düzenlen|text layer", err, re.I) \
                    and short not in ("rasterize_layer",):
                if self.raw("rasterize_layer").ok:
                    res = self.raw(short, args, pin)
            if not res.ok:
                dialog = self.dismiss_dialog()
                why = dialog or product_photo.json_in(res.error).get('message') or res.error or 'hata'
                raise OpError(f"{short}: {why}"[:220])
        return res

    def dismiss_dialog(self) -> str:
        """Photoshop bir hata kutusuyla kilitlendiyse kapatır ve mesajını döner (kilit açılır)."""
        msg = photoshop_dialogs.dismiss_error_dialogs()
        if msg:
            time.sleep(1)
            return f"Photoshop: {msg}"
        return ""

    def state(self) -> dict:
        res = self.raw("get_state", {}, pin=False) if not self.doc_id else self.raw("get_state", {})
        st = product_photo.json_in(res.data) if res.ok else {}
        doc = st.get("document") or {}
        if doc.get("id") and not self.doc_id:
            self.doc_id = doc["id"]
        return st

    def doc(self) -> dict:
        d = self.state().get("document") or {}
        if not d:
            raise OpError("açık belge yok")
        return d

    @staticmethod
    def _kind(layer: dict) -> str:
        k = str(layer.get("kind") or "").upper()
        if "TEXT" in k:
            return "text"
        if "SMART" in k:
            return "smart"
        if "NORMAL" in k:
            return "pixel"
        if "GROUP" in k or "SET" in k:
            return "group"
        return "adjust"

    def select_main_image(self) -> str:
        """Piksel işlemleri için ana görsel katmanı: aktif katman resimse o, değilse en alttaki resim katmanı."""
        st = self.state()
        active = st.get("activeLayer") or {}
        if self._kind(active) in ("pixel", "smart"):
            return active.get("name", "")
        layers = (st.get("document") or {}).get("layers") or []
        for layer in reversed(layers):
            if self._kind(layer) in ("pixel", "smart") and layer.get("visible", True):
                self.do("select_layer_by_name", {"name": layer["name"]})
                return layer["name"]
        raise OpError("belgede düzenlenecek resim katmanı yok")

    def select_top_image(self):
        """Ayar katmanları en üstteki resim katmanının üstüne gelsin (yazıları etkilemesin)."""
        layers = (self.state().get("document") or {}).get("layers") or []
        for layer in layers:
            if self._kind(layer) in ("pixel", "smart"):
                self.do("select_layer_by_name", {"name": layer["name"]})
                return

    def preview(self) -> Optional[str]:
        res = self.raw("get_preview", {"max_dimension_px": 512, "quality": 8})
        m = re.search(r"Görsel kaydedildi:\s*(\S+\.(?:jpg|png))", res.data or "") if res.ok else None
        return m.group(1) if m and os.path.isfile(m.group(1)) else None

    def _bottom_layer(self) -> Optional[dict]:
        layers = (self.state().get("document") or {}).get("layers") or []
        return layers[-1] if layers else None

    def _send_to_back(self):
        """Aktif katmanı en alta (kilitli Arka Plan varsa onun hemen üstüne) indirir."""
        bottom = self._bottom_layer()
        active = (self.state().get("activeLayer") or {}).get("name")
        if not bottom or bottom.get("name") == active:
            return
        # move_layer_to_bottom "taşındı" deyip hiçbir şey yapmıyor (2026-11-09 canlı); alttaki katmana göre taşınır.
        locked_bg = re.fullmatch(r"(Background|Arka Plan)", bottom.get("name", ""), re.I)
        self.do("move_layer_to_position", {"targetLayerName": bottom["name"],
                                           "position": "ABOVE" if locked_bg else "BELOW"})

    def _layer_bounds(self) -> Optional[list]:
        b = (self.state().get("activeLayer") or {}).get("bounds") or {}
        if all(k in b for k in ("left", "top", "right", "bottom")):
            return [float(b[k]) for k in ("left", "top", "right", "bottom")]
        return None

    def place(self, path: str, box: list, shadow: bool = False):
        """Görseli kutuya sığdırır (oran korunur) ve ortalar."""
        l, t, r, b = box
        res = self.do("place_image", {"filePath": path, "x": int(l), "y": int(t)})
        bounds = pd._bounds(res.data) or self._layer_bounds() or pd._image_box(path, l, t)
        if not bounds:
            raise OpError("yerleştirilen görselin boyutu okunamadı")
        bl, bt, br, bb = bounds
        scale = min((r - l) / max(br - bl, 1), (b - t) / max(bb - bt, 1)) * 100
        if abs(scale - 100) > 1:
            self.do("scale_layer", {"scalePercent": round(scale, 2), "centerAnchor": True})
        dx, dy = (l + r) / 2 - (bl + br) / 2, (t + b) / 2 - (bt + bb) / 2
        if abs(dx) > 1 or abs(dy) > 1:
            self.do("move_layer", {"deltaX": round(dx), "deltaY": round(dy)})
        if shadow:
            self.raw("apply_layer_style", {"style": "drop_shadow", "opacity": 50, "size": 30, "distance": 14,
                                           "angle": 100})

    def generate_file(self, prompt: str, w: int, h: int, cutout: bool) -> str:
        prompt = " ".join(str(prompt or "").split())[:400]
        if not prompt:
            raise OpError("üretim için tarif yok")
        if cutout:
            prompt += ", single subject, centered, full object visible, isolated on plain pure white background, studio lighting"
        else:
            prompt += ", high quality, detailed, professional photography"
        gen = self.gen
        if gen is None:
            from core import image_gen
            if image_gen.resolve_config() == (None, None):
                raise OpError("yerel görsel üretimi kurulu değil (sd-cli bulunamadı)")
            gen = image_gen.generate
        gw, gh = _gen_dims(w, h) if not cutout else (640, 640)
        res = str(gen(prompt, gw, gh, out_dir=GEN_DIR, notify=False))
        m = re.search(r"Görsel üretildi:\s*(.+?\.png)", res)
        if not m or not os.path.isfile(m.group(1).strip()):
            raise OpError("görsel üretilemedi: " + res[:160])
        src = os.path.abspath(m.group(1).strip())
        if not cutout:
            return src
        out = src[:-4] + "_dekupe.png"
        if not (product_photo.photoshop_cutout(src, out, self.call) or product_photo.white_cutout(src, out)):
            raise OpError("üretilen görselin arka planı silinemedi")
        if not product_photo.trim(out):
            raise OpError("dekupe sonrası nesne bulunamadı")
        return out

    # --- işlemler ----------------------------------------------------------------------
    def op_open(self, a):
        path = str(a.get("path") or "").strip().strip('"')
        if not os.path.isfile(path):
            raise OpError(f"dosya yok: {path}")
        res = self.do("open_image", {"filePath": os.path.abspath(path)}, pin=False)
        self.doc_id = product_photo.doc_id_in(res.data) or None
        self.state()
        return f"açıldı: {os.path.basename(path)}"

    def op_new(self, a):
        w, h = _size(a, (1080, 1080))
        res = self.do("create_document", {"width": w, "height": h, "resolution": 72, "colorMode": "RGB"}, pin=False)
        self.doc_id = product_photo.doc_id_in(res.data) or None
        self.state()
        self.blank_doc = True
        grad = a.get("gradient")
        if isinstance(grad, list) and len(grad) == 2 and _rgb(grad[0]) and _rgb(grad[1]):
            f, t = _rgb(grad[0]), _rgb(grad[1])
            self.do("fill_gradient", {"fromRed": f[0], "fromGreen": f[1], "fromBlue": f[2],
                                      "toRed": t[0], "toGreen": t[1], "toBlue": t[2], "direction": "top_to_bottom"})
        elif _rgb(a.get("color")):
            c = _rgb(a["color"])
            self.do("fill_layer", {"red": c[0], "green": c[1], "blue": c[2]})
        return f"yeni belge {w}x{h}"

    def op_design(self, a):
        kind = str(a.get("kind") or "product")
        w, h = _size(a, {"thumbnail": (1280, 720), "invitation": (1080, 1350),
                         "event": (1080, 1350)}.get(kind, (1080, 1080)))
        brief = str(a.get("brief") or "")
        if self.request and self.request.lower() not in brief.lower():
            brief = f"{brief} (kullanıcının isteği: {self.request})".strip()   # renk/ayrıntı planlayıcıda kayboluyordu
        args = {"brief": brief, "kind": kind, "width": w, "height": h,
                "output": _unique(os.path.join(OUT_DIR, f"tasarim_{time.strftime('%Y%m%d_%H%M%S')}.png"))}
        if a.get("photo") is False or str(a.get("photo")).lower() in ("false", "hayır", "no"):
            args["photo"] = "hayır"
        res = pd.design(args, self.call, gen=self.gen)
        if not res.ok:
            raise OpError(res.error or "tasarım çizilemedi")
        self.doc_id = None
        self.state()                       # tasarım belgesi aktif
        self.exported.append(args["output"])
        body = res.data.split("\nDosya:")[0]
        check = next((l for l in body.splitlines() if l.startswith("Kontrol")), "")
        summary = "; ".join(l for l in body.splitlines() if not l.startswith("Kontrol"))[:400]
        return "tasarım: " + summary + (f"\n   {check}" if check else "")      # kontrol sonucu kesilmesin

    def op_generate(self, a):
        place = str(a.get("place") or "layer")
        st = self.state()
        doc = st.get("document") or {}
        if place == "new_document" and doc and self.blank_doc:
            place = "background"            # "yeni belge + üret" planı: üretilen görsel o belgeyi doldurur
        if place == "new_document" or not doc:
            w, h = _size(a) or self._requested_size() or (1080, 1080)
            path = self.generate_file(a.get("prompt"), w, h, cutout=False)
            self.op_open({"path": path})
            return f"görsel üretildi ve açıldı ({os.path.basename(path)})"
        w, h = int(doc["width"]), int(doc["height"])
        if place == "background":
            self.blank_doc = False
            path = self.generate_file(a.get("prompt"), w, h, cutout=False)
            self.do("place_image", {"filePath": path, "x": 0, "y": 0})
            self.do("fit_layer_to_document", {"fillDocument": True})
            self._send_to_back()
            return "arka plan üretildi ve en alta yerleştirildi"
        cut = a.get("cutout", True) not in (False, "false", "hayır")
        path = self.generate_file(a.get("prompt"), w, h, cutout=cut)
        return self._place_scaled(path, a, w, h, shadow=cut) + " (üretildi)"

    def _requested_size(self) -> Optional[tuple]:
        """İstekte açık boyut ("1920x1080") ya da bilinen ad (story, YouTube...) geçiyorsa onu kullan."""
        m = re.search(r"(\d{3,5})\s*[x×*]\s*(\d{3,5})", self.request)
        if m:
            return int(m.group(1)), int(m.group(2))
        low = self.request.lower()
        for key, words in (("instagram_story", ("story", "hikaye", "reels")), ("youtube", ("youtube", "kapak")),
                           ("masaustu", ("masaüstü", "duvar kağıdı", "duvar kâğıdı", "wallpaper"))):
            if any(w in low for w in words):
                return SIZE_PRESETS[key]
        return None

    def _place_scaled(self, path, a, w, h, shadow=False):
        pct = _clamp(a.get("size_pct"), 5, 100, 50) / 100
        try:
            from PIL import Image
            with Image.open(path) as img:
                iw, ih = img.size
        except Exception:
            iw = ih = 1
        side = min(w, h) * pct
        k = side / max(iw, ih)
        bw, bh = iw * k, ih * k
        x, y = _box_at(str(a.get("position") or "center"), w, h, bw, bh, min(w, h) * 0.05)
        self.place(path, [x, y, x + bw, y + bh], shadow=shadow)
        return f"görsel yerleştirildi ({a.get('position') or 'center'}, %{int(pct * 100)})"

    def op_place_image(self, a):
        path = str(a.get("path") or "").strip().strip('"')
        if not os.path.isfile(path):
            raise OpError(f"dosya yok: {path}")
        doc = self.doc()
        if a.get("cutout") in (True, "true", "evet"):
            out = _unique(os.path.join(GEN_DIR, os.path.splitext(os.path.basename(path))[0] + "_dekupe.png"))
            os.makedirs(GEN_DIR, exist_ok=True)
            if not (product_photo.photoshop_cutout(os.path.abspath(path), out, self.call)
                    or product_photo.white_cutout(path, out)):
                raise OpError("arka planı silinemedi")
            product_photo.trim(out)
            self.state()
            path = out
        return self._place_scaled(os.path.abspath(path), a, int(doc["width"]), int(doc["height"]),
                                  shadow=bool(a.get("cutout")))

    def op_remove_background(self, a):
        self.select_main_image()
        res = self.raw("recipe_remove_background", {"feather_px": 1})
        if not res.ok:
            # İlk kullanımda model yüklenirken zaman aşımı olabilir; ya biter ya bir hata kutusu açılır.
            deadline = time.time() + product_photo.RECIPE_WAIT_SEC
            while True:
                dialog = self.dismiss_dialog()
                if dialog:
                    raise OpError(dialog + " (arka plan zaten silinmiş olabilir)")
                if self.raw("get_state", {}).ok:
                    break
                if time.time() > deadline:
                    raise OpError("arka plan silme yanıt vermedi (Photoshop'ta bir pencere seçim bekliyor olabilir)")
                time.sleep(3)
        return "arka plan silindi"

    def op_replace_background(self, a):
        try:
            self.op_remove_background({})
        except OpError as e:
            if "bulunamad" not in str(e) and "not found" not in str(e).lower():
                raise
            self.log.append("   (arka plan zaten silinmişti, yalnız yenisi kondu)")
        doc = self.doc()
        w, h = int(doc["width"]), int(doc["height"])
        if a.get("prompt"):
            path = self.generate_file(a["prompt"], w, h, cutout=False)
            self.do("place_image", {"filePath": path, "x": 0, "y": 0})
            self.do("fit_layer_to_document", {"fillDocument": True})
            what = "üretilen sahne"
        elif a.get("path") and os.path.isfile(str(a["path"])):
            self.do("place_image", {"filePath": os.path.abspath(str(a["path"])), "x": 0, "y": 0})
            self.do("fit_layer_to_document", {"fillDocument": True})
            what = os.path.basename(str(a["path"]))
        else:
            self.do("create_layer", {"name": "yeni arka plan"})
            grad = a.get("gradient")
            color = _rgb(a.get("color"))
            if not grad and color and re.search(r"gradyan|geçiş|gradient|['’]?(?:den|dan|ten|tan) .+['’]?(?:ye|ya|e|a)",
                                                 self.request, re.I):
                # Model gradyanı tek renge indirgeyebiliyor: açık tonundan verilen renge geçiş.
                grad = [[min(255, int(c + (255 - c) * 0.55)) for c in color], color]
            if isinstance(grad, list) and len(grad) == 2 and _rgb(grad[0]) and _rgb(grad[1]):
                f, t = _rgb(grad[0]), _rgb(grad[1])
                self.do("fill_gradient", {"fromRed": f[0], "fromGreen": f[1], "fromBlue": f[2],
                                          "toRed": t[0], "toGreen": t[1], "toBlue": t[2], "direction": "top_to_bottom"})
                what = "gradyan"
            else:
                c = _rgb(a.get("color")) or [255, 255, 255]
                self.do("fill_layer", {"red": c[0], "green": c[1], "blue": c[2]})
                what = f"renk {c}"
        self._send_to_back()
        return f"arka plan değiştirildi: {what}"

    def op_auto_enhance(self, a):
        strength = str(a.get("strength") or "medium")
        k = {"light": 0.6, "medium": 1.0, "strong": 1.5}.get(strength, 1.0)
        self.select_main_image()
        self.do("auto_levels")
        self.do("apply_sharpen", {"amount": int(35 * k), "radius": 0.8, "threshold": 4})
        self.select_top_image()
        self.do("adjust_vibrance", {"vibrance": int(25 * k), "saturation": int(5 * k)})
        return f"otomatik iyileştirme ({strength}): ton, netlik, canlılık"

    def op_adjust(self, a):
        done = []
        self.select_main_image()
        b, c = _clamp(a.get("brightness"), -100, 100, 0), _clamp(a.get("contrast"), -100, 100, 0)
        if b or c:
            self.do("adjust_brightness_contrast", {"brightness": int(b), "contrast": int(c)})
            done.append(f"parlaklık {int(b)} kontrast {int(c)}")
        hue, sat, light = (_clamp(a.get(k), -100 if k != "hue" else -180, 100 if k != "hue" else 180, 0)
                           for k in ("hue", "saturation", "lightness"))
        if hue or sat or light:
            self.do("adjust_hue_saturation", {"hue": int(hue), "saturation": int(sat), "lightness": int(light)})
            done.append(f"ton {int(hue)} doygunluk {int(sat)} açıklık {int(light)}")
        self.select_top_image()
        exp = _clamp(a.get("exposure"), -3, 3, 0)
        if exp:
            self.do("adjust_exposure", {"exposure": exp})
            done.append(f"pozlama {exp:+.1f}")
        vib = _clamp(a.get("vibrance"), -100, 100, 0)
        if vib:
            self.do("adjust_vibrance", {"vibrance": int(vib), "saturation": 0})
            done.append(f"canlılık {int(vib)}")
        warm = _clamp(a.get("warmth"), -100, 100, 0)
        if warm:
            color = {"red": 236, "green": 138, "blue": 0} if warm > 0 else {"red": 0, "green": 109, "blue": 255}
            self.do("apply_photo_filter", dict(color, density=int(abs(warm) * 0.45), preserve_luminosity=True))
            done.append("sıcaklık " + ("artırıldı" if warm > 0 else "soğutuldu"))
        if not done:
            raise OpError("ayar değeri verilmedi")
        return "ayar: " + ", ".join(done)

    def op_color_grade(self, a):
        preset = str(a.get("preset") or "cinematic")
        preset = preset if preset in GRADES else "cinematic"
        self.select_top_image()
        self.do("recipe_apply_color_grade", {"preset": preset})
        return f"renk tonu: {preset}"

    def op_filter(self, a):
        kind = str(a.get("kind") or "sharpen")
        amt = _clamp(a.get("amount"), 1, 100, 40)
        self.select_main_image()
        if kind == "blur":
            self.do("apply_gaussian_blur", {"radius": round(0.5 + amt * 0.25, 1)})
        elif kind == "motion_blur":
            self.do("apply_motion_blur", {"angle": 0, "radius": int(5 + amt * 0.6)})
        elif kind == "smart_blur":
            self.do("apply_smart_blur", {"radius": round(1 + amt * 0.1, 1), "threshold": 25, "quality": "HIGH"})
        elif kind in ("noise", "grain"):
            self.do("apply_noise", {"amount": round(1 + amt * 0.15, 1), "distribution": "GAUSSIAN",
                                    "monochromatic": True})
        elif kind == "invert":
            self.do("invert")
        else:
            kind = "sharpen"
            self.do("apply_sharpen", {"amount": int(30 + amt * 1.5), "radius": 1.2, "threshold": 2})
        return f"filtre: {kind}"

    def op_vignette(self, a):
        doc = self.doc()
        w, h = int(doc["width"]), int(doc["height"])
        strength = _clamp(a.get("strength"), 1, 100, 50)
        self.select_top_image()
        self.do("create_layer", {"name": "vinyet"})
        self.do("fill_layer", {"red": 0, "green": 0, "blue": 0})
        inset = 0.06 + 0.06 * (1 - strength / 100)
        self.do("select_ellipse", {"left": int(-w * inset), "top": int(-h * inset),
                                   "right": int(w * (1 + inset)), "bottom": int(h * (1 + inset))})
        self.do("feather_selection", {"pixels": int(min(w, h) * 0.18)})
        self.do("invert_selection")
        self.do("create_layer_mask")
        self.do("deselect")
        self.do("set_layer_opacity", {"opacity": int(25 + strength * 0.55)})
        return f"vinyet ({int(strength)})"

    def op_portrait_retouch(self, a):
        intensity = str(a.get("intensity") or "medium")
        self.select_main_image()
        self.do("recipe_enhance_portrait", {"intensity": intensity if intensity in ("low", "medium", "high") else "medium"})
        return f"portre rötuşu ({intensity})"

    def op_remove_object(self, a):
        doc = self.doc()
        w, h = int(doc["width"]), int(doc["height"])
        region = a.get("region")
        if not (isinstance(region, list) and len(region) == 4):
            raise OpError("silinecek bölge verilmedi")
        l, t, r, b = (_clamp(v, 0, 100, 0) for v in region)
        if r <= l or b <= t:
            raise OpError("bölge geçersiz")
        self.select_main_image()
        self.do("select_rectangle", {"left": int(w * l / 100), "top": int(h * t / 100),
                                     "right": int(w * r / 100), "bottom": int(h * b / 100)})
        try:
            self.do("recipe_remove_distraction", {"feather_px": 4, "use_generative": False})
        finally:
            self.raw("deselect")
        return "nesne silindi, boşluk dolduruldu"

    def _text_color_for(self, box, w, h, given=None) -> tuple:
        """Önizlemede yazının altına düşecek bölgeye göre (renk, gölge gerekir mi). Renk verildiyse korunur,
        yalnız zeminle zıtlığı zayıfsa ya da zemin karışıksa gölge istenir."""
        path = self.preview()
        if not path:
            return given or [255, 255, 255], True
        try:
            from PIL import Image, ImageStat
            with Image.open(path) as img:
                sx, sy = img.size[0] / w, img.size[1] / h
                l, t, r, b = box
                crop = img.convert("L").crop((max(0, int(l * sx)), max(0, int(t * sy)),
                                              min(img.size[0], int(r * sx) + 1), min(img.size[1], int(b * sy) + 1)))
                stat = ImageStat.Stat(crop)
                mean, std = stat.mean[0], stat.stddev[0]
        except Exception:
            return [255, 255, 255], True
        if given:
            lum = 0.299 * given[0] + 0.587 * given[1] + 0.114 * given[2]
            return given, std > 30 or abs(lum - mean) < 110
        color = [20, 20, 28] if mean > 150 else [255, 255, 255]
        return color, std > 30 or 95 < mean < 170

    def op_add_text(self, a):
        text = pd.clean_text(a.get("text"))[:300]
        if not text:
            raise OpError("yazı boş")
        doc = self.doc()
        w, h = int(doc["width"]), int(doc["height"])
        m = min(w, h)
        size = {"small": 0.035, "medium": 0.06, "large": 0.09, "xl": 0.13}.get(str(a.get("size") or "medium"))
        size = m * size if size else _clamp(a.get("size"), 8, 600, m * 0.06)
        font = pd._font(a.get("font")) if a.get("font") else "Segoe UI Bold"
        position = str(a.get("position") or "bottom")
        position = position if position in POSITIONS else "bottom"
        margin = m * 0.06
        avail = w - 2 * margin
        size = pd.fit_size(text, size, font, avail)
        tw = pd.text_width(text, size, font)
        align = "LEFT" if position.endswith("left") or position == "left" else (
            "RIGHT" if position.endswith("right") or position == "right" else "CENTER")
        x = {"LEFT": margin, "RIGHT": w - margin, "CENTER": w / 2}[align]
        if position.startswith("top"):
            baseline = margin + size * 0.8
        elif position.startswith("bottom"):
            baseline = h - margin - size * 0.25
        else:
            baseline = h / 2 + size * 0.35
        left = {"LEFT": x, "RIGHT": x - tw, "CENTER": x - tw / 2}[align]
        box = [left, baseline - size * 0.8, left + tw, baseline + size * 0.2]
        color, auto_shadow = self._text_color_for(box, w, h, _rgb(a.get("color")))
        if a.get("bar") in (True, "true", "evet"):
            pad = size * 0.45
            self.do("create_layer", {"name": "yazı bandı"})
            self.do("select_rectangle", {"left": 0, "top": int(box[1] - pad), "right": w, "bottom": int(box[3] + pad)})
            dark = sum(color) > 380
            self.do("fill_layer", {"red": 0 if dark else 255, "green": 0 if dark else 255, "blue": 0 if dark else 255})
            self.do("deselect")
            self.do("set_layer_opacity", {"opacity": 55})
        self.do("create_text_layer", {"text": text, "x": int(x), "y": int(baseline), "fontSize": int(size),
                                      "fontName": font, "alignment": align,
                                      "red": color[0], "green": color[1], "blue": color[2]})
        effect = str(a.get("effect") or ("shadow" if auto_shadow else "none"))
        if effect == "shadow":
            self.raw("apply_layer_style", {"style": "drop_shadow", "opacity": 60, "size": max(4, int(size * 0.12)),
                                           "distance": max(2, int(size * 0.06)), "angle": 120})
        elif effect == "stroke":
            sc = [0, 0, 0] if sum(color) > 380 else [255, 255, 255]
            self.raw("apply_layer_style", {"style": "stroke", "red": sc[0], "green": sc[1], "blue": sc[2],
                                           "opacity": 100, "size": max(2, int(size * 0.06))})
        if a.get("opacity") is not None:
            self.do("set_layer_opacity", {"opacity": int(_clamp(a.get("opacity"), 1, 100, 100))})
        return f"yazı eklendi: \"{text[:40]}\" ({position}, {int(size)}pt, renk {color})"

    def _find_text_layer(self, find: str) -> str:
        layers = (self.state().get("document") or {}).get("layers") or []
        texts = [l["name"] for l in layers if self._kind(l) == "text"]
        if not texts:
            raise OpError("belgede yazı katmanı yok")
        f = (find or "").strip().lower()
        for name in texts:
            if f and (f == name.lower() or f in name.lower() or name.lower() in f):
                return name
        if len(texts) == 1 or not f:
            return texts[0]
        raise OpError(f"'{find}' yazısı bulunamadı; yazı katmanları: {', '.join(texts[:8])}")

    def op_edit_text(self, a):
        name = self._find_text_layer(str(a.get("find") or ""))
        self.do("select_layer_by_name", {"name": name})
        done = []
        if a.get("text"):
            self.do("update_text_content", {"text": pd.clean_text(a["text"])[:300]})
            done.append("metin")
        style = {}
        if a.get("font"):
            style["fontName"] = pd._font(a["font"])
        if a.get("size"):
            size = _clamp(a.get("size"), 6, 600, 0)
            if size:
                style["fontSize"] = int(size)
        color = _rgb(a.get("color"))
        if color:
            style.update(red=color[0], green=color[1], blue=color[2])
        if style:
            self.do("set_text_style", style)
            done.append("stil")
        if not done:
            raise OpError("ne değişeceği verilmedi")
        return f"yazı düzenlendi ({name}): {', '.join(done)}"

    def op_layer(self, a):
        action = str(a.get("action") or "")
        name = str(a.get("name") or "").strip()
        if name:
            layers = (self.state().get("document") or {}).get("layers") or []
            match = next((l["name"] for l in layers if l["name"].lower() == name.lower()), None) or \
                next((l["name"] for l in layers if name.lower() in l["name"].lower()), None)
            if not match:
                raise OpError(f"'{name}' katmanı yok")
            self.do("select_layer_by_name", {"name": match})
            name = match
        value = a.get("value")
        if action in ("hide", "show"):
            self.do("set_layer_visibility", {"visible": action == "show"})
        elif action == "delete":
            self.do("delete_layer")
        elif action == "opacity":
            self.do("set_layer_opacity", {"opacity": int(_clamp(value, 0, 100, 100))})
        elif action == "rename":
            self.do("rename_layer", {"name": str(value or "katman")})
        elif action == "duplicate":
            self.do("duplicate_layer", {})
        elif action == "to_top":
            self.do("move_layer_to_top")
        elif action == "to_bottom":
            self._send_to_back()
        elif action == "blend":
            self.do("set_layer_blend_mode", {"blendMode": str(value or "NORMAL").upper()})
        else:
            raise OpError(f"bilinmeyen katman işlemi: {action}")
        return f"katman {name or 'aktif'}: {action}"

    def op_resize(self, a):
        doc = self.doc()
        w, h = int(doc["width"]), int(doc["height"])
        target = _size(a)
        if a.get("scale_pct"):
            k = _clamp(a["scale_pct"], 1, 800, 100) / 100
            target = (int(w * k), int(h * k))
        elif not target and (a.get("width") or a.get("height")):
            if a.get("width"):
                nw = int(_clamp(a["width"], 16, 8000, w))
                target = (nw, int(h * nw / w))
            else:
                nh = int(_clamp(a["height"], 16, 8000, h))
                target = (int(w * nh / h), nh)
        if not target:
            raise OpError("hedef boyut yok")
        tw, th = target
        if abs(tw / th - w / h) > 0.01:
            # Oran değişiyorsa sündürme yerine ortadan kırpıp ölçekle.
            self.op_crop({"aspect": f"{tw}:{th}"})
        self.do("resize_image", {"width": tw, "height": th})
        ar = tw / th
        src_w = h * ar if w / h > ar else w          # kırpmadan sonra kalan kaynak genişliği
        note = " (kaynak küçüktü, 2 kattan fazla büyütüldü: bulanık olabilir)" if tw / max(src_w, 1) > 2 else ""
        return f"boyut {w}x{h} -> {tw}x{th}{note}"

    def op_crop(self, a):
        doc = self.doc()
        w, h = int(doc["width"]), int(doc["height"])
        region = a.get("region")
        if isinstance(region, list) and len(region) == 4:
            l, t, r, b = (_clamp(v, 0, 100, 0) for v in region)
            box = [w * l / 100, h * t / 100, w * r / 100, h * b / 100]
        else:
            m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*", str(a.get("aspect") or "1:1"))
            if not m:
                raise OpError("oran anlaşılamadı")
            ar = float(m.group(1)) / float(m.group(2))
            if w / h > ar:
                nw = h * ar
                box = [(w - nw) / 2, 0, (w + nw) / 2, h]
            else:
                nh = w / ar
                box = [0, (h - nh) / 2, w, (h + nh) / 2]
        box = [int(round(v)) for v in box]
        if box[2] - box[0] < 8 or box[3] - box[1] < 8:
            raise OpError("kırpma alanı çok küçük")
        if box != [0, 0, w, h]:
            self.do("crop_document", dict(zip(("left", "top", "right", "bottom"), box)))
        return f"kırpıldı: {box[2] - box[0]}x{box[3] - box[1]}"

    def op_sticker(self, a):
        self.select_main_image()
        self.do("recipe_sticker_outline", {"stroke_width": 14, "shadow": True})
        return "çıkartma kenarı eklendi"

    def op_passport(self, a):
        spec = str(a.get("spec") or "tr_50x60")
        self.select_main_image()
        res = self.do("recipe_passport_photo", {"spec": spec if spec in ("tr_50x60", "eu_35x45", "us_2x2") else "tr_50x60"})
        return "vesikalık: " + (product_photo.json_in(res.data).get("summary") or "hazır")[:200]

    def _out_path(self, name, ext):
        name = re.sub(r"[^\w\-]+", "_", str(name or "").strip())[:60] or f"studio_{time.strftime('%Y%m%d_%H%M%S')}"
        return _unique(os.path.join(OUT_DIR, f"{name}.{ext}"))

    def op_export(self, a):
        platforms = [p for p in (a.get("platforms") or []) if p in SOCIAL]
        if platforms:
            res = self.do("recipe_export_social_variants", {"platforms": platforms, "quality": 10})
            data = product_photo.json_in(res.data)
            files = re.findall(r"[A-Za-z]:\\[^\"\n]+?\.(?:jpg|jpeg|png)", json.dumps(data) .replace("\\\\", "\\"))
            self.exported += files
            return f"sosyal medya boyutları: {', '.join(platforms)}"
        fmt = str(a.get("format") or "png").lower()
        fmt = {"jpeg": "jpg"}.get(fmt, fmt)
        fmt = fmt if fmt in ("png", "jpg", "webp") else "png"
        path = self._out_path(a.get("name"), fmt)
        self.do("export_as", {"path": path, "format": {"jpg": "JPEG"}.get(fmt, fmt.upper()), "quality": 90})
        self.exported.append(path)
        return f"dışa aktarıldı: {path}"

    def op_save_psd(self, a):
        path = self._out_path(a.get("name"), "psd")
        self.do("save_document", {"path": path, "format": "PSD"})
        self.exported.append(path)
        return f"PSD kaydedildi: {path}"

    def op_undo(self, a):
        steps = int(_clamp(a.get("steps"), 1, 50, 1))
        self.do("undo", {"steps": steps})
        return f"{steps} adım geri alındı"

    OPS = ("open", "new", "design", "generate", "place_image", "remove_background", "replace_background",
           "auto_enhance", "adjust", "color_grade", "filter", "vignette", "portrait_retouch", "remove_object",
           "add_text", "edit_text", "layer", "resize", "crop", "sticker", "passport", "export", "save_psd", "undo")
    _ALIASES = {"black_white": ("color_grade", {"preset": "bw"}), "bw": ("color_grade", {"preset": "bw"}),
                "enhance": ("auto_enhance", {}), "text": ("add_text", {}), "watermark": ("add_text", {"size": "small", "opacity": 40, "position": "bottom_right"}),
                "background": ("replace_background", {}), "cutout": ("remove_background", {}),
                "generate_image": ("generate", {}), "open_image": ("open", {}), "new_document": ("new", {}),
                "save": ("save_psd", {}), "blur": ("filter", {"kind": "blur"}), "sharpen": ("filter", {"kind": "sharpen"})}

    # --- planlama + yürütme ------------------------------------------------------------
    def describe_state(self) -> str:
        st = self.state()
        doc = st.get("document") or {}
        if not doc:
            return "Açık belge YOK."
        layers = doc.get("layers") or []
        names = ", ".join(f"{l.get('name')} ({self._kind(l)})" for l in layers[:12])
        active = (st.get("activeLayer") or {}).get("name", "-")
        more = f" (+{len(layers) - 12})" if len(layers) > 12 else ""
        return (f"Açık belge: {doc.get('name')} {doc.get('width')}x{doc.get('height')} px, "
                f"{st.get('openDocumentCount', 1)} belge açık. Katmanlar (üstten alta): {names}{more}. Aktif: {active}.")

    def plan(self, request: str) -> dict:
        prompt = PLANNER_PROMPT.format(state=self.describe_state(), presets="|".join(list(SIZE_PRESETS)[:12]),
                                       positions="|".join(POSITIONS), grades="|".join(GRADES),
                                       social="|".join(SOCIAL), max_steps=MAX_STEPS, request=request)
        messages = [{"role": "user", "content": prompt}]
        raw = self.chat(messages)
        try:
            plan = pd._extract_json(raw)
        except ValueError:
            messages += [{"role": "assistant", "content": raw},
                         {"role": "user", "content": "Bu geçerli JSON değildi. SADECE istenen JSON nesnesini yaz."}]
            plan = pd._extract_json(self.chat(messages))
        return plan if isinstance(plan, dict) else {}

    def normalize_steps(self, steps) -> list:
        out, dropped = [], []
        request = self.request.lower()
        for s in steps if isinstance(steps, list) else []:
            if not isinstance(s, dict):
                continue
            op = str(s.get("op") or "").strip().lower()
            args = {k: v for k, v in s.items() if k != "op"}
            if op in self._ALIASES:
                op, extra = self._ALIASES[op]
                args = dict(extra, **args)
            if op not in self.OPS:
                continue
            if op in EMBELLISH and not re.search(EMBELLISH[op], request):
                dropped.append(op)
                continue
            if any(o == "design" for o, _ in out) and op not in AFTER_DESIGN:
                dropped.append(op)
                continue
            if op == "replace_background" and out and out[-1][0] == "remove_background":
                out.pop()                       # replace zaten siler; ikinci silme belgeyi bozuyordu
            out.append((op, args))
        if dropped:
            self.log.append("   (istenmediği için atlandı: " + ", ".join(dict.fromkeys(dropped)) + ")")
        out = self._route_design(out, request)
        return out[:MAX_STEPS]

    def _route_design(self, steps: list, request: str) -> list:
        """Sıfırdan (new/generate ile başlayan) bir kapak/davetiye/afiş planını tek tasarım adımına çevirir."""
        if not steps or any(op == "design" for op, _ in steps) or steps[0][0] not in ("new", "generate"):
            return steps
        kind = next((k for k, pat in DESIGN_KINDS if re.search(pat, request)), None)
        if not kind:
            return steps
        args = {"brief": self.request, "kind": kind}
        size = next((a.get("size") or (f"{a['width']}x{a['height']}" if a.get("width") and a.get("height") else None)
                     for op, a in steps if op == "new"), None)
        if size:
            args["size"] = size
        self.log.append(f"   (sıfırdan {kind} isteği hazır tasarım şablonuna yönlendirildi)")
        return [("design", args)] + [(op, a) for op, a in steps if op in ("export", "save_psd")]

    def run(self, request: str, file: str = "", output: str = "") -> ToolResult:
        request = " ".join(str(request or "").split())
        if not request:
            return ToolResult(False, error="istek boş: Photoshop'ta ne yapılacağını yaz")
        if file:
            request += f" (dosya: {file})"
        self.request = request
        try:
            plan = self.plan(request)
        except Exception as e:
            return ToolResult(False, error=f"plan çıkarılamadı: {e}")
        self.last_plan = plan
        question = str(plan.get("question") or "").strip()
        steps = self.normalize_steps(plan.get("steps"))
        if file and os.path.isfile(file) and not any(op in ("open", "design", "new") for op, _ in steps):
            steps.insert(0, ("open", {"path": file}))
        if not steps:
            return ToolResult(True, data=f"Soru: {question}" if question else
                              "Bu isteği hazır işlemlerle planlayamadım; photoshop_find ile uygun aracı ara.")
        self.log.append(f"Anlaşılan: {plan.get('understanding') or request}")
        failed = 0
        for i, (op, args) in enumerate(steps, 1):
            try:
                msg = getattr(self, "op_" + op)(args)
                self.log.append(f"{i}. ✓ {msg}")
            except OpError as e:
                failed += 1
                self.log.append(f"{i}. ✗ {op}: {e}")
                if op in ("open", "new") or (op == "design"):
                    break               # belge yoksa kalan adımlar boşa gider
            except Exception as e:  # beklenmeyen hata da raporlanır, plan sürer
                failed += 1
                self.log.append(f"{i}. ✗ {op}: {type(e).__name__}: {e}"[:220])
        final = self.finish(output)
        report = "\n".join(self.log + final)
        if failed == len(steps):
            return ToolResult(False, error=report)
        return ToolResult(True, data=report)

    def finish(self, output: str) -> list:
        """Sonuç dosyası + önizleme. Tasarım zaten dışa aktardıysa ikinci kez yazılmaz."""
        lines = []
        st = self.state()
        if not st.get("document"):
            return lines
        if not self.exported or output:
            path = output.strip() if output else self._out_path("", "png")
            if output and not os.path.isabs(path):
                path = os.path.join(OUT_DIR, path)
            path = _unique(path)
            res = self.raw("export_as", {"path": path, "format": "JPEG" if path.lower().endswith((".jpg", ".jpeg")) else "PNG",
                                         "quality": 90})
            if res.ok:
                self.exported.append(path)
        if self.exported:
            shown = [self.exported[-1]] if output else self.exported[-4:]     # istenen ad varsa yalnız o
            lines.append("Dosya: " + ", ".join(shown))
            lines.append("Sonuç dosyası KAYDEDİLDİ; ayrıca export/save gerekmez. Kullanıcıya bu yolu ver.")
        lines.append("Belge Photoshop'ta açık; geri almak için photoshop_undo.")
        return lines


def agent_tool(call: Callable[[str, dict], ToolResult]) -> Tool:
    return Tool("photoshop_studio",
                "Photoshop'ta HER İŞ için önce bunu kullan: fotoğraf düzeltme/iyileştirme, renk/filtre, arka plan "
                "silme/değiştirme, yapay zekâyla görsel üretip koyma, yazı ekleme/değiştirme, boyut/kırpma, "
                "sıfırdan tasarım (tanıtım, afiş, davetiye, YouTube kapağı...), dışa aktarma. İsteği kullanıcının "
                "sözleriyle ve tüm ayrıntılarıyla yaz; planı kendisi yapar. İşi ADIMLARA BÖLME: tek çağrı tüm işi "
                "(belge, yazı, dışa aktarma dahil) yapar",
                {"request": "kullanıcının mesajını AYNEN kopyala (yeniden yazma, parçalama)",
                 "file": "üzerinde çalışılacak görsel dosyasının yolu (varsa)",
                 "output": "sonuç dosyası adı/yolu (boşsa agent_workspace/photoshop)"},
                lambda a: run_for_agent(call, a),
                REVERSIBLE)


def run_for_agent(call: Callable[[str, dict], ToolResult], a: dict, studio_cls=None) -> ToolResult:
    """Ajanın çağrısı. Ajan modeli isteği parçalayıp yeniden yazınca amaç kayboluyordu
    ("alıntı kartı" -> "mavi belge aç" + "metin ekle" = düz, kötü sonuç). Bu yüzden:
    - planlayıcı kullanıcının ASIL mesajını görür, ajanın yazdığı yalnız açıklama olur;
    - aynı turda iş bir kez başarıyla bitince yeni çağrılar işi baştan kurmaz, sonucu hatırlatır."""
    from core.agent import turn
    agent_req = " ".join(str(a.get("request") or "").split())
    user = " ".join(turn.user_message().split())
    done = turn.note("photoshop_studio_done")
    if done:
        return ToolResult(True, data=f"Bu mesajdaki Photoshop işi bu turda ZATEN tamamlandı.\n{done}\n"
                                     "photoshop_studio'yu tekrar çağırma; kullanıcıya dosya yolunu bildir.")
    request = agent_req
    if user and user.lower() not in agent_req.lower():
        request = f"{user}" + (f" (asistanın notu: {agent_req})" if agent_req else "")
    res = (studio_cls or Studio)(call).run(request, str(a.get("file") or "").strip(), str(a.get("output") or ""))
    if user and res.ok and "\nDosya:" in str(res.data):
        turn.note("photoshop_studio_done", "Dosya:" + str(res.data).split("\nDosya:", 1)[1].split("\n")[0])
    return res
