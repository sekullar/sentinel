"""
Sentinel Agent Runtime - Görev defteri (core/agent/tasks.py)

Ajanın uzun süren işleri: bir hedef, adımlar, ilerleme notları, durum ve "bir sonraki bakış" zamanı.
Hatırlatmadan farkı: hatırlatma "şu saatte uyan" der ve kapanır; görev, bitene ya da iptal edilene kadar
yaşar, her uyanışta nerede kaldığını gösterir ve engel çıkınca kimi beklediğini kaydeder.

Kurallar KODDA:
- En fazla MAX_ACTIVE açık görev; ajan sınırsız iş biriktiremez.
- Durum geçişleri sabit bir kümeden; bilinmeyen durum reddedilir.
- Bir sonraki bakış CHECK_RANGE_MIN aralığına sıkıştırılır.
- Bir görevin kullanıcıya kaç kez temas ettiği (contacts) kodla sayılır; tırmanma kapısı bunu okuyacak.
- Bitmiş/iptal görevler bir süre arşivde kalır, sonra düşer.

Veri: agent_data/tasks.json (kişisel, .gitignore'da).
"""
import datetime
import json
import os
import threading
import uuid
from typing import Callable, Optional

from core.agent.tools import READ, Tool, ToolResult

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = os.path.join(ROOT, "agent_data")
FILE_NAME = "tasks.json"

MAX_ACTIVE = 8
MAX_STEPS = 10
MAX_NOTES = 12
NOTE_CHARS = 300
TITLE_CHARS = 120
CHECK_RANGE_MIN = (10, 7 * 24 * 60)      # 10 dk - 7 gün
ARCHIVE_KEEP_DAYS = 14

ACTIVE = "active"               # ajan ilerletiyor
WAITING_USER = "waiting_user"   # kullanıcıdan bir şey bekleniyor (cevap, onay, bilgi)
BLOCKED = "blocked"             # dış bir engel var (araç çalışmıyor, zaman gelmedi...)
DONE = "done"
CANCELLED = "cancelled"
OPEN_STATUSES = {ACTIVE, WAITING_USER, BLOCKED}
ALL_STATUSES = OPEN_STATUSES | {DONE, CANCELLED}
STATUS_TR = {ACTIVE: "devam ediyor", WAITING_USER: "kullanıcıyı bekliyor", BLOCKED: "engelli",
             DONE: "bitti", CANCELLED: "iptal"}

_lock = threading.RLock()


# ---------------------------------------------------------------------------
# Depolama
# ---------------------------------------------------------------------------
def _path() -> str:
    return os.path.join(DATA_DIR, FILE_NAME)


def _iso(t: datetime.datetime) -> str:
    return t.isoformat(timespec="seconds")


def _parse(value) -> Optional[datetime.datetime]:
    try:
        return datetime.datetime.fromisoformat(value) if value else None
    except (TypeError, ValueError):
        return None


def load() -> list:
    try:
        with open(_path(), "r", encoding="utf-8") as f:
            rows = json.load(f)
        return rows if isinstance(rows, list) else []
    except Exception:
        return []


def _save(rows: list, now: datetime.datetime) -> None:
    cutoff = now - datetime.timedelta(days=ARCHIVE_KEEP_DAYS)
    rows = [r for r in rows if r.get("status") in OPEN_STATUSES or (_parse(r.get("updated")) or now) >= cutoff]
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = _path() + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)
    os.replace(tmp, _path())


def _find(rows: list, ref: str) -> Optional[dict]:
    ref = (ref or "").strip().lstrip("#").lower()
    if not ref:
        return None
    for r in rows:
        if r["id"] == ref:
            return r
    matches = [r for r in rows if r.get("status") in OPEN_STATUSES and ref in r["title"].lower()]
    return matches[0] if len(matches) == 1 else None


def _clamp_check(minutes, now: datetime.datetime) -> Optional[str]:
    if minutes in (None, ""):
        return None
    try:
        value = float(minutes)
    except (TypeError, ValueError):
        raise ValueError("check_in_minutes sayı olmalı")
    lo, hi = CHECK_RANGE_MIN
    value = max(lo, min(hi, value))
    return _iso(now + datetime.timedelta(minutes=value))


def _split_steps(steps) -> list:
    if isinstance(steps, list):
        items = [str(s) for s in steps]
    else:
        items = str(steps or "").replace("\n", ";").split(";")
    return [{"text": s.strip()[:200], "done": False} for s in items if s.strip()][:MAX_STEPS]


# ---------------------------------------------------------------------------
# İşlemler
# ---------------------------------------------------------------------------
def open_tasks() -> list:
    return [r for r in load() if r.get("status") in OPEN_STATUSES]


