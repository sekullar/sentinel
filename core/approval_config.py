"""
Sentinel - Opsiyonel onaylar (core/approval_config.py)

Bazı yıkıcı/dışarı giden eylemler varsayılan olarak kullanıcı onayı ister. Kullanıcı yalnız aşağıdaki
SEÇİLMİŞ araçlar için onayı kapatabilir (uzaktayken "bilgisayarı kapat" gibi). Güvenlik kuralları:
  - Varsayılan: hepsi onay ister.
  - Dış içerik (mail, web, WhatsApp) okunduktan sonraki eylem HER ZAMAN onaya düşer (tainted).
  - Terminal, silme, kurulum, mail/WhatsApp gönderimi gibi araçlar bu listede YOK; onayı kapatılamaz.
"""
import json
import os
import threading

# araç adı -> (Türkçe etiket, İngilizce etiket)
OPTIONAL = {
    "request_shutdown": ("Bilgisayarı kapatma", "Shut down the computer"),
    "file_send": ("Dosyayı Telegram'a gönderme", "Send a file to Telegram"),
    "send_image_telegram": ("Görseli Telegram'a gönderme", "Send an image to Telegram"),
}

_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "approval_skip.json")
_lock = threading.Lock()


def get_skipped() -> set:
    with _lock:
        try:
            with open(_PATH, "r", encoding="utf-8") as f:
                return {n for n in json.load(f) if n in OPTIONAL}
        except Exception:
            return set()


def set_skipped(names) -> set:
    clean = sorted({n for n in names if n in OPTIONAL})
    with _lock:
        with open(_PATH, "w", encoding="utf-8") as f:
            json.dump(clean, f, ensure_ascii=False, indent=2)
    return set(clean)


def is_skipped(tool_name: str) -> bool:
    return tool_name in OPTIONAL and tool_name in get_skipped()
