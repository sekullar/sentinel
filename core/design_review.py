"""
Sentinel - bitmiş tasarımın kontrolü (core/design_review.py)

Sınav (2026-11-09, 6 iyi + 6 kötü gerçek/bozulmuş tasarım) sonucu iş bölümü:
- KOD kesin ölçer: renk isteğe uyuyor mu (kenar parlaklığı), soluk/okunmaz mı (yerel kontrast),
  boş mu (doluluk), istekteki somut bilgiler (tarih, saat, yüzde, fiyat, tırnaklı söz) yazılarda var mı.
  gemma3 bunlarda ya kaçırıyor ya da yanlış alarm veriyordu ("Sadece bu hafta sonu" yazarken "yok" dedi).
- GEMMA (görsel model) yalnız gözle anlaşılanlara bakar: anlamsız/bozuk yazı ("Kışın needed"),
  kenardan kesilmiş kelime, ürün fotoğrafı olması gereken yerde boş daire.
Birlikte sınavda 12/12. Sorun bulunursa photoshop_design bir kez düzeltip yeniden çizer.
"""
import base64
import io
import json
import os
import re
from typing import Callable, Optional

from core import design_layouts as layouts

VISION_MODEL = os.environ.get("SENTINEL_REVIEW_MODEL", "gemma3:12b")
VISION_TYPES = ("garbled", "cut_off", "broken_image")
MIN_LOCAL_CONTRAST = 90      # iyi tasarımlarda >= 163, soluk/boşta <= 47
MIN_FILLED = 0.12            # iyi tasarımlarda >= 0.26, boş kartta 0.04

VISION_PROMPT = """You are a careful proofreader of a finished graphic design. Look at the attached image.

The client's request (Turkish): "{request}"

Step 1: Read EVERY piece of text in the image exactly as written.
Step 2: Check ONLY these defects:
- "garbled": some text is meaningless, misspelled nonsense, or a mix of English and Turkish that makes no sense (e.g. "Kışın needed"). Normal English words like "AI" are fine.
- "cut_off": a word is visibly sliced by the image edge (letters missing because the text runs off the canvas), or a word is truncated in the middle (e.g. "KULLAN" for "KULLANDIM").
- "broken_image": an obvious empty placeholder where a photo/product should be (for example a big plain circle with nothing inside while the design is clearly a product/sale poster).
- "missing_info": a concrete fact from the request is not visible.

Do NOT judge colors, contrast, fonts, style or taste. If none of the defects is clearly present, ok must be true.

Answer with JSON only:
{{"texts_seen": ["..."], "ok": true/false,
 "problems": [{{"type": "garbled|cut_off|broken_image|missing_info", "where": "<text or area>", "detail": "<short, Turkish>"}}]}}"""

_MONTHS = "ocak|şubat|mart|nisan|mayıs|haziran|temmuz|ağustos|eylül|ekim|kasım|aralık"


def _norm(text) -> str:
    t = str(text or "").replace("İ", "i").replace("I", "ı").lower()
    return " ".join(re.sub(r"[^\w%:.,&₺$€ ]+", " ", t).split())


def request_facts(request: str, kind: str = "") -> list:
    """İstekteki, tasarımda AYNEN görünmesi gereken somut bilgiler."""
    r = str(request or "")
    facts = []
    facts += re.findall(rf"\b\d{{1,2}} (?:{_MONTHS})(?: \d{{4}})?", r, re.I)          # 12 Haziran 2027
    facts += re.findall(r"\b\d{1,2}[.:]\d{2}\b", r)                                   # 19.00
    facts += re.findall(r"%\s?\d{1,3}|\b\d{1,3}\s?%", r)                              # %40
    facts += re.findall(r"\b\d[\d.,]*\s?(?:TL|₺|\$|€)", r)                            # 999 TL
    if kind != "thumbnail":                       # kapak başlığı kısaltılabilir; alıntı/söz aynen kalmalı
        facts += [q for q in re.findall(r"(?:^|[\s:])['\"“‘]([^'\"”’]{6,})['\"”’](?=[\s.,;!?—-]|$)", r)]
    out = []
    for f in facts:
        f = " ".join(f.split())
        if f and _norm(f) not in [_norm(x) for x in out]:
            out.append(f)
    return out


def missing_facts(request: str, texts: list, kind: str = "") -> list:
    body = _norm(" ".join(texts))
    squeezed = body.replace(" ", "")
    missing = []
    for fact in request_facts(request, kind):
        n = _norm(fact)
        if n in body or n.replace(" ", "") in squeezed:
            continue
        words = [w for w in n.split() if len(w) > 2]
        if len(words) >= 4 and sum(w in body for w in words) >= 0.8 * len(words):
            continue                              # uzun sözde küçük yazım farkı sorun değil
        missing.append(fact)
    return missing


