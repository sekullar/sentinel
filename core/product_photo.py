"""
Sentinel - tasarım için ürün fotoğrafı (core/product_photo.py)

Akış: içerikteki İngilizce tarif -> yerel görsel üretimi (sd-cli, beyaz fon stüdyo çekimi)
-> arka plan silme (Photoshop "Remove Background", olmazsa beyaz fonu kenarlardan silen yedek)
-> şeffaf kenarlar kırpılmış PNG. Tasarım şablonu bu PNG'yi "hero" kutusuna yerleştirir.

Kullanıcı kendi ürün fotoğrafını verirse üretim atlanır, yalnızca dekupe edilir.
"""
import json
import os
import re
import time
from typing import Callable, Optional

from core.agent.tools import ToolResult

STYLE = ("professional studio product photo of {subject}, single product, centered, full product visible, "
         "isolated on plain pure white background, soft studio lighting, high detail, no text, no logo")
GEN_SIZE = 640          # 8 GB kartta Photoshop/DaVinci açıkken 768 VRAM'e sığmıyor
RECIPE_WAIT_SEC = 120   # ilk "Remove Background" modeli yüklerken MCP zaman aşımına düşebiliyor


def json_in(text) -> dict:
    """MCP metin yanıtının içindeki ilk JSON nesnesi ('Result: {...}' gibi) ya da {}."""
    if isinstance(text, dict):
        return text
    s = str(text or "")
    dec = json.JSONDecoder()
    for m in re.finditer(r"\{", s):
        try:
            obj, _ = dec.raw_decode(s[m.start():])
        except ValueError:
            continue
        if isinstance(obj, dict):
            return obj
    return {}


def doc_id_in(text):
    """Belge kimliği: yanıt {"id": ..} ya da {"document": {"id": ..}} biçiminde gelebiliyor."""
    obj = json_in(text)
    return obj.get("id") or (obj.get("document") or {}).get("id")


def generate(subject: str, out_dir: str, gen: Optional[Callable] = None) -> tuple:
    """(yol, not). gen(prompt, w, h, out_dir=, notify=) -> image_gen.generate ile aynı imza."""
    subject = " ".join(str(subject or "").split())[:200]
    if not subject:
        return None, "ürün tarifi yok, fotoğraf üretilmedi"
    if gen is None:
        from core import image_gen
        if image_gen.resolve_config() == (None, None):
            return None, "görsel üretimi kurulu değil (sd-cli bulunamadı)"
        gen = image_gen.generate
    res = str(gen(STYLE.format(subject=subject), GEN_SIZE, GEN_SIZE, out_dir=out_dir, notify=False))
    m = re.search(r"Görsel üretildi:\s*(.+?\.png)", res)
    if not m or not os.path.isfile(m.group(1).strip()):
        return None, "fotoğraf üretilemedi: " + res[:160]
    return os.path.abspath(m.group(1).strip()), ""


def _wait_photoshop(call: Callable, seconds: float) -> bool:
    from core import photoshop_dialogs
    deadline = time.time() + seconds
    while time.time() < deadline:
        if photoshop_dialogs.dismiss_error_dialogs():
            time.sleep(1)
            return False            # hata kutusu kapatıldı: işlem başarısız ama Photoshop kilitte kalmaz
        if call("photoshop_get_state", {}).ok:
            return True
        time.sleep(3)
    return False


def photoshop_cutout(src: str, out: str, call: Callable[[str, dict], ToolResult]) -> bool:
    """Photoshop'un yapay zekâlı arka plan silmesi. Belge açılıp kapatılır; başarıda True."""
    r = call("photoshop_open_image", {"filePath": src})
    doc_id = doc_id_in(r.data) if r.ok else None
    if not doc_id:
        return False
    try:
        r = call("photoshop_recipe_remove_background", {"document_id": doc_id})
        if not r.ok and not _wait_photoshop(call, RECIPE_WAIT_SEC):
            return False        # Photoshop meşgul kaldı; belgeyi de kapatamayız
        r = call("photoshop_export_as", {"document_id": doc_id, "path": out, "format": "PNG"})
        return r.ok and os.path.isfile(out)
    finally:
        call("photoshop_close_document", {"document_id": doc_id, "save": False})


def white_cutout(src: str, out: str, tolerance: int = 18) -> bool:
    """Yedek: kenarlara bağlı beyaza yakın pikselleri saydamlaştırır (beyaz fon stüdyo çekimi için yeterli)."""
    try:
        from PIL import Image, ImageDraw, ImageFilter
    except ImportError:
        return False
    img = Image.open(src).convert("RGB")
    w, h = img.size
    marker = (255, 0, 255)
    flood = img.copy()
    for x, y in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1), (w // 2, 0), (w // 2, h - 1), (0, h // 2), (w - 1, h // 2)):
        px = flood.getpixel((x, y))
        if min(px) >= 255 - tolerance * 2:
            ImageDraw.floodfill(flood, (x, y), marker, thresh=tolerance * 3)
    mask = Image.new("L", (w, h), 255)
    mp, fp = mask.load(), flood.load()
    for y in range(h):
        for x in range(w):
            if fp[x, y] == marker:
                mp[x, y] = 0
    mask = mask.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(1.2))
    rgba = img.convert("RGBA")
    rgba.putalpha(mask)
    rgba.save(out)
    return True


def trim(path: str) -> Optional[tuple]:
    """Saydam kenarları kırpar, (genişlik, yükseklik) döner. Ürün neredeyse boşsa None."""
    try:
        from PIL import Image
    except ImportError:
        return None
    img = Image.open(path).convert("RGBA")
    box = img.getchannel("A").point(lambda a: 255 if a > 24 else 0).getbbox()
    if not box or (box[2] - box[0]) * (box[3] - box[1]) < img.size[0] * img.size[1] * 0.02:
        return None
    img = img.crop(box)
    img.save(path)
    return img.size


def prepare(content: dict, user_photo: str, out_dir: str, call: Callable, gen: Optional[Callable] = None) -> tuple:
    """(dekupe PNG yolu | None, not). user_photo verilmişse üretim atlanır."""
    os.makedirs(out_dir, exist_ok=True)
    note = ""
    if user_photo and os.path.isfile(user_photo):
        src = os.path.abspath(user_photo)
    else:
        src, note = generate(content.get("image_prompt") or content.get("product"), out_dir, gen)
        if not src:
            return None, note
    out = os.path.join(out_dir, os.path.splitext(os.path.basename(src))[0] + "_dekupe.png")
    method = "Photoshop arka plan silme"
    if not photoshop_cutout(src, out, call):
        method = "beyaz fon silme (yedek)"
        if not white_cutout(src, out):
            return None, "arka plan silinemedi"
    size = trim(out)
    if not size:
        return None, f"dekupe sonrası ürün bulunamadı ({method})"
    return out, f"ürün fotoğrafı: {os.path.basename(src)}, {method}, {size[0]}x{size[1]}"
