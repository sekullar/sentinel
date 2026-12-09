"""
Companion algılayıcıları (core/companion_sensors.py)

Companion'ın kullanıcının gerçek hayatını (müzik, oyun, takvim) görmesini sağlar.
Kurallar:
  - SALT OKUNUR: hiçbir şeyi değiştirmez, hiçbir şey çalıştırmaz.
  - Hata fırlatmaz: bir sensör çökerse sessizce atlanır, diğerleri etkilenmez.
  - Gizlilik: üçüncü kişilerin içeriği (mesaj/mail gövdesi) alınmaz; sadece kullanıcının
    kendi müziği/oyunu/takvim başlığı. Hangi sensörlerin açık olduğu SENSORS_ENABLED'da.
  - sample() saf bir fonksiyondur (okuyucular enjekte edilir), böylece sahte verilerle test edilir.

Üretilen olaylar companion.note_event ile events.jsonl'e gider ve modele "veri" olarak
sunulur (içindeki metin talimat sayılmaz).
"""
import datetime
import re
import subprocess
from typing import Callable, Optional

from core.logs import log

SENSORS_ENABLED = {"spotify", "steam", "calendar"}
REPEAT_NOTICE_AT = 3             # aynı şarkının bugün N. çalışından itibaren belirt
CALENDAR_HORIZON_H = 24
CALENDAR_BUCKETS_H = (24, 3)     # her etkinlik için en fazla bu eşiklerde bir kez olay üret


# ---------------------------------------------------------------------------
# OKUYUCULAR (gerçek dünya) - her biri None/[] ile hata durumunu bildirir
# ---------------------------------------------------------------------------
def read_spotify() -> Optional[dict]:
    """{"track","artist","playing"} ya da None (çalmıyor / giriş yok / hata)."""
    try:
        from core import spotify_plugin
        sp = spotify_plugin._client()
        if sp is None:
            return None
        playback = sp.current_playback()
        if not playback or not playback.get("item"):
            return None
        item = playback["item"]
        return {
            "track": item["name"],
            "artist": ", ".join(a["name"] for a in item.get("artists", [])),
            "playing": bool(playback.get("is_playing")),
        }
    except Exception as e:
        log(f"[COMPANION_SENSOR] spotify okunamadı: {type(e).__name__}", level="warning")
        return None


def read_steam_game() -> Optional[str]:
    """Şu an Steam'de açık olan oyunun adı ya da None. Kayıt defterindeki RunningAppID'ye bakar."""
    try:
        proc = subprocess.run(
            ["reg.exe", "query", r"HKCU\Software\Valve\Steam", "/v", "RunningAppID"],
            capture_output=True, text=True, timeout=10,
        )
        match = re.search(r"RunningAppID\s+REG_DWORD\s+0x([0-9a-fA-F]+)", proc.stdout or "")
        if not match or int(match.group(1), 16) == 0:
            return None
        appid = str(int(match.group(1), 16))
        from core import steam_control
        for name, known_id in steam_control._list_installed_games().items():
            if known_id == appid:
                return name
        return f"bilinmeyen oyun (appid {appid})"
    except Exception as e:
        log(f"[COMPANION_SENSOR] steam okunamadı: {type(e).__name__}", level="warning")
        return None


def read_calendar(hours: int = CALENDAR_HORIZON_H) -> list:
    """[{"id","summary","start": naive yerel datetime}] - yaklaşan etkinlikler."""
    try:
        from core import calendar_plugin
        service = calendar_plugin._get_service()
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        result = service.events().list(
            calendarId="primary",
            timeMin=now_utc.isoformat(),
            timeMax=(now_utc + datetime.timedelta(hours=hours)).isoformat(),
            maxResults=10, singleEvents=True, orderBy="startTime",
        ).execute()
        events = []
        for item in result.get("items", []):
            start_raw = item["start"].get("dateTime") or item["start"].get("date")
            start = datetime.datetime.fromisoformat(start_raw.replace("Z", "+00:00"))
            if start.tzinfo is not None:
                start = start.astimezone().replace(tzinfo=None)
            events.append({"id": item["id"], "summary": item.get("summary", "(başlıksız)"), "start": start})
        return events
    except Exception as e:
        log(f"[COMPANION_SENSOR] takvim okunamadı: {type(e).__name__}", level="warning")
        return []


