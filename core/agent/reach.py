"""
Sentinel Agent Runtime - Sahibine ulaşma ve tırmanma (core/agent/reach.py)

Bir görev kullanıcıyı bekliyorsa (task status=waiting_user) ve cevap gelmiyorsa ajan, kademeli olarak
başka kanalları da deneyebilir: önce Telegram, sonra Windows bildirimi, sonra sesli okuma ve kullanıcının
onayladığı kendi kanalları (core/agent/skills.py ile yazılmış araçlar).

KURALLAR KODDA (model bunları aşamaz):
- Yalnız açık ve kullanıcıyı bekleyen bir görev için. "Uzun süredir konuşmadık" sebep değildir.
- Görev başına, kullanıcının son etkileşiminden beri en fazla MAX_CONTACTS_PER_TASK temas.
- Aynı görev için iki temas arası en az MIN_GAP_MIN dakika.
- Günde toplam en fazla MAX_PER_DAY ulaşma.
- Sessiz saatlerde (companion ile aynı) hiç ulaşma yok.
- Kullanıcı /sus yazınca bütün ulaşmalar durur, /devam ile açılır.
- Kademe, bu görev için kullanıcının son etkileşiminden SONRA yapılan temas sayısıdır: kullanıcı ortalardaysa
  tırmanma sıfırlanır.
- Yalnız SAHİBE ulaşılır; bu modülde başka kişiye mesaj gönderen hiçbir kanal yoktur.
"""
import datetime
import json
import os
import threading
from typing import Callable, Optional

from core.agent import tasks as task_ledger
from core.agent.tools import REVERSIBLE, Tool, ToolResult
from core.agent.winshell import ps_quote, run_powershell

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = os.path.join(ROOT, "agent_data")
FILE_NAME = "reach.json"

MAX_CONTACTS_PER_TASK = 3
MIN_GAP_MIN = 120
MAX_PER_DAY = 6
QUIET_START, QUIET_END = 0, 9
MESSAGE_CHARS = 400

# Kademe -> o kademede kullanılan yerleşik kanallar. Kendi kanalları (skills) kademe >= 1'de eklenebilir.
LADDER = (
    ("telegram",),
    ("telegram", "windows_notification"),
    ("telegram", "windows_notification", "speak"),
)
CUSTOM_FROM_LEVEL = 1

_lock = threading.RLock()
_primary: Optional[Callable[[str], bool]] = None
_custom_channels: Callable[[], dict] = lambda: {}


# ---------------------------------------------------------------------------
# Kurulum (main.py çağırır)
# ---------------------------------------------------------------------------
def set_primary(fn: Optional[Callable[[str], bool]]) -> None:
    """Telegram/CLI/GUI'ye mesaj veren fonksiyon. Ajan turu içinden çağrıldığı için ana kilidi ALMAMALI."""
    global _primary
    _primary = fn


def set_custom_channels(fn: Callable[[], dict]) -> None:
    """{ad: send(text) -> (ok, detay)} döndüren fonksiyon (onaylı kendi kanalları)."""
    global _custom_channels
    _custom_channels = fn


# ---------------------------------------------------------------------------
# Durum
# ---------------------------------------------------------------------------
def _path() -> str:
    return os.path.join(DATA_DIR, FILE_NAME)


def load_state() -> dict:
    try:
        with open(_path(), "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            data.setdefault("paused", False)
            data.setdefault("sent", [])
            return data
    except Exception:
        pass
    return {"paused": False, "sent": []}


def _save_state(state: dict) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    state["sent"] = state.get("sent", [])[-100:]
    tmp = _path() + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, _path())


def is_paused() -> bool:
    return bool(load_state().get("paused"))


def set_paused(paused: bool) -> None:
    with _lock:
        state = load_state()
        state["paused"] = paused
        _save_state(state)


def handle_command(text: str) -> Optional[str]:
    """/sus ve /devam: modele hiç gitmez. Cevap metni ya da None (komut değil)."""
    cmd = (text or "").strip().lower()
    if cmd == "/sus":
        set_paused(True)
        return ("Tamam, sustum: görevler için sana kendi başıma ulaşmayı bıraktım (Telegram, bildirim, ses, "
                "kendi kanallarım). Açmak için /devam yaz.")
    if cmd == "/devam":
        set_paused(False)
        return "Tamam, gerekirse görevler için yine sana ulaşabilirim."
    return None


