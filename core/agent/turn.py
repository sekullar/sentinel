"""
Sentinel - o anki ajan turunun bilgisi (core/agent/turn.py)

Bazı araçlar ajanın yeniden yazdığı argümana değil kullanıcının ASIL mesajına bakmalı: model
"alıntı kartı yap" isteğini "800x600 mavi belge aç" + "metin ekle" diye parçalayıp amacı kaybediyordu.
run_turn ana kilidi tutarken çalıştığı için basit modül durumu yeterli.
"""
_state = {"id": 0, "user_message": "", "notes": {}}


def begin(user_message: str) -> None:
    """Yeni tur. Arka plan olaylarında user_message boş verilir."""
    _state["id"] += 1
    _state["user_message"] = user_message or ""
    _state["notes"] = {}


def user_message() -> str:
    return _state["user_message"]


def turn_id() -> int:
    return _state["id"]


def note(key: str, value=None):
    """Tur içi küçük not defteri: note(k) okur, note(k, v) yazar."""
    if value is not None:
        _state["notes"][key] = value
    return _state["notes"].get(key)