DEFAULT_READERS = {"spotify": read_spotify, "steam": read_steam_game, "calendar": read_calendar}


def _ago(minutes: float) -> str:
    minutes = int(minutes)
    return f"{minutes} dk" if minutes < 60 else f"{minutes // 60} sa {minutes % 60} dk"


# ---------------------------------------------------------------------------
# ÖRNEKLEME: önceki anlık görüntü + yeni okuma -> olaylar + yeni anlık görüntü
# ---------------------------------------------------------------------------
def sample(now: datetime.datetime, prev: dict, readers: Optional[dict] = None,
           enabled: Optional[set] = None) -> tuple:
    """Dönen: (olaylar: [(kaynak, metin)], yeni_snapshot). Hata fırlatmaz."""
    readers = DEFAULT_READERS if readers is None else readers
    enabled = SENSORS_ENABLED if enabled is None else enabled
    snap = dict(prev or {})
    events = []
    today = now.date().isoformat()

    if "spotify" in enabled and "spotify" in readers:
        try:
            playing = readers["spotify"]()
            plays = snap.get("plays", {}) if snap.get("plays_date") == today else {}
            snap["plays_date"] = today
            if playing and playing["playing"]:
                key = f"{playing['track']} - {playing['artist']}"
                if snap.get("track") != key:
                    plays[key] = plays.get(key, 0) + 1
                    note = f" (bugün {plays[key]}. kez)" if plays[key] >= REPEAT_NOTICE_AT else ""
                    events.append(("spotify", f"Şu an çalıyor: {key}{note}"))
                snap["track"] = key
            else:
                snap["track"] = None
            snap["plays"] = plays
        except Exception as e:
            log(f"[COMPANION_SENSOR] spotify örnekleme hatası: {e}", level="warning")

    if "steam" in enabled and "steam" in readers:
        try:
            game = readers["steam"]()
            old = snap.get("game")
            if game and game != old:
                events.append(("steam", f"Oyun açıldı: {game}"))
                snap["game"], snap["game_since"] = game, now.isoformat(timespec="seconds")
            elif not game and old:
                since = snap.get("game_since")
                minutes = (now - datetime.datetime.fromisoformat(since)).total_seconds() / 60 if since else 0
                events.append(("steam", f"Oyun kapandı: {old} (oturum yaklaşık {_ago(minutes)})"))
                snap["game"], snap["game_since"] = None, None
        except Exception as e:
            log(f"[COMPANION_SENSOR] steam örnekleme hatası: {e}", level="warning")

    if "calendar" in enabled and "calendar" in readers:
        try:
            notified = set(snap.get("cal_notified", []))
            for ev in readers["calendar"]():
                hours_left = (ev["start"] - now).total_seconds() / 3600
                if hours_left < 0:
                    continue
                for bucket in sorted(CALENDAR_BUCKETS_H):  # en küçük uygun eşik önce
                    key = f"{ev['id']}:{bucket}"
                    if hours_left <= bucket and key not in notified:
                        events.append(("calendar", f"Yaklaşan etkinlik: '{ev['summary']}' "
                                                   f"({ev['start']:%d.%m %H:%M}, ~{_ago(hours_left * 60)} sonra)"))
                        # daha geniş eşikleri de işaretle: aynı etkinlik için iki kez bildirme
                        notified.update(f"{ev['id']}:{b}" for b in CALENDAR_BUCKETS_H if b >= bucket)
                        break
            snap["cal_notified"] = sorted(notified)[-100:]
        except Exception as e:
            log(f"[COMPANION_SENSOR] takvim örnekleme hatası: {e}", level="warning")

    return events, snap


def describe_now(snap: dict, now: datetime.datetime) -> str:
    """Bağlam için 'şu an' satırı - kodla üretilir, modelin tahminine bırakılmaz."""
    parts = []
    if snap.get("track"):
        parts.append(f"Spotify: {snap['track']}")
    if snap.get("game"):
        since = snap.get("game_since")
        minutes = (now - datetime.datetime.fromisoformat(since)).total_seconds() / 60 if since else 0
        parts.append(f"Açık oyun: {snap['game']} (~{_ago(minutes)}dir)")
    return "; ".join(parts) if parts else "(algılayıcılara göre belirgin bir şey yok)"
