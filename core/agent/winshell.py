"""
Sentinel - Windows kabuğu yardımcısı (core/agent/winshell.py)

Sentinel hem WSL'den (.venv Linux) hem doğrudan Windows'tan çalışabiliyor. Windows'a ait işler
(bildirim, sesli okuma, uygulama açma) her iki durumda da powershell.exe ile yapılır: WSL, Windows
programlarını yolundaki /mnt/c/... üzerinden çalıştırabilir.
"""
import base64
import os
import shutil
import subprocess
from typing import Optional

_CANDIDATES = (
    "powershell.exe",
    "powershell",
    "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
)


def powershell_path() -> Optional[str]:
    for name in _CANDIDATES:
        found = shutil.which(name) or (name if os.path.isabs(name) and os.path.exists(name) else None)
        if found:
            return found
    return None


def run_powershell(script: str, timeout: int = 30) -> tuple:
    """(ok, çıktı). Betik -EncodedCommand ile gider: tırnak/Türkçe karakter kaçış sorunları olmaz.
    Bu yol yalnız Sentinel'in KENDİ sabit betikleri içindir; modelden gelen komutlar terminal.py'den geçer."""
    exe = powershell_path()
    if exe is None:
        return False, "powershell bulunamadı"
    # İlerleme çubuğu kaydı (CLIXML) çıktıya karışmasın.
    script = "$ProgressPreference = 'SilentlyContinue'\n" + script
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    try:
        proc = subprocess.run([exe, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                              capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, f"zaman aşımı ({timeout} sn)"
    except OSError as e:
        return False, f"çalıştırılamadı: {e}"
    out = _decode(proc.stdout) + _decode(proc.stderr)
    return proc.returncode == 0, out.strip()


def _decode(data: bytes) -> str:
    for enc in ("utf-8", "cp857", "cp1254"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def ps_quote(text: str) -> str:
    """PowerShell tek tırnaklı dize: içerideki ' iki kez yazılır."""
    return "'" + str(text).replace("'", "''") + "'"
