"""
Sentinel - Eklenti Açma/Kapama Kalıcılığı (core/plugin_config.py)

GUI'deki eklenti yönetim panelinin "devre dışı" seçimini kalıcı hale getirir.
main.py'nin load_plugins()'i ve core/web_server.py'nin /api/plugins uç
noktaları BURADAN okur/yazar - tek doğruluk kaynağı disabled_plugins.json,
ikisi de kendi kopyasını tutmuyor, bu yüzden hiçbir zaman birbirinden
sapmıyorlar.
"""
import json
import os
import threading

_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "disabled_plugins.json"
)
_lock = threading.Lock()


def get_disabled() -> set:
    with _lock:
        if not os.path.exists(_PATH):
            return set()
        try:
            with open(_PATH, "r", encoding="utf-8") as f:
                return set(json.load(f))
        except Exception:
            return set()


def set_disabled(names) -> None:
    with _lock:
        with open(_PATH, "w", encoding="utf-8") as f:
            json.dump(sorted(set(names)), f, ensure_ascii=False, indent=2)