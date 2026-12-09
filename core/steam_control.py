"""
Steam - oyun başlatma eklentisi.
Resmi bir "oyunu uzaktan başlat" API'si yok; Steam'in kendisi steam://run/<appid>
URI şemasını kullanıyor (masaüstü kısayolları da aynı mekanizmayı tetikliyor).
Appid'yi hardcode etmek yerine appmanifest_*.acf dosyalarından otomatik buluyoruz.
"""
import os
import re
import glob
import platform
import subprocess

# Native Windows ve WSL'den Windows'a bakış - ikisini de dener
CANDIDATE_STEAMAPPS_DIRS = [
    r"C:\Program Files (x86)\Steam\steamapps",
    "/mnt/c/Program Files (x86)/Steam/steamapps",
]


def _parse_library_folders(steamapps_dir: str) -> list[str]:
    """libraryfolders.vdf'i okuyup ek kütüphane yollarını (harici disk vb.) bulur."""
    paths = [steamapps_dir]
    vdf_path = os.path.join(steamapps_dir, "libraryfolders.vdf")
    if not os.path.isfile(vdf_path):
        return paths

    with open(vdf_path, "r", encoding="utf-8", errors="ignore") as f:
        content = f.read()

    for match in re.finditer(r'"path"\s*"([^"]+)"', content):
        raw_path = _to_local_path(match.group(1).replace("\\\\", "\\"))
        extra = os.path.join(raw_path, "steamapps")
        if os.path.isdir(extra) and extra not in paths:
            paths.append(extra)
    return paths


def _to_local_path(windows_path: str) -> str:
    """vdf'teki yollar Windows biçiminde (D:\\SteamLibrary). WSL'den bakarken /mnt/d/SteamLibrary
    olmalı; yoksa C: dışındaki kütüphanelerdeki oyunlar hiç görünmez."""
    m = re.match(r"^([A-Za-z]):[\\/](.*)$", windows_path)
    if platform.system() == "Windows" or not m:
        return windows_path
    return f"/mnt/{m.group(1).lower()}/" + m.group(2).replace("\\", "/")


def _normalize(name: str) -> str:
    """'Battlefield™ V' -> 'battlefield v', 'Counter-Strike 2' -> 'counter strike 2'."""
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", name.lower())).strip()


def _acronym(name: str) -> str:
    """'counter strike 2' -> 'cs2', 'red dead redemption 2' -> 'rdr2' (sayılar olduğu gibi kalır)."""
    return "".join(w if w.isdigit() else w[0] for w in _normalize(name).split())


def find_game(query: str, games: dict) -> "str | None":
    """Kullanıcının dediği isme en uygun yüklü oyun adını bulur: tam/alt dize eşleşmesi, sonra kısaltma."""
    q = _normalize(query)
    if not q:
        return None
    for name in games:
        n = _normalize(name)
        if q == n:
            return name
    for name in games:
        n = _normalize(name)
        if q in n or n in q:
            return name
    compact = q.replace(" ", "")
    for name in games:
        if compact == _acronym(name):
            return name
    if len(compact) >= 3:   # 'spiderman' -> 'marvel s spider man remastered'
        for name in games:
            if compact in _normalize(name).replace(" ", ""):
                return name
    return None


def list_games(query: str = "") -> str:
    games = _list_installed_games()
    if not games:
        return "ERROR: Steam kütüphanesi bulunamadı (steamapps klasörü tespit edilemedi)"
    return f"{len(games)} yüklü oyun: " + ", ".join(sorted(games))


def _list_installed_games() -> dict[str, str]:
    """{oyun_adi_kucuk_harf: appid} sözlüğü döner."""
    games = {}
    for base_dir in CANDIDATE_STEAMAPPS_DIRS:
        if not os.path.isdir(base_dir):
            continue
        for lib_dir in _parse_library_folders(base_dir):
            for manifest in glob.glob(os.path.join(lib_dir, "appmanifest_*.acf")):
                try:
                    with open(manifest, "r", encoding="utf-8", errors="ignore") as f:
                        content = f.read()
                except OSError:
                    continue
                appid_match = re.search(r'"appid"\s*"(\d+)"', content)
                name_match = re.search(r'"name"\s*"([^"]+)"', content)
                if appid_match and name_match:
                    games[name_match.group(1).lower()] = appid_match.group(1)
    return games


def launch_game(game_name: str) -> str:
    """
    Verilen isme en yakın eşleşen yüklü oyunu bulup steam://run/<appid> ile başlatır.
    """
    games = _list_installed_games()
    if not games:
        return "ERROR: Steam kütüphanesi bulunamadı (steamapps klasörü tespit edilemedi)"

    match = find_game(game_name, games)

    if not match:
        return (f"ERROR: empty_result - '{game_name}' kütüphanede bulunamadı. "
                f"Yüklü oyunların tamamı: {', '.join(sorted(games))}")

    appid = games[match]
    uri = f"steam://run/{appid}"

    try:
        if platform.system() == "Windows":
            os.startfile(uri)
        else:
            # WSL içinden Windows'a - cmd.exe üzerinden URI'yi tetikle. cwd bir Windows klasörü olmalı:
            # proje \\wsl.localhost\... (UNC) yolunda çalışınca cmd.exe CLI'ye "UNC paths are not
            # supported" uyarısı basıyordu.
            subprocess.run(["cmd.exe", "/c", "start", "", uri], check=True, cwd="/mnt/c",
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        return f"ERROR: oyun başlatılamadı ({e})"

    return f"'{match}' başlatıldı (Steam appid: {appid})."