def create(title: str, now: datetime.datetime, goal: str = "", steps="", check_in_minutes=None,
           origin: str = "agent") -> dict:
    title = (title or "").strip()[:TITLE_CHARS]
    if not title:
        raise ValueError("title boş olamaz")
    with _lock:
        rows = load()
        opened = [r for r in rows if r.get("status") in OPEN_STATUSES]
        if len(opened) >= MAX_ACTIVE:
            raise ValueError(f"en fazla {MAX_ACTIVE} açık görev olabilir; önce birini bitir ya da iptal et")
        if any(r["title"].lower() == title.lower() for r in opened):
            raise ValueError(f"'{title}' zaten açık bir görev")
        task = {
            "id": uuid.uuid4().hex[:4],
            "title": title,
            "goal": (goal or "").strip()[:NOTE_CHARS],
            "status": ACTIVE,
            "steps": _split_steps(steps),
            "notes": [],
            "waiting_for": "",
            "next_check": _clamp_check(check_in_minutes, now),
            "contacts": [],             # kullanıcıya bu görev için gönderilen mesajların zamanları
            "origin": origin,
            "created": _iso(now),
            "updated": _iso(now),
        }
        while any(r["id"] == task["id"] for r in rows):
            task["id"] = uuid.uuid4().hex[:4]
        rows.append(task)
        _save(rows, now)
        return task


def update(ref: str, now: datetime.datetime, note: str = "", status: str = "", step_done=None,
           add_steps="", check_in_minutes=None, waiting_for: Optional[str] = None) -> dict:
    with _lock:
        rows = load()
        task = _find(rows, ref)
        if task is None:
            raise LookupError(f"'{ref}' ile eşleşen görev yok")
        if status:
            status = status.strip().lower()
            if status not in ALL_STATUSES:
                raise ValueError(f"geçersiz durum '{status}'; şunlardan biri: {', '.join(sorted(ALL_STATUSES))}")
            task["status"] = status
            if status not in (WAITING_USER, BLOCKED):
                task["waiting_for"] = ""
            if status in (DONE, CANCELLED):
                task["next_check"] = None
        if step_done not in (None, ""):
            try:
                index = int(step_done) - 1
            except (TypeError, ValueError):
                raise ValueError("step_done adım numarası olmalı (1'den başlar)")
            if not 0 <= index < len(task["steps"]):
                raise ValueError(f"görevde {len(task['steps'])} adım var, {step_done}. adım yok")
            task["steps"][index]["done"] = True
        if add_steps:
            room = MAX_STEPS - len(task["steps"])
            task["steps"].extend(_split_steps(add_steps)[:max(0, room)])
        if waiting_for is not None:
            task["waiting_for"] = waiting_for.strip()[:NOTE_CHARS]
        if check_in_minutes not in (None, "") and task["status"] in OPEN_STATUSES:
            task["next_check"] = _clamp_check(check_in_minutes, now)
        if note:
            task["notes"].append({"t": _iso(now), "text": note.strip()[:NOTE_CHARS]})
            task["notes"] = task["notes"][-MAX_NOTES:]
        task["updated"] = _iso(now)
        _save(rows, now)
        return task


def record_contact(task_id: str, now: datetime.datetime) -> None:
    """Kullanıcıya bu görev için bir mesaj gittiğinde çağrılır (tırmanma kapısı bunu sayar)."""
    with _lock:
        rows = load()
        task = _find(rows, task_id)
        if task is None:
            return
        task["contacts"] = (task.get("contacts", []) + [_iso(now)])[-20:]
        task["updated"] = _iso(now)
        _save(rows, now)


def due(now: datetime.datetime) -> list:
    """Bakış zamanı gelmiş açık görevler."""
    return [r for r in open_tasks() if (_parse(r.get("next_check")) or now + datetime.timedelta(days=1)) <= now]


def next_check_at(now: datetime.datetime) -> Optional[datetime.datetime]:
    """En yakın gelecekteki bakış zamanı (companion uyanışını buna göre öne çeker)."""
    times = [_parse(r.get("next_check")) for r in open_tasks()]
    return min((t for t in times if t and t > now), default=None)


# ---------------------------------------------------------------------------
# Bağlam metni
# ---------------------------------------------------------------------------
def _ago(minutes: float) -> str:
    if minutes < 60:
        return f"{int(minutes)} dk"
    if minutes < 48 * 60:
        return f"{minutes / 60:.0f} saat"
    return f"{minutes / 1440:.0f} gün"


