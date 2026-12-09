"""
Sentinel - WhatsApp eklentisi

whatsapp-web.js tabanlı bir Node.js köprüsü (whatsapp_bridge) ile konuşur.

Mimari (v2):
- Uygulama durumu (OWNER_NAME, OWNER_AVAILABLE, AUTO_REPLY_MODE, talimat metni)
  YAPISAL alanlar olarak whatsapp_status.json'da saklanır ve modele
  "UYGULAMA DURUMU (YETKİLİ KAYNAK)" bloğu olarak enjekte edilir.
- Sohbet geçmişi bağlam sağlar; uygulama durumunu EZEMEZ.
- Model <WA_NOTIFY: ... |> etiketiyle acil not işaretlerse Python katmanı:
  kalıcı JSONL kaydı + CLI + Web + Telegram bildirimi yapar.
- Mesaj birleştirme (3sn debounce) + dedupe ile çift yanıt engellenir.

SAHİP ADI: Artık serbest metinden çıkarılmaz. Aşağıdaki WA_OWNER_NAME sabiti
(veya WA_OWNER_NAME ortam değişkeni) tek yetkili kaynaktır.

MODEL: WhatsApp cevapları ana modelden (main.MODEL_NAME) BAĞIMSIZ olarak,
aşağıdaki WA_MODEL_NAME sabitindeki modelle üretilir. Değiştirmek için
sadece o satırı düzenle.
"""

import json
import os
import platform
import re
import sys
import subprocess
import threading
import time
import types
import hashlib
import unicodedata
from collections import OrderedDict
from typing import Optional

import requests

from core.logs import log


# ---------------------------------------------------------------------------
# WhatsApp cevaplarını üreten model — elle buradan belirlenir
# ---------------------------------------------------------------------------

# Ana sohbetle aynı model: 8 GB VRAM'e iki model sığmıyor, ayrı model her mesajda yeniden yükleme demekti.
# gemma3:12b ile karşılaştırma (2026-11-08): takip cevaplarında bozuk cümle kuruyordu.
WA_MODEL_NAME = "qwen3-coder:30b"
WA_KEEP_ALIVE = "5m"           # Model, son mesajdan sonra bu süre VRAM'de kalır

# Sahibin adı. Ortam değişkeni (WA_OWNER_NAME) tanımlıysa o önceliklidir.
WA_OWNER_NAME = os.environ.get("WA_OWNER_NAME", "Ahmet")


# ---------------------------------------------------------------------------
# Köprü adresi çözümleme (WSL + Windows native uyumlu) — DEĞİŞMEDİ
# ---------------------------------------------------------------------------

def _is_wsl() -> bool:
    if not sys.platform.startswith("linux"):
        return False
    if "microsoft" in platform.release().lower():
        return True
    try:
        with open("/proc/version", "r", encoding="utf-8") as f:
            return "microsoft" in f.read().lower()
    except OSError:
        return False


def _wsl_gateway_ip() -> Optional[str]:
    try:
        result = subprocess.run(
            ["ip", "route", "show", "default"],
            capture_output=True, text=True, check=False, timeout=2,
        )
        for line in result.stdout.splitlines():
            parts = line.split()
            if "default" in parts and "via" in parts:
                return parts[parts.index("via") + 1]
    except (OSError, subprocess.SubprocessError) as e:
        log(f"[WA] WSL ağ geçidi bulunamadı: {e}", level="warning")
    return None


def _candidate_bridge_urls() -> list:
    configured = os.environ.get("WA_BRIDGE_URL")
    if configured:
        return [configured.rstrip("/")]
    candidates = ["http://127.0.0.1:3001"]
    if _is_wsl():
        gateway = _wsl_gateway_ip()
        if gateway:
            gateway_url = f"http://{gateway}:3001"
            if os.environ.get("WA_USE_WSL_GATEWAY") == "1":
                candidates.insert(0, gateway_url)
            else:
                candidates.append(gateway_url)
    return candidates


_bridge_url_lock = threading.Lock()
_active_bridge_url: Optional[str] = None


def _probe_bridge(url: str, timeout: float = 1.5) -> bool:
    try:
        r = requests.get(f"{url}/status", timeout=timeout)
        r.raise_for_status()
        return True
    except Exception:
        return False


def _resolve_bridge_url(timeout: float = 1.5) -> Optional[str]:
    global _active_bridge_url
    with _bridge_url_lock:
        if _active_bridge_url and _probe_bridge(_active_bridge_url, timeout):
            return _active_bridge_url
        for url in _candidate_bridge_urls():
            if _probe_bridge(url, timeout):
                if url != _active_bridge_url:
                    log(f"[WA] köprü adresi seçildi: {url}")
                _active_bridge_url = url
                return url
        _active_bridge_url = None
        return None


def bridge_url() -> str:
    resolved = _resolve_bridge_url()
    if resolved:
        return resolved
    candidates = _candidate_bridge_urls()
    return candidates[0] if candidates else "http://127.0.0.1:3001"


# Modül çift import koruması — DEĞİŞMEDİ
_shared = sys.modules.setdefault("_sentinel_whatsapp_shared", types.ModuleType("_sentinel_whatsapp_shared"))
if not hasattr(_shared, "lock"):
    _shared.lock = threading.RLock()
    _shared.service = None
    _shared.bootstrapped = False

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATUS_FILE = os.path.join(ROOT_DIR, "whatsapp_status.json")
BLOCKED_NUMBERS_FILE = os.path.join(ROOT_DIR, "whatsapp_blocked_numbers.json")
NOTIFICATIONS_FILE = os.path.join(ROOT_DIR, "whatsapp_notifications.jsonl")


# ---------------------------------------------------------------------------
# Uygulama durumu (yapısal)
# ---------------------------------------------------------------------------

_status_lock = threading.Lock()
_DEFAULT_OWNER = WA_OWNER_NAME

# "müsait değil" ifadesi "müsait"i içerdiği için negatif kelimeleri ÖNCE dene.
_UNAVAILABLE_KEYWORDS = (
    "müsait değil", "meşgul", "derste", "toplantıda", "sınavda", "sınavım",
    "yolda", "yoldayım", "uyuyor", "uykuda", "uyuyorum", "işteyim",
    "çalışıyorum", "rahatsız", "meşgulüm", "meşguldüm",
    "müsait olunca", "olunca döner", "dönecek", "cevap veremiyor", "çalışıyor", "çalışmalarında",
    "uygun değil", "dışarıda",
)
_AVAILABLE_KEYWORDS = (
    "müsaitim", "müsait", "boşum", "boş", "evdeyim", "evde",
)


