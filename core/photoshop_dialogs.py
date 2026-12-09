"""
Sentinel - Photoshop hata kutusu kurtarma (core/photoshop_dialogs.py)

Photoshop bir betik sırasında hata kutusu açarsa ("Kaldırılacak arka plan bulunamadı" gibi) kullanıcı
"Tamam"a basana kadar TÜM betik komutları kilitlenir; MCP yalnızca zaman aşımı görür.
Burada yalnızca Photoshop sürecine ait, TEK düğmeli ("Tamam") ileti kutuları (#32770 / PSDialogBox) bulunur,
metni okunur ve "Tamam"a basılır. Birden çok seçenekli karar pencereleri (bulut/cihaz seçimi gibi) atlanır;
onlar kullanıcıya bırakılır.
"""
import ctypes
import os
from ctypes import wintypes
from typing import Optional

_BM_CLICK = 0x00F5
_DIALOG_CLASSES = ("#32770", "PSDialogBox")


def _photoshop_pids() -> set:
    if os.name != "nt":
        return set()
    import subprocess
    try:
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq Photoshop.exe", "/FO", "CSV", "/NH"],
                             capture_output=True, text=True, timeout=10,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    except Exception:
        return set()
    pids = set()
    for line in out.splitlines():
        parts = [p.strip('"') for p in line.split('","')]
        if len(parts) > 1 and parts[1].isdigit():
            pids.add(int(parts[1]))
    return pids


def find_error_dialogs() -> list:
    """[(düğme hwnd, başlık, metin)] Photoshop'a ait, TEK düğmeli (Tamam) görünür ileti kutuları.
    Birden çok düğmeli pencereler (bir karar isteyenler) bilerek atlanır."""
    pids = _photoshop_pids()
    if not pids:
        return []
    user32 = ctypes.windll.user32
    found = []
    enum_proto = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def text_of(hwnd) -> str:
        buf = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(hwnd, buf, 512)
        return buf.value

    def class_of(hwnd) -> str:
        buf = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(hwnd, buf, 64)
        return buf.value

    def on_window(hwnd, _):
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value in pids and user32.IsWindowVisible(hwnd) and class_of(hwnd) in _DIALOG_CLASSES:
            parts, buttons = [], []

            def on_child(child, _):
                kind = class_of(child)
                if kind == "Static" and text_of(child).strip():
                    parts.append(text_of(child).strip())
                elif kind == "Button" and user32.IsWindowVisible(child):
                    buttons.append(child)
                return True
            user32.EnumChildWindows(hwnd, enum_proto(on_child), 0)
            if len(buttons) == 1:
                found.append((buttons[0], text_of(hwnd), " ".join(parts)))
        return True

    user32.EnumWindows(enum_proto(on_window), 0)
    return found


def dismiss_error_dialogs() -> Optional[str]:
    """Bulunan hata kutularını kapatır; metinlerini döner (yoksa None)."""
    try:
        dialogs = find_error_dialogs()
    except Exception:
        return None
    if not dialogs:
        return None
    for button, _, _ in dialogs:
        ctypes.windll.user32.PostMessageW(button, _BM_CLICK, 0, 0)       # "Tamam"
    return "; ".join(msg or title for _, title, msg in dialogs)[:300]