def _parse(value) -> Optional[datetime.datetime]:
    try:
        return datetime.datetime.fromisoformat(value) if value else None
    except (TypeError, ValueError):
        return None


def _last_user_activity() -> Optional[datetime.datetime]:
    try:
        from core import companion
        return _parse(companion.load_state().get("last_user_activity"))
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Kapı
# ---------------------------------------------------------------------------
def contacts_since_user(task: dict, last_user: Optional[datetime.datetime]) -> list:
    times = [t for t in (_parse(c) for c in task.get("contacts", [])) if t]
    return [t for t in times if last_user is None or t > last_user]


def check(task: Optional[dict], now: datetime.datetime, last_user: Optional[datetime.datetime]) -> tuple:
    """(kademe, None) ya da (None, engel sebebi)."""
    if is_paused():
        return None, "kullanıcı /sus dedi; ulaşma kapalı"
    if QUIET_START <= now.hour < QUIET_END:
        return None, f"sessiz saat ({QUIET_START:02d}:00-{QUIET_END:02d}:00)"
    if task is None:
        return None, "böyle açık bir görev yok"
    if task.get("status") != task_ledger.WAITING_USER:
        return None, ("görev kullanıcıyı beklemiyor; önce task_update ile status=waiting_user ve waiting_for yaz "
                      "(yalnız gerçekten ondan bir şey gerekiyorsa)")
    recent = contacts_since_user(task, last_user)
    if len(recent) >= MAX_CONTACTS_PER_TASK:
        return None, (f"bu görev için {len(recent)} kez ulaştın ve cevap gelmedi; daha fazla ısrar etme. "
                      "Görevi beklemede bırak, kullanıcı dönünce devam edersin")
    if recent and (now - max(recent)).total_seconds() < MIN_GAP_MIN * 60:
        wait = MIN_GAP_MIN - int((now - max(recent)).total_seconds() // 60)
        return None, f"son temastan beri {MIN_GAP_MIN} dk geçmedi (~{wait} dk daha bekle)"
    today = [s for s in load_state().get("sent", []) if (_parse(s.get("t")) or now).date() == now.date()]
    if len(today) >= MAX_PER_DAY:
        return None, f"bugünkü ulaşma sınırı ({MAX_PER_DAY}) doldu"
    return min(len(recent), len(LADDER) - 1), None


# ---------------------------------------------------------------------------
# Kanallar
# ---------------------------------------------------------------------------
def _send_telegram(text: str) -> tuple:
    if _primary is None:
        return False, "ana kanal kurulmamış"
    try:
        return bool(_primary(text)), ""
    except Exception as e:
        return False, str(e)


def _send_notification(text: str) -> tuple:
    script = (
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null\n"
        "$t = [Windows.UI.Notifications.ToastTemplateType]::ToastText02\n"
        "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($t)\n"
        "$n = $x.GetElementsByTagName('text')\n"
        "$n.Item(0).AppendChild($x.CreateTextNode('Sentinel')) > $null\n"
        f"$n.Item(1).AppendChild($x.CreateTextNode({ps_quote(text)})) > $null\n"
        "$toast = [Windows.UI.Notifications.ToastNotification]::new($x)\n"
        "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'\n"
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)\n"
    )
    return run_powershell(script, timeout=20)


def _send_speak(text: str) -> tuple:
    script = (
        "Add-Type -AssemblyName System.Speech\n"
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer\n"
        "$tr = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'tr*' } | Select-Object -First 1\n"
        "if ($tr) { $s.SelectVoice($tr.VoiceInfo.Name) }\n"
        f"$s.Speak({ps_quote(text)})\n"
    )
    return run_powershell(script, timeout=60)


BUILTIN = {
    "telegram": ("Telegram mesajı (ve açık GUI/CLI)", _send_telegram),
    "windows_notification": ("Windows bildirimi (ekranın köşesinde)", _send_notification),
    "speak": ("Bilgisayarın hoparlöründen sesli okuma", _send_speak),
}


def available_channels(level: int) -> dict:
    """Kademede kullanılabilecek kanallar: {ad: (açıklama, send)}."""
    channels = {name: BUILTIN[name] for name in LADDER[level]}
    if level >= CUSTOM_FROM_LEVEL:
        try:
            for name, (desc, send) in (_custom_channels() or {}).items():
                channels[name] = (desc, send)
        except Exception:
            pass
    return channels


