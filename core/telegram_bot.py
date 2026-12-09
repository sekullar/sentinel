"""
Telegram entegrasyonu - basit long-polling üzerinden, ekstra kütüphane gerektirmez.
Ön koşul: TELEGRAM_TOKEN ortam değişkeni ayarlı olmalı (@BotFather'dan alınır).

GÜVENLİK: bota ilk yazan kişi otomatik olarak "sahip" (owner) olarak kaydedilir,
sonrasında SADECE o chat_id'den gelen mesajlar işlenir. Yani token'ı kimseyle
paylaşma, ve botu ilk kez sen çalıştırdığında ilk mesajı SEN at.
"""
import json
import os
import time
import requests

TOKEN = os.environ.get("TELEGRAM_TOKEN")
BASE_URL = f"https://api.telegram.org/bot{TOKEN}"

_LOCAL_APP_DATA = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
OWNER_STATE_PATH = os.path.join(_LOCAL_APP_DATA, "Sentinel", "telegram_owner.json")

_owner_chat_id = None
_last_update_id = 0


def _load_owner_chat_id():
    """Kalıcı sahip chat_id'sini %LOCALAPPDATA%\\Sentinel\\telegram_owner.json dosyasından okur."""
    if not os.path.exists(OWNER_STATE_PATH):
        return None
    try:
        with open(OWNER_STATE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        val = data.get("owner_chat_id") if isinstance(data, dict) else data
        return int(val) if val is not None else None
    except Exception as e:
        print(f"[telegram] sahip dosyası okunamadı ({OWNER_STATE_PATH}): {e}")
        return None


def _save_owner_chat_id(chat_id: int) -> None:
    """Sahip chat_id'sini atomik olarak kalıcı dosyaya yazar."""
    try:
        os.makedirs(os.path.dirname(OWNER_STATE_PATH), exist_ok=True)
        tmp = OWNER_STATE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"owner_chat_id": int(chat_id)}, f, ensure_ascii=False, indent=2)
        os.replace(tmp, OWNER_STATE_PATH)
    except Exception as e:
        print(f"[telegram] sahip dosyası kaydedilemedi ({OWNER_STATE_PATH}): {e}")


_owner_chat_id = _load_owner_chat_id()


def send_message(chat_id: int, text: str):
    try:
        requests.post(
            f"{BASE_URL}/sendMessage",
            data={"chat_id": chat_id, "text": text},
            timeout=10,
        )
    except requests.exceptions.RequestException as e:
        print(f"[telegram] mesaj gönderilemedi: {e}")


def send_document(chat_id: int, file_path: str) -> bool:
    """Yerel bir dosyayı Telegram'a belge olarak yükler. Başarılıysa True,
    değilse False döner - çağıran taraf (file_sender) bunu ERROR: olarak
    modele iletebilsin diye burada exception fırlatmıyoruz."""
    try:
        with open(file_path, "rb") as f:
            resp = requests.post(
                f"{BASE_URL}/sendDocument",
                data={"chat_id": chat_id},
                files={"document": f},
                timeout=60,
            )
        resp.raise_for_status()
        return True
    except (OSError, requests.exceptions.RequestException) as e:
        print(f"[telegram] dosya gönderilemedi: {e}")
        return False

def send_photo(chat_id: int, file_path: str) -> bool:
    """Yerel bir görseli Telegram'a fotoğraf olarak yükler (küçük önizleme +
    sıkıştırma ile gösterilir). Başarılıysa True, değilse False döner."""
    try:
        with open(file_path, "rb") as f:
            resp = requests.post(
                f"{BASE_URL}/sendPhoto",
                data={"chat_id": chat_id},
                files={"photo": f},
                timeout=60,
            )
        resp.raise_for_status()
        return True
    except (OSError, requests.exceptions.RequestException) as e:
        print(f"[telegram] fotoğraf gönderilemedi: {e}")
        return False


def poll_updates(on_message):
    """
    Sonsuz döngüde Telegram'dan yeni mesaj bekler (30sn long-polling).
    Yeni bir mesaj geldiğinde on_message(text, chat_id) çağrılır.
    """
    global _owner_chat_id, _last_update_id

    if not TOKEN:
        print("[telegram] TELEGRAM_TOKEN ayarlı değil, Telegram devre dışı.")
        return

    if _owner_chat_id is None:
        _owner_chat_id = _load_owner_chat_id()
    if _owner_chat_id is not None:
        print(f"[telegram] dinleniyor... (kilitli sahip chat_id={_owner_chat_id})")
    else:
        print("[telegram] dinleniyor... (ilk mesajı sen at, sahiplik kalıcı kaydedilir)")
    while True:
        try:
            resp = requests.get(
                f"{BASE_URL}/getUpdates",
                params={"offset": _last_update_id + 1, "timeout": 30},
                timeout=35,
            )
            resp.raise_for_status()
            updates = resp.json().get("result", [])
        except requests.exceptions.RequestException as e:
            print(f"[telegram] bağlantı hatası, 5sn sonra tekrar denenecek: {e}")
            time.sleep(5)
            continue

        for update in updates:
            _last_update_id = update["update_id"]
            message = update.get("message")
            if not message or "text" not in message:
                continue

            chat_id = int(message["chat"]["id"])

            if _owner_chat_id is None:
                _owner_chat_id = _load_owner_chat_id()
            if _owner_chat_id is None:
                _owner_chat_id = chat_id
                _save_owner_chat_id(chat_id)
                print(f"[telegram] sahip kalıcı kaydedildi: chat_id={chat_id}")
            elif chat_id != _owner_chat_id:
                print(f"[telegram] yetkisiz chat_id reddedildi: {chat_id}")
                continue  # başkası yazdıysa tamamen görmezden gel

            on_message(message["text"], chat_id)


def send_typing(chat_id: int):
    try:
        requests.post(f"{BASE_URL}/sendChatAction", data={"chat_id": chat_id, "action": "typing"}, timeout=10)
    except requests.exceptions.RequestException:
        pass


def get_owner_chat_id():
    """Şu ana kadar kaydedilmiş sahip chat_id'sini döner, henüz kimse yazmadıysa None."""
    global _owner_chat_id
    if _owner_chat_id is None:
        _owner_chat_id = _load_owner_chat_id()
    return _owner_chat_id