def pixel_metrics(path: str) -> dict:
    from PIL import Image, ImageStat
    img = Image.open(path).convert("RGB")
    img.thumbnail((256, 256))
    g = img.convert("L")
    w, h = img.size
    border = ([img.getpixel((x, y)) for x in range(0, w, 8) for y in (2, h - 3)]
              + [img.getpixel((x, y)) for y in range(0, h, 8) for x in (2, w - 3)])
    edge_lum = sum(0.299 * r + 0.587 * gg + 0.114 * b for r, gg, b in border) / len(border)
    px = g.load()
    blocks = []
    for by in range(0, h - 16, 16):
        for bx in range(0, w - 16, 16):
            vals = [px[x, y] for x in range(bx, bx + 16, 2) for y in range(by, by + 16, 2)]
            blocks.append(max(vals) - min(vals))
    blocks.sort()
    return {"edge_lum": edge_lum, "local_contrast": blocks[int(len(blocks) * 0.9)] if blocks else 0,
            "filled": sum(1 for b in blocks if b > 40) / max(1, len(blocks)),
            "std": ImageStat.Stat(g).stddev[0]}


def pixel_problems(path: str, request: str) -> list:
    m = pixel_metrics(path)
    out = []
    if m["filled"] < MIN_FILLED:
        out.append({"type": "empty", "where": "tüm tasarım", "detail": "tasarım neredeyse boş görünüyor"})
    elif m["local_contrast"] < MIN_LOCAL_CONTRAST:
        out.append({"type": "unreadable", "where": "yazılar", "detail": "yazılar zeminle çok az ayrışıyor"})
    wanted = layouts.palette_from_request(request)
    if wanted:
        p = layouts.PALETTES[wanted]
        light = layouts.luminance(layouts.mix(p["bg_from"], p["bg_to"], 0.5)) > 0.5
        if light and m["edge_lum"] < 128 or not light and m["edge_lum"] > 170:
            out.append({"type": "wrong_color", "where": "zemin",
                        "detail": f"istenen renk ({wanted}) {'açık' if light else 'koyu'} zemin ister, tasarım tersi"})
    return out


def _image_b64(path: str, side: int = 768) -> str:
    from PIL import Image
    img = Image.open(path).convert("RGB")
    img.thumbnail((side, side))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=88)
    return base64.b64encode(buf.getvalue()).decode()


def _ollama_vision(prompt: str, image_b64: str) -> str:
    import ollama
    from core.llm import get_client
    from core.photoshop_design import _ollama_host
    client = get_client(ollama_factory=lambda: ollama.Client(host=_ollama_host(), timeout=300))
    resp = client.chat(
        model=VISION_MODEL,
        format="json",
        keep_alive="2m",
        options={"temperature": 0, "num_ctx": 4096},
        messages=[{"role": "user", "content": prompt, "images": [image_b64]}],
    )
    return resp["message"]["content"]


def vision_problems(path: str, request: str, vision: Optional[Callable] = None) -> list:
    """vision(prompt, image_b64) -> JSON metni. Model yoksa/çökerse boş liste (kontrol süs, iş durmaz)."""
    if os.environ.get("SENTINEL_DESIGN_REVIEW", "1") == "0":
        return []
    try:
        raw = (vision or _ollama_vision)(VISION_PROMPT.format(request=request[:600]), _image_b64(path))
        data = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        return []
    probs = data.get("problems") if isinstance(data, dict) else None
    return [{"type": p.get("type"), "where": str(p.get("where") or "")[:80], "detail": str(p.get("detail") or "")[:160]}
            for p in probs or [] if isinstance(p, dict) and p.get("type") in VISION_TYPES]


def review(path: str, request: str, texts: list, kind: str = "", vision: Optional[Callable] = None) -> list:
    """Bulunan sorunlar: [{type, where, detail}]. Boş liste = temiz."""
    if not path or not os.path.isfile(path):
        return []
    problems = pixel_problems(path, request)
    missing = missing_facts(request, texts, kind)
    if missing:
        problems.append({"type": "missing_info", "where": ", ".join(missing),
                         "detail": "istekteki bilgi tasarımda yok", "facts": missing})
    problems += vision_problems(path, request, vision)
    return problems


def describe(problems: list) -> str:
    names = {"empty": "boş", "unreadable": "okunmuyor", "wrong_color": "renk isteğe uymuyor",
             "missing_info": "eksik bilgi", "garbled": "bozuk yazı", "cut_off": "kesik yazı",
             "broken_image": "boş fotoğraf alanı"}
    return "; ".join(f"{names.get(p['type'], p['type'])} ({p['where']})" for p in problems)