def render_task(task: dict, now: datetime.datetime, detail: bool = True) -> str:
    done = sum(1 for s in task["steps"] if s["done"])
    head = f"[#{task['id']}] {task['title']} — {STATUS_TR.get(task['status'], task['status'])}"
    if task["steps"]:
        head += f", adım {done}/{len(task['steps'])}"
    check = _parse(task.get("next_check"))
    if check:
        delta = (check - now).total_seconds() / 60
        head += f", bakış: {'ŞİMDİ (zamanı geldi)' if delta <= 0 else _ago(delta) + ' sonra'}"
    if not detail:
        return head
    lines = [head]
    if task.get("goal"):
        lines.append(f"  amaç: {task['goal']}")
    if task.get("waiting_for"):
        lines.append(f"  beklenen: {task['waiting_for']}")
    for i, s in enumerate(task["steps"], 1):
        lines.append(f"  {i}. [{'x' if s['done'] else ' '}] {s['text']}")
    for n in task["notes"][-3:]:
        when = _parse(n["t"]) or now
        lines.append(f"  not ({_ago(max(0, (now - when).total_seconds() / 60))} önce): {n['text']}")
    contacts = task.get("contacts", [])
    if contacts:
        last = _parse(contacts[-1]) or now
        lines.append(f"  bu görev için kullanıcıya {len(contacts)} kez yazdın, sonuncusu "
                     f"{_ago(max(0, (now - last).total_seconds() / 60))} önce")
    return "\n".join(lines)


def render_open(now: datetime.datetime, detail: bool = True) -> str:
    rows = open_tasks()
    if not rows:
        return "(açık görev yok)"
    due_ids = {r["id"] for r in due(now)}
    rows.sort(key=lambda r: (r["id"] not in due_ids, r["status"] != ACTIVE, r.get("created", "")))
    return "\n".join(render_task(r, now, detail) for r in rows)


# ---------------------------------------------------------------------------
# Ajan araçları (hepsi yalnız Sentinel'in kendi defterini değiştirir: okuma seviyesinde)
# ---------------------------------------------------------------------------
TOOL_NAMES = {"task_create", "task_update", "task_list"}


def agent_tools(clock: Callable[[], datetime.datetime] = datetime.datetime.now) -> list:
    def _s(args, name):
        value = args.get(name)
        return "" if value is None else str(value).strip()

    def create_tool(args):
        try:
            task = create(_s(args, "title"), clock(), goal=_s(args, "goal"), steps=args.get("steps") or "",
                          check_in_minutes=args.get("check_in_minutes"), origin=_s(args, "origin") or "agent")
        except ValueError as e:
            return ToolResult(False, error=str(e))
        return ToolResult(True, "görev açıldı:\n" + render_task(task, clock()))

    def update_tool(args):
        try:
            task = update(_s(args, "task"), clock(), note=_s(args, "note"), status=_s(args, "status"),
                          step_done=args.get("step_done"), add_steps=args.get("add_steps") or "",
                          check_in_minutes=args.get("check_in_minutes"),
                          waiting_for=args.get("waiting_for") if "waiting_for" in args else None)
        except LookupError as e:
            return ToolResult(False, error=f"{e}. Açık görevler:\n{render_open(clock(), detail=False)}")
        except ValueError as e:
            return ToolResult(False, error=str(e))
        return ToolResult(True, "güncellendi:\n" + render_task(task, clock()))

    def list_tool(_args):
        return ToolResult(True, render_open(clock()))

    return [
        Tool("task_create",
             "Birden fazla adım ya da zaman isteyen bir işi görev defterine açar (kullanıcı 'şunu takip et/hallet' "
             "dediğinde ya da kendin uzun bir işe giriştiğinde). Tek seferlik basit işler için açma",
             {"title": "kısa başlık", "goal": "neden/ne olunca bitmiş sayılır", "steps": "adımlar, ';' ile ayrılmış",
              "check_in_minutes": "ne zaman tekrar bakacaksın (dakika, isteğe bağlı)"},
             create_tool, READ),
        Tool("task_update",
             "Görevi ilerletir: not ekler, adımı tamamlar, durumu değiştirir (active/waiting_user/blocked/done/"
             "cancelled), bir sonraki bakış zamanını kurar. Görevde ilerleme olduysa MUTLAKA not düş",
             {"task": "görev numarası (#ab12) ya da başlığı", "note": "ne oldu", "status": "yeni durum (isteğe bağlı)",
              "step_done": "tamamlanan adım numarası", "add_steps": "yeni adımlar, ';' ile",
              "waiting_for": "kullanıcıdan/dışarıdan ne bekleniyor", "check_in_minutes": "tekrar bakış (dakika)"},
             update_tool, READ),
        Tool("task_list", "Açık görevleri ve nerede kaldığını gösterir", {}, list_tool, READ),
    ]