# ---------------------------------------------------------------------------
# Ulaşma
# ---------------------------------------------------------------------------
def reach(task_ref: str, message: str, now: datetime.datetime, extra_channel: str = "",
          last_user: Optional[datetime.datetime] = None) -> ToolResult:
    message = (message or "").strip()[:MESSAGE_CHARS]
    if not message:
        return ToolResult(False, error="message boş")
    with _lock:
        rows = task_ledger.load()
        task = task_ledger._find(rows, task_ref)
        level, reason = check(task, now, last_user)
        if reason:
            return ToolResult(False, error=f"ulaşılamadı: {reason}")
        channels = available_channels(level)
        chosen = list(LADDER[level])
        if extra_channel:
            if extra_channel not in channels:
                return ToolResult(False, error=(f"'{extra_channel}' bu kademede kullanılamaz. Kademe {level}, "
                                                f"kullanılabilir kanallar: {', '.join(channels)}"))
            if extra_channel not in chosen:
                chosen.append(extra_channel)
        results = {}
        for name in chosen:
            desc, send = channels[name]
            try:
                ok, detail = send(message if name != "telegram" or level == 0 else f"🔔 {message}")
            except Exception as e:
                ok, detail = False, str(e)
            results[name] = (bool(ok), (detail or "")[:200])
        delivered = [n for n, (ok, _) in results.items() if ok]
        state = load_state()
        state["sent"].append({"t": now.isoformat(timespec="seconds"), "task": task["id"], "level": level,
                              "channels": delivered, "message": message})
        _save_state(state)
    if delivered:
        task_ledger.record_contact(task["id"], now)
    report = "; ".join(f"{n}: {'gitti' if ok else 'olmadı (' + d + ')'}" for n, (ok, d) in results.items())
    if not delivered:
        return ToolResult(False, error=f"hiçbir kanaldan ulaşılamadı: {report}")
    left = MAX_CONTACTS_PER_TASK - len(contacts_since_user(task_ledger._find(task_ledger.load(), task["id"]) or task,
                                                          last_user))
    return ToolResult(True, f"kademe {level}: {report}. Bu görev için kalan temas hakkı: {max(0, left)}. "
                            f"Bir sonraki deneme en erken {MIN_GAP_MIN} dk sonra.")


def agent_tools(clock: Callable[[], datetime.datetime] = datetime.datetime.now,
                last_user_fn: Callable[[], Optional[datetime.datetime]] = _last_user_activity) -> list:
    def run(args):
        return reach(str(args.get("task") or ""), str(args.get("message") or ""), clock(),
                     extra_channel=str(args.get("channel") or "").strip(), last_user=last_user_fn())

    def describe_channels():
        names = ", ".join(BUILTIN)
        return (f"Kanallar kademeyle açılır (ilk temas Telegram, cevap gelmezse bildirim, sonra ses; kendi onaylı "
                f"kanalların 2. temastan itibaren 'channel' ile eklenebilir). Yerleşik: {names}")

    return [
        Tool("reach_user",
             "Kullanıcıyı BEKLEYEN bir görev için ona ulaşır; cevap gelmezse sonraki denemede daha fazla kanal "
             "kullanılır. Sınırları kod uygular (görev başına 3 temas, arada 2 saat, gece yok). Kullandıysan "
             "final'e SESSİZ yaz (mesaj zaten gitti). " + describe_channels(),
             {"task": "görev numarası (#ab12) ya da başlığı", "message": "kullanıcıya gidecek kısa mesaj",
              "channel": "isteğe bağlı ek kanal adı (kendi kanalların)"},
             run, REVERSIBLE),
        Tool("reach_status", "Ulaşma durumunu gösterir: /sus açık mı, bugün kaç kez ulaştın, kullanılabilir kanallar",
             {}, lambda a: ToolResult(True, status_text(clock())), 0),
    ]


def status_text(now: datetime.datetime) -> str:
    state = load_state()
    today = [s for s in state.get("sent", []) if (_parse(s.get("t")) or now).date() == now.date()]
    custom = ", ".join((_custom_channels() or {}).keys()) or "(yok)"
    return (f"ulaşma: {'KAPALI (/sus)' if state.get('paused') else 'açık'}; bugün {len(today)}/{MAX_PER_DAY}; "
            f"yerleşik kanallar: {', '.join(BUILTIN)}; kendi kanalların: {custom}")