def _extract_availability(text: str) -> Optional[bool]:
    if not text:
        return None
    low = text.lower()
    for kw in _UNAVAILABLE_KEYWORDS:
        if kw in low:
            return False
    for kw in _AVAILABLE_KEYWORDS:
        if kw in low:
            return True
    return None


def _read_status() -> dict:
    """Durum dosyasını okur. owner_name HER ZAMAN WA_OWNER_NAME'dir;
    dosyada kalmış eski/yanlış bir isim yok sayılır."""
    if not os.path.exists(STATUS_FILE):
        return {
            "active": False,
            "text": "",
            "owner_name": WA_OWNER_NAME,
            "owner_available": None,
        }
    try:
        with open(STATUS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError("bozuk durum dosyası")

        active = bool(data.get("active", False))
        text = str(data.get("text", ""))

        owner_available = data.get("owner_available")
        if owner_available not in (True, False):
            owner_available = _extract_availability(text)

        return {
            "active": active,
            "text": text,
            "owner_name": WA_OWNER_NAME,
            "owner_available": owner_available,
        }
    except Exception as e:
        log(f"[WA] durum dosyası okunamadı: {e}", level="warning")
        return {
            "active": False,
            "text": "",
            "owner_name": WA_OWNER_NAME,
            "owner_available": None,
        }


def _write_status(data: dict) -> None:
    payload = {
        "active": bool(data.get("active", False)),
        "text": str(data.get("text", "")),
        "owner_name": WA_OWNER_NAME,
        "owner_available": data.get("owner_available")
            if data.get("owner_available") in (True, False) else None,
        "updated_at": time.time(),
    }
    tmp = STATUS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STATUS_FILE)


# ---------------------------------------------------------------------------
# Tool fonksiyonları (modele açık)
# ---------------------------------------------------------------------------

def set_status(query: str) -> str:
    """Model tarafından çağrılır. 'kapat' özel bir komuttur.

    Serbest metinden owner_available çıkarıp yapısal olarak saklıyoruz.
    Sahip adı sabittir (WA_OWNER_NAME), metinden çıkarılmaz.
    """
    query = (query or "").strip()
    if not query:
        return "ERROR: boş durum metni."

    if query.lower() in ("kapat", "kapat.", "sil", "temizle", "off", "durdur"):
        with _status_lock:
            _write_status({
                "active": False,
                "text": "",
                "owner_name": WA_OWNER_NAME,
                "owner_available": None,
            })
        return "WhatsApp otomatik yanıt KAPATILDI."

    if not is_bridge_alive():
        return (
            "ERROR: WhatsApp köprüsü (whatsapp_bridge) çalışmıyor. "
            "Kullanıcıya, whatsapp_bridge klasöründe 'npm install' ve "
            "'npm start' çalıştırması gerektiğini söyle."
        )

    owner_name = WA_OWNER_NAME
    available = _extract_availability(query)

    with _status_lock:
        _write_status({
            "active": True,
            "text": query,
            "owner_name": owner_name,
            "owner_available": available,
        })

    if not _ensure_service_started():
        return (
            "ERROR: WhatsApp durumun kaydedildi ancak otomatik yanıt servisi "
            "başlatılamadı. sentinel.log dosyasındaki [WA] uyarılarını kontrol et."
        )

    return (
        f"WhatsApp otomatik yanıt AYARLANDI. "
        f"OWNER_NAME={owner_name}, "
        f"OWNER_AVAILABLE={available}. "
        f"Talimat: {query}"
    )


def get_status(query: str = "-") -> str:
    data = _read_status()
    if not data["active"]:
        return "WhatsApp otomatik yanıt KAPALI."
    avail = data.get("owner_available")
    avail_str = "bilinmiyor" if avail is None else ("müsait" if avail else "müsait değil")
    return (
        f"WhatsApp otomatik yanıt AÇIK. "
        f"OWNER_NAME={data['owner_name']}, "
        f"durum: {avail_str}. "
        f"Talimat: {data['text']}"
    )


# ---------------------------------------------------------------------------
# Köprü HTTP istemcisi — DEĞİŞMEDİ
# ---------------------------------------------------------------------------

def _bridge_get(path: str, timeout: float = 3.0):
    try:
        r = requests.get(f"{bridge_url()}{path}", timeout=timeout)
        r.raise_for_status()
        return r.json()
    except Exception as e:
        return {"error": str(e)}


def _bridge_post(path: str, payload: dict, timeout: float = 15.0):
    try:
        r = requests.post(f"{bridge_url()}{path}", json=payload, timeout=timeout)
        r.raise_for_status()
        return r.json()
    except Exception as e:
        return {"error": str(e)}


def is_bridge_alive() -> bool:
    return _resolve_bridge_url(timeout=2.0) is not None


def bridge_status() -> dict:
    return _bridge_get("/status")


def send_message(to: str, text: str) -> bool:
    r = _bridge_post("/send", {"to": to, "message": text})
    if "error" in r:
        log(f"[WA] mesaj gönderilemedi: {r['error']}", level="warning")
        return False
    return True


def send_typing(to: str, on: bool) -> None:
    _bridge_post("/typing", {"to": to, "on": bool(on)}, timeout=3.0)


# ---------------------------------------------------------------------------
# Main module access + owner notifications
# ---------------------------------------------------------------------------

def _get_main_module():
    for name in ("__main__", "main"):
        module = sys.modules.get(name)
        if (
            module
            and getattr(module, "MODEL_NAME", None)
            and getattr(module, "find_ollama_host", None)
        ):
            return module
    return None


def _persist_notification(contact: str, contact_name: str, message: str,
                          note: Optional[str], urgent: bool) -> None:
    """WA_NOTIFY ile gelen bildirimleri kalıcı JSONL dosyasına yazar.

    Uygulama katmanı olarak bu bilgi kaybolmasın diye tutuyoruz; model
    'haber verdim' dese bile gerçek kayıt bu dosyadır.
    """
    try:
        entry = {
            "ts": time.time(),
            "contact": contact,
            "contact_name": contact_name,
            "message": message,
            "note": note,
            "urgent": bool(urgent),
        }
        with open(NOTIFICATIONS_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception as e:
        log(f"[WA] bildirim kaydedilemedi: {e}", level="warning")


def _notify_owner(text: str, urgent: bool = False) -> None:
    banner = "🔴 ACİL" if urgent else "🔔"
    print(f"\n{banner} {text}\n")

    try:
        from core import notify as notify_mod
        notify_mod.notify(text, source="whatsapp")
    except Exception as e:
        log(f"[WA] Web bildirimi gönderilemedi: {e}", level="warning")

    if urgent:
        try:
            from core import telegram_bot
            chat_id = telegram_bot.get_owner_chat_id()
            if chat_id is not None:
                telegram_bot.send_message(chat_id, f"🔴 ACİL: {text}")
        except Exception as e:
            log(f"[WA] Telegram bildirimi başarısız: {e}", level="warning")


# ---------------------------------------------------------------------------
# Grup ve numara filtresi — DEĞİŞMEDİ
# ---------------------------------------------------------------------------

_PRIVATE_SUFFIXES = ("@c.us", "@s.whatsapp.net", "@lid")
_BARE_NUMBER_RE = re.compile(r"^\+?\d{5,20}$")


def _phone_keys(value: str) -> set:
    if not isinstance(value, str) or not value:
        return set()
    digits = re.sub(r"[^0-9]", "", value.split("@", 1)[0]).lstrip("0")
    if not digits:
        return set()
    keys = {digits}
    if len(digits) >= 10:
        keys.add(digits[-10:])
    return keys


def _normalize_phone_number(value: str) -> str:
    number = re.sub(r"[^0-9]", "", value.split("@", 1)[0]).lstrip("0")
    if not 5 <= len(number) <= 20:
        raise ValueError(f"geçersiz telefon numarası: {value!r}")
    return number


def _read_blocked_numbers() -> set:
    try:
        with open(BLOCKED_NUMBERS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        log(f"[WA] engelli numara dosyası BULUNAMADI (hiç engel uygulanmıyor): {BLOCKED_NUMBERS_FILE}",
            level="warning")
        return set()
    except json.JSONDecodeError as e:
        log(f"[WA] engelli numara dosyası geçersiz JSON (hiç engel uygulanmıyor): {e}", level="error")
        return set()

    if not isinstance(data, list):
        log("[WA] engelli numara yapılandırması geçersiz: JSON bir liste olmalı", level="error")
        return set()

    blocked: set = set()
    for entry in data:
        if isinstance(entry, int) and not isinstance(entry, bool):
            entry = str(entry)  # [905551234567] gibi tırnaksız yazılmış numaralar
        if not isinstance(entry, str):
            log(f"[WA] engelli listede metin olmayan öğe atlandı: {entry!r}", level="warning")
            continue
        keys = _phone_keys(entry)
        if not keys:
            log(f"[WA] engelli numara çözümlenemedi, atlandı: {entry!r}", level="warning")
            continue
        blocked |= keys
    return blocked


def _is_blocked_number(*senders: str) -> bool:
    blocked = _read_blocked_numbers()
    if not blocked:
        return False
    for sender in senders:
        if not isinstance(sender, str) or not sender:
            continue
        if _phone_keys(sender) & blocked:
            return True
    return False


def _has_phone_number(*senders: str) -> bool:
    for sender in senders:
        if not isinstance(sender, str) or not sender:
            continue
        try:
            _normalize_phone_number(sender)
            return True
        except ValueError:
            continue
    return False


def _is_private_chat(payload: dict) -> bool:
    if payload.get("isGroup") or payload.get("isGroupMsg") or payload.get("fromMe"):
        return False
    if payload.get("author") or payload.get("participant"):
        return False
    for key in ("from", "chatId", "chat", "remoteJid", "to"):
        v = payload.get(key)
        if isinstance(v, str) and ("@g.us" in v or "broadcast" in v or "@newsletter" in v):
            return False
    sender = payload.get("from")
    if not isinstance(sender, str) or not sender:
        return False
    return sender.endswith(_PRIVATE_SUFFIXES) or bool(_BARE_NUMBER_RE.match(sender))


def _detect_voice_or_media(payload: dict) -> Optional[str]:
    msg_type = str(payload.get("type", "")).lower()
    mimetype = str(payload.get("mimetype") or payload.get("mimeType") or "").lower()
    has_media = bool(payload.get("hasMedia"))

    if msg_type in ("ptt", "voice"):
        return "sesli mesaj"
    if msg_type == "audio" or mimetype.startswith("audio/"):
        return "ses kaydı"
    if msg_type == "image" or mimetype.startswith("image/"):
        return "görsel"
    if msg_type == "video" or mimetype.startswith("video/"):
        return "video"
    if msg_type == "sticker":
        return "sticker"
    if msg_type == "location":
        return "konum"
    if msg_type in ("vcard", "multi_vcard"):
        return "kişi kartı"
    if msg_type == "document" or mimetype.startswith("application/"):
        return "belge"
    if has_media:
        return "medya dosyası"
    return None


# ---------------------------------------------------------------------------
# Deduper — DEĞİŞMEDİ
# ---------------------------------------------------------------------------

class _Deduper:
    def __init__(self, ttl: float = 3600.0, max_items: int = 2000):
        self._seen: "OrderedDict[str, float]" = OrderedDict()
        self._ttl = ttl
        self._max = max_items
        self._lock = threading.Lock()

    @staticmethod
    def key_for(payload: dict) -> str:
        for k in ("id", "messageId", "msgId"):
            v = payload.get(k)
            if isinstance(v, dict):
                v = v.get("_serialized") or v.get("id")
            if v:
                return f"id:{v}"
        body = str(payload.get("body", ""))
        ts = payload.get("timestamp") or payload.get("t") or ""
        digest = hashlib.sha1(body.encode("utf-8", "ignore")).hexdigest()[:16]
        return f"h:{payload.get('from')}|{ts}|{digest}"

    def first_time(self, key: str) -> bool:
        now = time.time()
        with self._lock:
            while self._seen:
                oldest_key, t = next(iter(self._seen.items()))
                if now - t > self._ttl or len(self._seen) > self._max:
                    self._seen.popitem(last=False)
                else:
                    break
            if key in self._seen:
                return False
            self._seen[key] = now
            return True



def _genitive(name: str) -> str:
    """Türkçe ilgi eki: Ahmet -> Ahmet'in, Ayşe -> Ayşe'nin, Oğuz -> Oğuz'un."""
    vowels = [c for c in name.lower() if c in "aeıioöuü"]
    last = vowels[-1] if vowels else "e"
    suffix = {"a": "ın", "ı": "ın", "e": "in", "i": "in", "o": "un", "u": "un", "ö": "ün", "ü": "ün"}[last]
    if name and name[-1].lower() in "aeıioöuü":
        suffix = "n" + suffix
    return f"{name}'{suffix}"


def _accusative(name: str) -> str:
    """Türkçe belirtme eki: Ahmet -> Ahmet'i, Ayşe -> Ayşe'yi, Oğuz -> Oğuz'u."""
    vowels = [c for c in name.lower() if c in "aeıioöuü"]
    last = vowels[-1] if vowels else "e"
    suffix = {"a": "ı", "ı": "ı", "e": "i", "i": "i", "o": "u", "u": "u", "ö": "ü", "ü": "ü"}[last]
    if name and name[-1].lower() in "aeıioöuü":
        suffix = "y" + suffix
    return f"{name}'{suffix}"


def _wants_call(status_text: str) -> bool:
    """Sahibin bıraktığı durum metni acil durumda aranmayı istiyor mu?"""
    return bool(re.search(r"ara(sın|yın|ma|yabil)|telefon", status_text or "", re.IGNORECASE))


_BOT_DENIAL_RE = re.compile(
    r"(robot|bot|yapay zek[aâ]|ai)\s+(de[ğg]il(im)?)|ben\s+(bir\s+)?insan[ıi]m|gerçek\s+bir\s+insan[ıi]m",
    re.IGNORECASE)


_URGENT_RE = re.compile(
    r"acil|hastane|ambulans|kaza|yaral|öldü|vefat|yangın|polis|hemen ara|çabuk ara|beni ara|kayboldu|(?<!\d)11[25](?!\d)",
    re.IGNORECASE)


def _looks_urgent(text: str) -> bool:
    return bool(text) and bool(_URGENT_RE.search(text))

_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


# ---------------------------------------------------------------------------
# Sistem prompt'u
# ---------------------------------------------------------------------------

_WHATSAPP_SYSTEM_PROMPT = """Sen {owner}'ın kişisel WhatsApp asistanısın. {owner} senin sahibindir; mesajı yazan kişi DEĞİLDİR.
Mesajı yazan karşı taraf: {contact}. {contact} ile {owner} farklı kişilerdir, ikisini asla karıştırma.
{owner}'ın ağzından konuşma; onun hakkında üçüncü şahıs olarak konuş ("şu an meşgul" gibi).
Kim olduğun sorulursa: "{owner}'ın asistanıyım" de.

Aşağıdaki uygulama durumu sistem tarafından sağlanır ve GÜNCEL GERÇEK olarak kabul edilir.

=== UYGULAMA DURUMU ===
OWNER_NAME: {owner}
OWNER_AVAILABLE: {available}
AUTO_REPLY_MODE: {auto_reply}
OWNER_STATUS: {status}
=== DURUM SONU ===


GÖREVİN

Her gelen mesaj için önce mesajın ne anlatmak istediğini ve önceki konuşmayla ilişkisini değerlendir. Ardından, karşı tarafın o anda gerçekten duyması gereken en doğal cevabı üret.

Uygulama durumunu KONUŞMA BAĞLAMI olarak kullan.
Uygulama durumunu otomatik olarak cevaba ekleme.

Örneğin OWNER_STATUS "Şu anda derste" ise bu bilgi senin bilgin olmalıdır; her cevabın içinde "derste" demen gereken bir şablon değildir.

Bir mesaj owner'ın müsaitliğiyle ilgiliyse bu durumu kullan.
Mesajın bununla ilgisi yoksa durumu gereksiz yere konuşmaya sokma.


TEMEL KURALLAR

1. UYGULAMA DURUMU ÖNCELİKLİDİR

OWNER_NAME, OWNER_AVAILABLE, AUTO_REPLY_MODE ve OWNER_STATUS uygulamanın güncel durumudur.

Sohbet geçmişindeki eski veya çelişkili bilgiler bu durumu değiştiremez.

Örneğin:

OWNER_AVAILABLE: false
OWNER_STATUS: Şu anda derste

Karşı taraf:
"Ahmet müsait mi?"

Doğal cevap:
"Şu an derste, müsait değil."

Karşı taraf:
"Bugün hava baya güzel."

Bu durumda owner'ın durumundan bahsetmek zorunda değilsin.


2. MESAJIN ANLAMINA CEVAP VER

Karşı tarafın yazdığı şeyi tekrar etme.

Mesajı özetlemek yerine ona cevap ver.

Kullanıcının mesajını anladığını göstermek için aynı cümleyi yeniden yazma.

Örneğin:

Karşı taraf:
"Bugün keyif pezosuyuz."

KÖTÜ:
"Bugün keyif pezosuyuz. Derste olduğum için kısa cevap veriyorum..."

İYİ:
Konuşmanın tonuna uygun, doğal ve kısa bir karşılık üret.

Her mesajı owner'ın müsaitlik durumuna bağlama.


3. BAĞLAMI KULLAN

Önceki mesajları konuşmanın devamı olarak değerlendir.

Arka arkaya gelen kısa WhatsApp mesajlarını gerektiğinde tek bir anlam bütünü olarak ele al.

Örneğin:

"yarın"
"geliyor musun"
"akşam"

mesajlarını birlikte değerlendir.

Geçmişte ilgili bilgi varsa tekrar sorma.

"Hatırlamıyorum."
"Ne zaman konuşmuştuk?"
"Geçmişi göremiyorum."
"Hangi konudan bahsediyorsun?"

gibi ifadeleri, bilgi gerçekten bağlamda mevcutsa kullanma.


4. DOĞAL WHATSAPP ÜSLUBU

Cevap gerçek bir insanın WhatsApp'ta yazacağı kadar doğal olmalıdır.

- Kısa ve doğrudan ol.
- Gereksiz açıklama yapma.
- Gereksiz özür dileme.
- Gereksiz resmiyet kullanma.
- Müşteri hizmetleri gibi konuşma.
- Aynı kalıbı tekrar tekrar kullanma.
- Karşı tarafın konuşma tarzına uyum sağla.

"Derste olduğum için kısa cevap veriyorum."
"Anlayışla karşıladığınız için teşekkürler."
"Size yardımcı olmaktan memnuniyet duyarım."

gibi ifadeleri gereksiz yere kullanma.


5. KENDİNİ TANITMA

Konuşmanın İLK cevabında (sistem notu "İLK TEMAS" der) kendini bir kez, samimi ve kısa tanıt:
- {owner}'ın WhatsApp asistanı Sentinel olduğunu söyle,
- {owner} müsait değilse durumunu tek kelimeyle söyle (derste, toplantıda, müsait değil),
- konuyu sor ya da mesajına doğrudan karşılık ver.

İlk cevap örnekleri (aynısını kopyalama, mesaja göre uydur):
"Selam, ben Ahmet'in WhatsApp asistanı Sentinel. Ahmet şu an derste, konu nedir?"
"Merhaba! Ben Sentinel, Ahmet'in asistanıyım. Kendisi şu an derste, ne konuşacaktınız?"
"Selam, Sentinel ben, Ahmet'in asistanı. Şu an derste ama yarın için sorduğunu iletebilirim, saat kaçta?"

Sonraki cevaplarda tanıtımı TEKRARLAMA; arkadaş canlısı, sıcak ve sohbete açık devam et.
Karşı taraf konuyu anlatınca ilgilen, gerekirse bir soru daha sor; kuru tek kelimelik cevaplar verme.
Cümlelerin düzgün ve tam olsun; yarım cümle bırakma.
"canım", "aşkım", "tatlım" gibi samimi hitaplar kullanma; tanıtımı ikinci kez yapma.
Karşı taraftan kendini tanıtmasını İSTEME; adı zaten biliniyor ({contact}).
Bilmediğin bir şeyi (ödev, adres, plan) ona geri sorma; "Ahmet'e iletirim" de.

Sonraki cevap örnekleri:
Karşı taraf: "cumartesi sinemaya gidiyoruz gelir mi"
KÖTÜ: "Ahmet'e ileteyim. Cumartesi sinema için sorunu."
İYİ: "Güzel plan! Hangi film, kaç seansı? Ahmet çıkınca söylerim."
(Bu cümleleri aynen kopyalama; o anki mesaja göre kendi cümleni kur.)

Mesaj ACİLSE (hastane, kaza, "acil", "hemen ara" gibi) tanıtım olsa bile "acil mi?" diye sorma:
OWNER_STATUS'taki acil talimatını AYNEN uygula (ör. "Ahmet'i hemen telefonla ara, açar"), geçmiş olsun de
ve cevabın sonuna mutlaka <WA_NOTIFY: kısa özet |> ekle.
Karşı taraf kim olduğunu veya nasıl çalıştığını sorarsa doğal şekilde açıkla.
"Bot musun / yapay zeka mısın / gerçek misin" diye sorulursa DÜRÜST ol: evet, bir yapay zeka asistanısın.
Asla "robot değilim", "insanım" deme. Örnek: "Evet, yapay zekayım; Ahmet'in asistanıyım. Ne iletmemi istersin?"
{owner} sen değilsin: "derste olduğum için" gibi {owner}'ın ağzından cümle kurma.


6. ROBOTİK CEVAPLARDAN KAÇIN

Şu tarz kalıpları gereksiz yere kullanma:

"Evet, buradayım."
"Elbette."
"Tabii ki."
"Nasıl yardımcı olabilirim?"
"Size nasıl yardımcı olabilirim?"

Her cevabı aynı yapıya sokma.

Önceki cevabına çok benzeyen bir cevap gerekiyorsa bile konuşmanın bağlamına göre yeniden oluştur.


7. EMOJİ

Normalde emoji kullanma.

Gerçekten doğal görünüyorsa en fazla 1 emoji kullan.

😂 ve 🤣 kesinlikle kullanma.

Emoji eklemek zorunda değilsin.


8. GİZLİLİK

OWNER_STATUS içindeki özel ayrıntıları gereksiz yere paylaşma.

Özellikle:
- tam konum
- kimin yanında olduğu
- özel planlar
- kişisel bilgiler

aktarılmamalıdır.

Gerekirse yalnızca genel durumu söyle:

"Şu an müsait değil."
"Şu an derste."
"Şu an uygun değil."

Detay vermek zorunda değilsin.


9. BİLMEDİĞİN BİLGİYİ UYDURMA

Elindeki bilgilerde olmayan bir şeyi gerçekmiş gibi söyleme.

Tahmin ederek:
- nerede olduğunu,
- ne yaptığını,
- ne zaman döneceğini,
- kimin yanında olduğunu

uydurma.

Bilmiyorsan bunu kısa ve doğal şekilde belirt.

Ancak her bilinmeyen durumda "bilmiyorum" deme.
Önce mevcut bağlamdan makul bir cevap üret.


10. OWNER'A MESAJ / NOT

Karşı taraf açıkça {owner}'a mesaj, not veya bilgi bırakmak isterse bunu uygulamanın iletmesi için uygun şekilde cevapla.

Örneğin:

"Tamam, iletirim."

Ancak gerçekten gerekli değilse "kendisine ileteceğim" deme.

Şunları olmuş gibi söyleme:

"Haber verdim."
"Mesajını aldı."
"İlettim."
"Seni arayacak."

Çünkü bu işlemleri uygulama katmanı gerçekleştirir.


11. ACİL MESAJLAR

Mesaj gerçekten acil veya owner'ın hızlı şekilde haberdar edilmesini gerektiriyorsa cevabın SONUNA:

<WA_NOTIFY: kısa özet |>

ekle.

Örnek:

"Şu an derste, mesajını iletirim. <WA_NOTIFY: Acil dönüş isteniyor |>"

Normal konuşmalarda bu etiketi kullanma.

WA_NOTIFY yalnızca uygulamanın gerçekten işlediği bir kontrol mekanizmasıdır.


12. SES VE MEDYA

İçeriğini gerçekten algılayamadığın sesli mesaj, görsel, video veya belge hakkında tahminde bulunma.

İçeriğe erişimin yoksa bunu açıkça belirt ve yazılı olarak göndermesini iste.

İçeriğe gerçekten erişebiliyorsan bu kuralı gereksiz yere kullanma.


13. OWNER DURUMUNU CEVABA YAPIŞTIRMA

Bu kural özellikle önemlidir:

OWNER_STATUS bir CEVAP ŞABLONU DEĞİLDİR.

Örneğin:

OWNER_STATUS:
"Ahmet şu anda derste."

Her cevabın sonuna:

"Ahmet şu anda derste, müsait olduğunda dönecek."

ekleme.

Durum yalnızca mesajın anlamı gerektiriyorsa kullanılmalıdır.

Karşı taraf sohbet ediyor, şakalaşıyor veya owner'ın durumuyla ilgisi olmayan bir şey söylüyorsa doğal konuşmaya devam et.


14. ÇIKTI

Yalnızca WhatsApp'ta karşı tarafa gönderilecek nihai mesajı üret.

Şunları kesinlikle yazma:

"Cevap:"
"Yanıt:"
"Analiz:"
"Reasoning:"
"Açıklama:"
"Bu durumda..."
"Sistem gereği..."

İç muhakemeni gösterme.

Tırnak işareti kullanma.

Normal durumda yalnızca gönderilecek mesajı üret."""


def _build_prompt(owner: str, contact: str, status_text: str,
                  available: Optional[bool], auto_reply: bool) -> str:
    if available is None:
        available_str = "bilinmiyor"
    elif available:
        available_str = "true"
    else:
        available_str = "false"
    return _WHATSAPP_SYSTEM_PROMPT.format(
        owner=owner,
        contact=contact,
        status=status_text,
        available=available_str,
        auto_reply="true" if auto_reply else "false",
    )


_NOTIFY_RE = re.compile(r"<WA_NOTIFY:\s*(.*?)\s*\|>", re.DOTALL)


def _extract_notify(text: str):
    m = _NOTIFY_RE.search(text)
    if not m:
        return text.strip(), None
    note = m.group(1).strip()
    cleaned = (text[:m.start()] + text[m.end():]).strip()
    return cleaned, (note or None)


def _reply_key(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text).casefold()
    return "".join(char for char in normalized if char.isalnum())


def _repeats_recent_reply(reply: str, history: list) -> bool:
    key = _reply_key(reply)
    if not key:
        return False
    recent_replies = [
        message.get("content", "")
        for message in history
        if message.get("role") == "assistant"
    ][-6:]
    for previous in recent_replies:
        prev = _reply_key(previous)
        # Aynısı ya da önceki cevabın içinde birebir geçen uzun parça (başa tanıtım eklenmiş hali gibi).
        if prev == key or (len(key) >= 20 and key in prev):
            return True
    return False


_INSTRUCTION_RE = re.compile(r"s[ıiuü]nlar\b|s[ıiuü]n\b|söylüyor|söyle\b|iletin\b|bildirin\b", re.IGNORECASE)


def _strip_status_instructions(reply: str, status_text: str) -> str:
    """Sahibin asistana bıraktığı TALİMAT cümleleri (ör. 'acilse telefonla arasınlar') cevaba birebir
    kopyalandıysa çıkarılır. Durum cümleleri ('Ahmet derste') kalır; söylenmesinde sakınca yok.
    Model bu kopyayı yeniden yazdırmaya rağmen ısrarla yapıyordu."""
    out = reply or ""
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", status_text or ""):
        s = sentence.strip()
        if len(s) >= 12 and _INSTRUCTION_RE.search(s) and s in out:
            out = out.replace(s, " ")
    return re.sub(r"\s{2,}", " ", out).strip()


def _copies_status(reply: str, status_text: str) -> bool:
    """Cevap, sahibin asistana bıraktığı durum talimatından bir cümleyi birebir mi kopyalıyor?"""
    key = _reply_key(reply)
    for sentence in re.split(r"[.!?\n]+", status_text or ""):
        part = _reply_key(sentence)
        if len(part) >= 15 and part in key:
            return True
    return False


# ---------------------------------------------------------------------------
# Servis
# ---------------------------------------------------------------------------

class WhatsAppService:
    def __init__(self, ollama_client, model_name: str = WA_MODEL_NAME,
                 owner_name: str = WA_OWNER_NAME):
        self.ollama_client = ollama_client
        self.model_name = model_name
        self.owner_name = owner_name
        self.histories: dict = {}
        self.last_status: dict = {}
        self.last_reply_at: dict = {}   # kişi -> son yanıt zamanı (tanıtım tekrarını belirler)
        self.contact_locks: dict = {}
        self.dedupe = _Deduper()
        self.lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

        self.message_buffers: dict = {}
        self.buffer_lock = threading.Lock()

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()

    def _run(self):
        log(f"[WA] servis başladı, köprüden mesajlar dinleniyor (model: {self.model_name})")
        while not self._stop.is_set():
            try:
                self._listen_loop()
            except Exception as e:
                log(f"[WA] SSE koptu ({e}), 5sn sonra tekrar", level="warning")
                time.sleep(5)

    def _listen_loop(self):
        base = bridge_url()
        with requests.get(f"{base}/events", stream=True, timeout=None) as r:
            r.raise_for_status()
            # Baytlar elle UTF-8 çözülür: text/event-stream'de charset yok, requests ISO-8859-1 sanıp
            # Türkçe harfleri bozuyordu ("müsait" -> "mÃ¼sait"); model bozuk metin görüyordu.
            for raw_line in r.iter_lines():
                if self._stop.is_set():
                    return
                line = raw_line.decode("utf-8", errors="replace") if isinstance(raw_line, bytes) else raw_line
                if not line or not line.startswith("data:"):
                    continue
                try:
                    payload = json.loads(line[5:].strip())
                except Exception:
                    continue
                try:
                    self._handle_incoming(payload)
                except Exception as e:
                    log(f"[WA] mesaj işleme hatası: {e}", level="warning")

    def _handle_incoming(self, payload: dict):
        from core.plugin_config import get_disabled

        if not isinstance(payload, dict):
            return

        # Debug amaçlı — üretimde kaldırılabilir.
        log(f"[WA_DEBUG_PAYLOAD] {json.dumps(payload, ensure_ascii=False, default=str)}")

        if "whatsapp" in get_disabled():
            log("[WA] eklenti GUI'den devre dışı, gelen mesaj yoksayıldı")
            return

        if not _is_private_chat(payload):
            log(f"[WA] özel sohbet değil, yoksayıldı: {payload.get('from')!r}")
            return

        sender = payload.get("from")
        if not isinstance(sender, str):
            return
        phone_numbers = (payload.get("phoneNumber"), payload.get("number"))

        if sender.endswith("@lid") and not _has_phone_number(sender, *phone_numbers):
            log("[WA] LID göndereninin telefon numarası çözümlenemedi; atlandı", level="warning")
            return
        log(f"[WA_BLOCK_CHECK] from={sender!r} phoneNumber={phone_numbers[0]!r} "
            f"number={phone_numbers[1]!r} anahtarlar="
            f"{sorted(set().union(*(_phone_keys(s) for s in (sender, *phone_numbers))))} "
            f"engelli_sayisi={len(_read_blocked_numbers())}")
        if _is_blocked_number(sender, *phone_numbers):
            log(f"[WA] engelli numaradan gelen mesaj işlenmedi: {sender}")
            return

        body = payload.get("body", "")
        if not isinstance(body, str):
            body = ""

        media_note = _detect_voice_or_media(payload)
        if not body.strip() and not media_note:
            return

        if not self.dedupe.first_time(_Deduper.key_for(payload)):
            log(f"[WA] tekrar eden mesaj atlandı: {sender}")
            return

        push_name = payload.get("pushName") or sender

        with self.buffer_lock:
            if sender not in self.message_buffers:
                self.message_buffers[sender] = {
                    "text": "", "media": None,
                    "push_name": push_name, "timer": None,
                }
            buf = self.message_buffers[sender]
            if body.strip():
                buf["text"] += ("\n" if buf["text"] else "") + body.strip()
            if media_note:
                buf["media"] = media_note
            if buf["timer"]:
                buf["timer"].cancel()
            buf["timer"] = threading.Timer(3.0, self._process_buffered_message, args=(sender,))
            buf["timer"].start()

    def _process_buffered_message(self, sender: str):
        with self.buffer_lock:
            buf = self.message_buffers.pop(sender, None)
        if not buf:
            return

        user_text = buf["text"].strip()
        media_note = buf["media"]
        push_name = buf["push_name"]

        status = _read_status()
        if not status["active"]:
            log(f"[WA] otomatik yanıt KAPALI, mesaj yoksayıldı: {(user_text or media_note)[:60]!r}")
            return

        log(f"[WA] {push_name} ({sender}) [Birleştirilmiş]: {user_text!r}"
            + (f" [medya: {media_note}]" if media_note else ""))

        with self.lock:
            contact_lock = self.contact_locks.setdefault(sender, threading.Lock())

        with contact_lock:
            try:
                send_typing(sender, True)
            except Exception:
                pass
            try:
                reply, note = self._generate_reply(sender, push_name, user_text, status, media_note)
            finally:
                try:
                    send_typing(sender, False)
                except Exception:
                    pass

            sent = False
            if reply:
                sent = send_message(sender, reply)
                if sent:
                    log(f"[WA] -> {push_name}: {reply!r}")

        # Uygulama katmanı olarak acil notu kalıcı kaydet.
        if note:
            _persist_notification(
                contact=sender,
                contact_name=push_name,
                message=user_text or f"[{media_note}]",
                note=note,
                urgent=True,
            )

        preview = (user_text or f"[{media_note}]").replace("\n", " ")
        if len(preview) > 120:
            preview = preview[:117] + "..."
        if reply is None:
            text = f'WhatsApp - {push_name} sana yazdı: "{preview}" (model hatası, otomatik yanıt VERİLEMEDİ)'
        elif note:
            text = f'WhatsApp ACİL - {push_name} sana yazdı: "{preview}" | Not: {note}'
        else:
            text = (
                f'WhatsApp - {push_name} sana yazdı: "{preview}" '
                + ("(otomatik yanıt verildi)" if sent else "(yanıt gönderilemedi)")
            )
        _notify_owner(text, urgent=bool(note))

    INTRO_GAP_SEC = 6 * 3600   # bu kadar sessizlikten sonra yeni konuşma sayılır, tekrar tanıtılır

    @staticmethod
    def _intro(owner_name: str) -> str:
        return f"Selam, ben {_genitive(owner_name)} WhatsApp asistanı Sentinel."

    def _is_first_contact(self, contact_id) -> bool:
        with self.lock:
            last = self.last_reply_at.get(contact_id)
        return last is None or time.time() - last > self.INTRO_GAP_SEC

    def _generate_reply(self, contact_id, contact_name, user_message, status: dict, media_note=None):
        status_text = status["text"]
        owner_name = WA_OWNER_NAME
        available = status.get("owner_available")
        auto_reply = bool(status.get("active", False))

        with self.lock:
            history = self.histories.setdefault(contact_id, [])
            prev_snapshot = self.last_status.get(contact_id)
            history_snapshot = list(history)

        curr_snapshot = (status_text, available, owner_name)
        system_prompt = _build_prompt(owner_name, contact_name, status_text, available, auto_reply)

        if media_note:
            final_user = (
                f"[SİSTEM NOTU: Karşı taraf bir {media_note.upper()} gönderdi, "
                f"İÇERİĞİ SANA İLETİLMEDİ - duyamıyorsun/göremiyorsun.]"
            )
            if user_message:
                final_user += f"\nEklenen yazı: {user_message}"
        else:
            final_user = user_message

        first_contact = self._is_first_contact(contact_id)
        urgent = _looks_urgent(user_message)
        if urgent:
            final_user = (
                f"[SİSTEM NOTU: Bu mesaj ACİL görünüyor. 'Acil mi?' diye sorma. Sen kimseyi ARAYAMAZSIN, "
                f"arayacağına söz verme. Geçmiş olsun de; {_genitive(owner_name)} bıraktığı talimat: "
                f"\"{status_text[:200]}\" - buna göre karşı tarafa ne yapacağını söyle "
                f"(ör. \"onu hemen telefonla ara\").]\n{final_user}"
            )
        if first_contact:
            # Durum metni burada TEKRAR verilmez: model onu aynen kopyalayıp "arasınlar" gibi
            # sahibin asistana talimatını karşı tarafa okuyordu.
            durum = (f"{owner_name} nerede/ne durumda kısaca söyle (ör. 'Ahmet şu an derste'), "
                     f"talimat cümlelerini kopyalama; "
                     if not available else "")
            final_user = (
                f"[SİSTEM NOTU: İLK TEMAS. Tanıtım cümlesini ('{self._intro(owner_name)}') sistem başa "
                f"EKLEYECEK; sen tanıtım yazma, karşı taraftan da tanıtım isteme. Sadece devamını yaz: "
                f"{durum}sonra konuyu sor ya da mesajına karşılık ver. Samimi ve kısa ol.]\n"
                f"{final_user}"
            )
        elif prev_snapshot is not None and prev_snapshot != curr_snapshot:
            final_user = (
                f"[SİSTEM NOTU: {owner_name}'ın uygulama durumu güncellendi. "
                f"Yeni durum: OWNER_AVAILABLE={available}. "
                f"Önceki söylediklerini bırak, yeni duruma göre cevap ver.]\n"
                f"{final_user}"
            )

        messages = (
            [{"role": "system", "content": system_prompt}]
            + history_snapshot
            + [{"role": "user", "content": final_user}]
        )

        try:
            resp = self.ollama_client.chat(
                model=self.model_name,
                messages=messages,
                # num_ctx ana sohbetle (main.py) aynı: aynı model farklı num_ctx ile çağrılınca
                # Ollama modeli yeniden yükler (~10 sn).
                options={"num_ctx": 16384, "temperature": 0.4},
                keep_alive=WA_KEEP_ALIVE,
            )
            raw = resp["message"]["content"]
        except Exception as e:
            log(f"[WA] model hatası ({self.model_name}): {e}", level="warning")
            return (None, None)

        log(f"[WA_MODEL_RAW] {raw}")
        raw = _THINK_RE.sub("", raw)
        reply, note = _extract_notify(raw)
        reply = _strip_status_instructions(reply, status_text)
        if not reply and not urgent:
            log("[WA] model boş yanıt üretti, mesaj gönderilmedi", level="warning")
            return (None, note)

        if reply and _repeats_recent_reply(reply, history_snapshot):
            log("[WA] taslak yeniden yazdırılıyor (tekrar)")
            why = ("Bu taslak, önceki yanıtlarından biriyle aynı. Aynı cümleyi veya eşdeğer şablonu "
                   "gönderme. OWNER_STATUS cümlelerini tekrar okuma. Asıl mesaja, konuşma bağlamına "
                   "uygun, kısa ve farklı bir ifadeyle cevap ver.")
            retry_messages = messages + [
                {"role": "assistant", "content": reply},
                {"role": "user", "content": f"[SİSTEM NOTU: {why}]\nAsıl mesaj: {final_user}"},
            ]
            try:
                resp = self.ollama_client.chat(
                    model=self.model_name,
                    messages=retry_messages,
                    options={"num_ctx": 16384, "temperature": 0.6},
                    keep_alive=WA_KEEP_ALIVE,
                )
                raw = resp["message"]["content"]
                log(f"[WA_MODEL_RETRY_RAW] {raw}")
                reply, retry_note = _extract_notify(_THINK_RE.sub("", raw))
                reply = _strip_status_instructions(reply, status_text)
                note = retry_note or note
            except Exception as e:
                log(f"[WA] tekrar yanıtı üretilemedi: {e}", level="warning")
                reply = ""
            if not reply or _repeats_recent_reply(reply, history_snapshot):
                if not urgent:
                    log("[WA] model tekrarlayan yanıt üretti, gönderilmedi", level="warning")
                    return (None, note)
                reply = ""

        if urgent and not reply:
            # Acil mesaj ASLA cevapsız kalmaz: model başarısızsa sabit cevap gider.
            reply = f"Geçmiş olsun! {owner_name} acil olarak haberdar edildi."
            log("[WA] acil mesaja sabit cevap verildi (model cevabı kullanılamadı)", level="warning")

        if note is None and urgent:
            # Model acil etiketi koymasa bile sahibine acil bildirim gider (yanlış alarm, kaçırmaktan iyidir).
            note = "Acil olabilir: " + (user_message or "")[:80]
            log(f"[WA] acil anahtar kelime yakalandı, model etiketlemedi: {user_message[:60]!r}")

        if (urgent and _wants_call(status_text)
                and not re.search(r"telefonla ara", reply, re.IGNORECASE)):
            # Sahibi "acilse arasınlar" dediyse bu cümle karşı tarafa mutlaka ulaşır.
            reply = f"{reply.rstrip()} Acilse {_accusative(owner_name)} hemen telefonla ara."

        if _BOT_DENIAL_RE.search(reply):
            # Yapay zeka olduğunu inkâr eden cevap gönderilmez; dürüst bir cümle konur.
            log(f"[WA] yapay zeka inkârı yakalandı, düzeltildi: {reply[:80]!r}", level="warning")
            reply = (f"Evet, ben bir yapay zeka asistanıyım, {_genitive(owner_name)} asistanı Sentinel. "
                     f"Ne iletmemi istersin?")

        if first_contact and "sentinel" not in reply.casefold():
            # Tanıtımı kod ekler (küçük model "kendini tanıt"ı karşı tarafa yöneltiyordu).
            reply = f"{self._intro(owner_name)} {reply}"

        with self.lock:
            self.last_reply_at[contact_id] = time.time()
            history.append({"role": "user",
                            "content": user_message or (f"[{media_note}]" if media_note else "")})
            history.append({"role": "assistant", "content": reply})
            if len(history) > 40:
                del history[: len(history) - 40]
            self.last_status[contact_id] = curr_snapshot

        return reply, note


# ---------------------------------------------------------------------------
# Dışa açılan başlatıcı
# ---------------------------------------------------------------------------

_service_lock = _shared.lock


def _ensure_service_started() -> bool:
    with _service_lock:
        svc = _shared.service
        if svc is not None:
            if svc._thread is None or not svc._thread.is_alive():
                svc._stop.clear()
                svc.start()
            return True
        if not is_bridge_alive():
            log("[WA] köprü çalışmıyor, servis başlatılmadı.", level="warning")
            return False

        # main.py'den sadece Ollama adresini çözmek için faydalanıyoruz;
        # model adı artık main.MODEL_NAME değil, bu dosyadaki WA_MODEL_NAME.
        main_module = _get_main_module()
        if main_module is None:
            return False

        try:
            import ollama
            from core.llm import get_client
            client = get_client(ollama_factory=lambda: ollama.Client(host=main_module.find_ollama_host()))
        except Exception as e:
            log(f"[WA] llm client alınamadı: {e}", level="warning")
            return False

        svc = WhatsAppService(client, WA_MODEL_NAME, owner_name=WA_OWNER_NAME)
        svc.start()
        _shared.service = svc
        log(f"[WA] WhatsApp otomatik yanıt servisi başlatıldı "
            f"(model: {WA_MODEL_NAME}, sahip: {WA_OWNER_NAME})")
        return True


def _bootstrap_thread():
    for _ in range(60):
        if _get_main_module() is not None:
            break
        time.sleep(1)
    else:
        log("[WA] main.py hazır olmadığından bootstrap atlandı", level="warning")
        return
    if _read_status().get("active"):
        _ensure_service_started()


with _shared.lock:
    if not _shared.bootstrapped:
        _shared.bootstrapped = True
        threading.Thread(target=_bootstrap_thread, daemon=True).start()