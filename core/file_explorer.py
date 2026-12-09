"""
Sentinel - İzinli Klasörlerde Dosya Gezinme (file_explorer.py)

SENTINEL_ALLOWED_DIRECTORIES ortam değişkeninde (virgülle ayrılmış mutlak
yollar) tanımlı klasörler ve alt klasörleriyle sınırlı; roots/list/find/
read/search/create/write/append/delete/restore/trash işlemlerini tek bir
explore(query) girişinden yönlendirir.

Path doğrulama (allowed_dirs / resolve_allowed_path) burada tanımlı ve
core/file_sender.py bunu DOĞRUDAN buradan import ediyor - aynı mantığı iki
yerde ayrı ayrı yazmıyoruz, "izinli" tanımının iki modülde birbirinden
sapması (güvenlik açığı riski) böylece engellenmiş oluyor.

SİLME GÜVENLİK AĞI: delete/write (üzerine yazma) hiçbir zaman veriyi gerçekten
yok etmiyor - her ikisi de eski içeriği izinli kökün altındaki .silindi/
klasörüne, bir manifest.json ile birlikte taşıyor. 30 gün boyunca 'restore'
ile geri alınabilir, sonrasında otomatik temizleniyor (her explore() çağrısında
tetiklenen ucuz bir kontrol - ayrı bir zamanlayıcıya gerek yok).

ONAY KAPISI: main.py'ye dokunmadan gerçek bir onay adımı eklemek için delete
ve write (dosya zaten varsa, yani üzerine yazma) artık HEMEN uygulanmıyor.
İlk çağrı bellekte (_PENDING, süresiz, sadece process ömrü boyunca) bir
kayıt oluşturup bir token döner ve modele "kullanıcıya sor, onaylarsa
confirm|<token> çağır" der. Gerçek işlem sadece confirm|<token> ile
tetiklenir; cancel|<token> ile de vazgeçilebilir. create ve append yıkıcı
olmadığı için (var olmayan bir dosyaya yazar / sona ekler) bu kapıdan
geçmez, doğrudan uygulanır - aynı şekilde write eğer dosya henüz yoksa
(fiilen create gibi davranıyorsa) da onaya takılmaz.
"""
import fnmatch
import json
import os
import shutil
import time
import uuid
from datetime import datetime

# Onay bekleyen delete/write işlemleri: token -> {"action", "real_path",
# "orig_path", "content"}. Süresiz - sadece confirm/cancel ile temizlenir.
# Process yeniden başlarsa (yani main.py'nin oturumu biterse) da temizlenmiş
# olur, bu istenen bir davranış (eski bir onay bekletmesi sürüncemede kalmasın).
_PENDING = {}

ALLOWED_DIRS_ENV = "SENTINEL_ALLOWED_DIRECTORIES"

# read/search'ün içeriğine bakacağı, "metin dosyası" saydığımız uzantılar.
# NOT: bu sadece READ/SEARCH için bir sınır - create/write/append'te KASITLI
# olarak uzantı kısıtlaması yok (kullanıcı tercihi).
TEXT_EXTENSIONS = {
    ".txt", ".md", ".py", ".json", ".csv", ".log", ".yaml", ".yml",
    ".xml", ".ini", ".cfg", ".js", ".ts", ".html", ".css", ".sh",
}

MAX_READ_BYTES = 200 * 1024       # read için tek dosya üst sınırı
MAX_FIND_RESULTS = 200
MAX_SEARCH_RESULTS = 100

TRASH_DIRNAME = ".silindi"
TRASH_RETENTION_DAYS = 30
MANIFEST_FILENAME = "manifest.json"


# ---------------------------------------------------------------------------
# ORTAK DOĞRULAMA (file_sender.py da bunu import ediyor)
# ---------------------------------------------------------------------------
def allowed_dirs() -> list:
    raw = os.environ.get(ALLOWED_DIRS_ENV, "")
    return [os.path.realpath(p.strip()) for p in raw.split(",") if p.strip()]


def resolve_allowed_path(requested_path: str) -> str:
    """requested_path'i normalize eder, izinli klasörlerden birinin altında
    olduğunu doğrular. Değilse ValueError fırlatır."""
    real_path = os.path.realpath(requested_path)
    roots = allowed_dirs()

    if not roots:
        raise ValueError(f"{ALLOWED_DIRS_ENV} ayarlı değil")

    for root in roots:
        if real_path == root or real_path.startswith(root + os.sep):
            return real_path

    raise ValueError(f"'{requested_path}' izinli klasörlerin dışında")


def _root_for_path(real_path: str) -> str:
    for root in allowed_dirs():
        if real_path == root or real_path.startswith(root + os.sep):
            return root
    raise ValueError("izinli klasörlerin dışında")


# ---------------------------------------------------------------------------
# ÇÖP KUTUSU (delete ve write'ın üzerine-yazma öncesi yedeklemesi için ortak)
# ---------------------------------------------------------------------------
def _trash_dir_for_root(root: str) -> str:
    d = os.path.join(root, TRASH_DIRNAME)
    os.makedirs(d, exist_ok=True)
    return d


def _manifest_path(root: str) -> str:
    return os.path.join(_trash_dir_for_root(root), MANIFEST_FILENAME)


def _load_manifest(root: str) -> dict:
    path = _manifest_path(root)
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return {}


def _save_manifest(root: str, manifest: dict) -> None:
    with open(_manifest_path(root), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)


def _cleanup_old_trash() -> None:
    """30 günden eski çöp kutusu kayıtlarını hem diskten hem manifest'ten
    siler. Ayrı bir zamanlayıcı yok - her explore() çağrısında tetiklenir,
    maliyeti sadece birkaç dosya/JSON okuma kadar, ihmal edilebilir."""
    cutoff = time.time() - TRASH_RETENTION_DAYS * 86400
    for root in allowed_dirs():
        manifest = _load_manifest(root)
        changed = False
        for key, entry in list(manifest.items()):
            if entry.get("deleted_at", 0) < cutoff:
                trashed_path = os.path.join(_trash_dir_for_root(root), key)
                try:
                    os.remove(trashed_path)
                except OSError:
                    pass
                del manifest[key]
                changed = True
        if changed:
            _save_manifest(root, manifest)


def _move_to_trash(real_path: str) -> str:
    """real_path'i çöp kutusuna taşır, manifest'e kaydeder, trash key'i döner."""
    root = _root_for_path(real_path)
    rel = os.path.relpath(real_path, root)
    ts = int(time.time())
    trash_key = f"{ts}__{rel.replace(os.sep, '__')}"
    trash_path = os.path.join(_trash_dir_for_root(root), trash_key)
    shutil.move(real_path, trash_path)

    manifest = _load_manifest(root)
    manifest[trash_key] = {"original": real_path, "deleted_at": ts}
    _save_manifest(root, manifest)
    return trash_key


# ---------------------------------------------------------------------------
# YARDIMCILAR
# ---------------------------------------------------------------------------
def _human_size(num_bytes: int) -> str:
    size = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024:
            return f"{size:.0f}{unit}" if unit == "B" else f"{size:.1f}{unit}"
        size /= 1024
    return f"{size:.1f}TB"


def _format_entry(full_path: str) -> str:
    """list/find'in tek bir satırını üretir: tip, (dosyaysa) boyut+tarih,
    ve HER ZAMAN tam yol - model bir sonraki turda bu yolu doğrudan
    kopyalayabilsin, kendi kendine path birleştirmek zorunda kalmasın."""
    name = os.path.basename(full_path)

    if os.path.isdir(full_path):
        return f"[KLASÖR] {name}  ->  {full_path}"

    try:
        stat = os.stat(full_path)
        size = _human_size(stat.st_size)
        mtime = datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M")
        return f"[DOSYA]  {name}  |  {size}  |  {mtime}  ->  {full_path}"
    except OSError:
        return f"[DOSYA]  {name}  ->  {full_path}"


# ---------------------------------------------------------------------------
# OKUMA İŞLEMLERİ (değişmedi)
# ---------------------------------------------------------------------------
def _roots() -> str:
    roots = allowed_dirs()
    if not roots:
        return f"ERROR: {ALLOWED_DIRS_ENV} ayarlı değil"
    return "İzinli klasörler:\n" + "\n".join(f"- {r}" for r in roots)


def _list_dir(path: str) -> str:
    if not path:
        return "ERROR: klasör yolu belirtilmedi"

    try:
        real_path = resolve_allowed_path(path)
    except ValueError as e:
        return f"ERROR: {e}"

    if not os.path.isdir(real_path):
        return f"ERROR: '{path}' bir klasör değil (ya da bulunamadı)"

    try:
        entries = sorted(os.listdir(real_path))
    except OSError as e:
        return f"ERROR: klasör okunamadı ({e})"

    # Çöp kutusu klasörünü normal listelemede gösterme - kafa karıştırmasın
    entries = [e for e in entries if e != TRASH_DIRNAME]

    if not entries:
        return f"'{real_path}' boş."

    full_paths = [os.path.join(real_path, e) for e in entries]
    dirs = [p for p in full_paths if os.path.isdir(p)]
    files = [p for p in full_paths if not os.path.isdir(p)]

    lines = [_format_entry(p) for p in dirs] + [_format_entry(p) for p in files]
    return f"'{real_path}' içeriği ({len(lines)} öğe):\n" + "\n".join(lines)


def _find(folder: str, pattern: str) -> str:
    folder = folder.strip()
    fallback_note = ""

    if not folder:
        return "ERROR: klasör yolu belirtilmedi"

    if folder == "-":
        search_roots = allowed_dirs()
        if not search_roots:
            return f"ERROR: {ALLOWED_DIRS_ENV} ayarlı değil"
    else:
        try:
            search_roots = [resolve_allowed_path(folder)]
            if not os.path.isdir(search_roots[0]):
                raise ValueError(f"'{folder}' bir klasör değil (ya da bulunamadı)")
        except ValueError:
            search_roots = allowed_dirs()
            if not search_roots:
                return f"ERROR: {ALLOWED_DIRS_ENV} ayarlı değil"
            fallback_note = f"(Not: verdiğin '{folder}' geçerli/izinli bir klasör değildi, bunun yerine TÜM izinli klasörlerde arandı)\n"

    pattern = pattern.strip() or "*"
    has_wildcard = any(ch in pattern for ch in "*?[")

    if has_wildcard:
        matcher = lambda name: fnmatch.fnmatch(name.lower(), pattern.lower())
    else:
        term = pattern.lower()
        matcher = lambda name: term in os.path.splitext(name)[0].lower() or term in name.lower()

    matches = []

    for root in search_roots:
        for dirpath, dirnames, filenames in os.walk(root):
            if TRASH_DIRNAME in dirnames:
                dirnames.remove(TRASH_DIRNAME)

            for name in list(dirnames) + filenames:
                if matcher(name):
                    matches.append(os.path.join(dirpath, name))
                    if len(matches) >= MAX_FIND_RESULTS:
                        break
            if len(matches) >= MAX_FIND_RESULTS:
                break
        if len(matches) >= MAX_FIND_RESULTS:
            break

    if not matches:
        where = "tüm izinli klasörlerde" if (folder == "-" or fallback_note) else f"'{search_roots[0]}' altında"
        return f"{fallback_note}empty_result: '{pattern}' ile {where} bulunamadı"

    lines = [_format_entry(p) for p in sorted(set(matches))]
    suffix = " (limit doldu, daha fazla sonuç olabilir)" if len(matches) >= MAX_FIND_RESULTS else ""
    return f"{fallback_note}{len(lines)} sonuç bulundu{suffix}:\n" + "\n".join(lines)


def _read(path: str) -> str:
    if not path:
        return "ERROR: dosya yolu belirtilmedi"

    try:
        real_path = resolve_allowed_path(path)
    except ValueError as e:
        return f"ERROR: {e}"

    if not os.path.isfile(real_path):
        return f"ERROR: '{path}' bir dosya değil (ya da bulunamadı)"

    ext = os.path.splitext(real_path)[1].lower()
    if ext not in TEXT_EXTENSIONS:
        return f"ERROR: desteklenmeyen dosya türü '{ext}' (bu araç sadece düz metin dosyalarını okuyabilir)"

    size = os.path.getsize(real_path)
    try:
        with open(real_path, "r", encoding="utf-8", errors="strict") as f:
            content = f.read(MAX_READ_BYTES)
    except UnicodeDecodeError:
        return f"ERROR: '{path}' metin olarak okunamadı (ikili/desteklenmeyen kodlama)"
    except OSError as e:
        return f"ERROR: dosya okunamadı ({e})"

    truncated_note = ""
    if size > MAX_READ_BYTES:
        truncated_note = f"\n\n[NOT: dosya {_human_size(size)}, sadece ilk {_human_size(MAX_READ_BYTES)} gösteriliyor]"

    return f"'{real_path}' içeriği:\n{content}{truncated_note}"


def _search_text(folder: str, term: str) -> str:
    if not folder:
        return "ERROR: klasör yolu belirtilmedi"
    if not term.strip():
        return "ERROR: aranacak ifade belirtilmedi"

    try:
        real_folder = resolve_allowed_path(folder)
    except ValueError as e:
        return f"ERROR: {e}"

    if not os.path.isdir(real_folder):
        return f"ERROR: '{folder}' bir klasör değil (ya da bulunamadı)"

    term_lower = term.strip().lower()
    results = []

    for dirpath, dirnames, filenames in os.walk(real_folder):
        if TRASH_DIRNAME in dirnames:
            dirnames.remove(TRASH_DIRNAME)

        for name in filenames:
            if os.path.splitext(name)[1].lower() not in TEXT_EXTENSIONS:
                continue
            full_path = os.path.join(dirpath, name)
            try:
                with open(full_path, "r", encoding="utf-8", errors="ignore") as f:
                    for lineno, line in enumerate(f, start=1):
                        if term_lower in line.lower():
                            results.append(f"{full_path}:{lineno}: {line.strip()[:200]}")
                            if len(results) >= MAX_SEARCH_RESULTS:
                                break
            except OSError:
                continue
            if len(results) >= MAX_SEARCH_RESULTS:
                break
        if len(results) >= MAX_SEARCH_RESULTS:
            break

    if not results:
        return f"empty_result: '{term}' ifadesi '{real_folder}' altındaki metin dosyalarında bulunamadı"

    suffix = " (limit doldu, daha fazla sonuç olabilir)" if len(results) >= MAX_SEARCH_RESULTS else ""
    return f"{len(results)} eşleşme bulundu{suffix}:\n" + "\n".join(results)


# ---------------------------------------------------------------------------
# ONAY KAPISI (delete ve write/üzerine-yazma için bekleyen işlem kaydı)
# ---------------------------------------------------------------------------
def _create_pending(action: str, real_path: str, orig_path: str, content: str = None) -> str:
    token = uuid.uuid4().hex[:8]
    _PENDING[token] = {
        "action": action,
        "real_path": real_path,
        "orig_path": orig_path,
        "content": content,
    }
    return token


def _confirm(token: str) -> str:
    token = token.strip()
    if not token:
        return "ERROR: token belirtilmedi"

    entry = _PENDING.pop(token, None)
    if not entry:
        return f"ERROR: '{token}' geçerli bir onay token'ı değil (yanlış, zaten kullanılmış ya da process yeniden başlamış olabilir)"

    if entry["action"] == "delete":
        return _execute_delete(entry["real_path"], entry["orig_path"])
    elif entry["action"] == "write":
        return _execute_write(entry["real_path"], entry["content"])
    return f"ERROR: bilinmeyen bekleyen işlem türü '{entry['action']}'"


def _cancel(token: str) -> str:
    token = token.strip()
    if not token:
        return "ERROR: token belirtilmedi"

    entry = _PENDING.pop(token, None)
    if not entry:
        return f"ERROR: '{token}' geçerli bir onay token'ı değil"

    return f"İptal edildi: {entry['action']} - '{entry['real_path']}' (hiçbir şey değişmedi)"


# ---------------------------------------------------------------------------
# YAZMA / SİLME İŞLEMLERİ
# ---------------------------------------------------------------------------
def _execute_write(real_path: str, content: str) -> str:
    """write/üzerine-yazma işleminin onaydan sonra gerçekten uygulanan kısmı."""
    try:
        _move_to_trash(real_path)
    except Exception as e:
        return f"ERROR: eski içerik yedeklenemedi, işlem iptal edildi ({e})"

    try:
        os.makedirs(os.path.dirname(real_path), exist_ok=True)
    except OSError as e:
        return f"ERROR: klasör oluşturulamadı ({e})"

    try:
        with open(real_path, "w", encoding="utf-8") as f:
            f.write(content)
    except OSError as e:
        return f"ERROR: dosya yazılamadı ({e})"

    return f"'{real_path}' üzerine yazıldı (önceki hali 30 gün çöp kutusunda saklanacak)."


def _execute_delete(real_path: str, orig_path: str) -> str:
    """delete işleminin onaydan sonra gerçekten uygulanan kısmı."""
    try:
        _move_to_trash(real_path)
    except Exception as e:
        return f"ERROR: silinemedi ({e})"

    return f"'{real_path}' çöp kutusuna taşındı (30 gün saklanır). Geri almak için: restore|{orig_path}"


def _write_file(mode: str, path: str, content: str) -> str:
    """mode: 'create' (varsa hata, doğrudan uygulanır), 'write' (dosya
    varsa ONAY GEREKİR - üzerine yazmadan önce confirm bekler; dosya yoksa
    fiilen create gibi doğrudan uygulanır), 'append' (sona ekle, dosya
    yoksa hata, doğrudan uygulanır - yıkıcı değil)."""
    if not path:
        return "ERROR: dosya yolu belirtilmedi"

    try:
        real_path = resolve_allowed_path(path)
    except ValueError as e:
        return f"ERROR: {e}"

    exists = os.path.isfile(real_path)

    if mode == "create" and exists:
        return f"ERROR: '{path}' zaten var, üzerine yazmak için 'write' kullan"

    if mode == "append" and not exists:
        return f"ERROR: '{path}' bulunamadı (append için dosya önce var olmalı, oluşturmak için 'create' kullan)"

    if mode == "write" and exists:
        token = _create_pending("write", real_path, path, content=content)
        return (
            f"ONAY GEREKİYOR: '{real_path}' zaten var, bu işlem üzerine yazacak "
            f"(eski hali .silindi/ çöp kutusuna yedeklenir, 30 gün saklanır). "
            f"Kullanıcıya sor ve onaylarsa şunu çağır: confirm|{token} "
            f"(vazgeçerse: cancel|{token})"
        )

    # create, append, ya da var olmayan bir yola 'write' (fiilen create) -
    # hiçbiri mevcut veriyi yok etmiyor, onaya gerek yok.
    try:
        os.makedirs(os.path.dirname(real_path), exist_ok=True)
    except OSError as e:
        return f"ERROR: klasör oluşturulamadı ({e})"

    file_mode = "a" if mode == "append" else "w"
    try:
        with open(real_path, file_mode, encoding="utf-8") as f:
            f.write(content)
    except OSError as e:
        return f"ERROR: dosya yazılamadı ({e})"

    verb = {
        "create": "oluşturuldu",
        "write": "oluşturuldu",
        "append": "sona eklendi",
    }[mode]
    return f"'{real_path}' {verb}."


def _delete(path: str) -> str:
    if not path:
        return "ERROR: dosya yolu belirtilmedi"

    try:
        real_path = resolve_allowed_path(path)
    except ValueError as e:
        return f"ERROR: {e}"

    if not os.path.isfile(real_path):
        return f"ERROR: '{path}' bir dosya değil (ya da bulunamadı) - klasör silme desteklenmiyor"

    token = _create_pending("delete", real_path, path)
    return (
        f"ONAY GEREKİYOR: '{real_path}' silinecek (çöp kutusuna taşınır, 30 gün saklanır). "
        f"Kullanıcıya sor ve onaylarsa şunu çağır: confirm|{token} "
        f"(vazgeçerse: cancel|{token})"
    )


def _restore(path: str) -> str:
    if not path:
        return "ERROR: geri yüklenecek dosya yolu belirtilmedi"

    try:
        real_path = resolve_allowed_path(path)
        root = _root_for_path(real_path)
    except ValueError as e:
        return f"ERROR: {e}"

    if os.path.exists(real_path):
        return f"ERROR: '{path}' zaten mevcut, geri yükleme üzerine yazmaz"

    manifest = _load_manifest(root)
    candidates = [
        (key, entry) for key, entry in manifest.items()
        if entry.get("original") == real_path
    ]
    if not candidates:
        return f"ERROR: empty_result ('{path}' için çöp kutusunda bir kayıt yok)"

    key, entry = max(candidates, key=lambda kv: kv[1].get("deleted_at", 0))
    trash_path = os.path.join(_trash_dir_for_root(root), key)

    try:
        shutil.move(trash_path, real_path)
    except OSError as e:
        return f"ERROR: geri yüklenemedi ({e})"

    del manifest[key]
    _save_manifest(root, manifest)
    return f"'{real_path}' geri yüklendi."


def _trash_list() -> str:
    lines = []
    for root in allowed_dirs():
        manifest = _load_manifest(root)
        for entry in manifest.values():
            deleted_at = datetime.fromtimestamp(entry.get("deleted_at", 0)).strftime("%Y-%m-%d %H:%M")
            lines.append(f"{entry.get('original')}  (silindi: {deleted_at})")

    if not lines:
        return "Çöp kutusu boş."
    return "Çöp kutusundakiler:\n" + "\n".join(lines)


# ---------------------------------------------------------------------------
# GİRİŞ NOKTASI - main.py PLUGIN_SPECS'teki file_explorer bu fonksiyonu çağırır
# ---------------------------------------------------------------------------
def explore(query: str) -> str:
    """
    query formatı main.py'deki prompt ile birebir eşleşir:
      roots|-
      list|/mnt/c/.../Documents
      find|/mnt/c/.../Documents|*.pdf
      read|/mnt/c/.../Documents/notlar.txt
      search|/mnt/c/.../Documents|aranan ifade
      create|/mnt/c/.../yeni.txt|dosya içeriği
      write|/mnt/c/.../var_olan.txt|yeni tam içerik
      append|/mnt/c/.../log.txt|sona eklenecek metin
      delete|/mnt/c/.../silinecek.txt
      restore|/mnt/c/.../geri_getirilecek.txt
      confirm|<token>
      cancel|<token>
      trash|-

    ONAY AKIŞI: delete ve write (dosya zaten varsa) doğrudan uygulanmaz -
    "ONAY GEREKİYOR" mesajıyla bir token döner. Kullanıcıya sorulmadan
    confirm çağrılmamalı; kullanıcı onaylarsa confirm|<token>, vazgeçerse
    cancel|<token> çağrılır. create, append ve dosya henüz yoksa 'write'
    yıkıcı olmadığı için bu adıma takılmadan doğrudan uygulanır.

    NOT: create/write/append'in İÇERİK kısmı 'action|yol' ayrıştırıldıktan
    SONRA sadece İLK '|'de bölünür (partition) - içerikte kaç tane '|' olursa
    olsun bozulmadan olduğu gibi kalır.
    """
    if not query:
        return "ERROR: geçersiz format, 'işlem|argüman' bekleniyor"

    if query.strip().lower() in ("trash", "trash|-"):
        _cleanup_old_trash()
        return _trash_list()

    if "|" not in query:
        return "ERROR: geçersiz format, 'işlem|argüman' bekleniyor"

    _cleanup_old_trash()

    action, _, rest = query.partition("|")
    action = action.strip().lower()

    if action == "roots":
        return _roots()
    elif action == "list":
        return _list_dir(rest.strip())
    elif action == "find":
        args = rest.split("|")
        folder = args[0].strip()
        pattern = args[1].strip() if len(args) > 1 else "*"
        return _find(folder, pattern)
    elif action == "read":
        return _read(rest.strip())
    elif action == "search":
        args = rest.split("|")
        folder = args[0].strip()
        term = args[1].strip() if len(args) > 1 else ""
        return _search_text(folder, term)
    elif action in ("create", "write", "append"):
        path, sep, content = rest.partition("|")
        if not sep:
            return "ERROR: format '" + action + "|yol|içerik' bekleniyor"
        return _write_file(action, path.strip(), content)
    elif action == "delete":
        return _delete(rest.strip())
    elif action == "restore":
        return _restore(rest.strip())
    elif action == "confirm":
        return _confirm(rest.strip())
    elif action == "cancel":
        return _cancel(rest.strip())
    elif action == "trash":
        return _trash_list()
    else:
        return f"ERROR: bilinmeyen işlem '{action}'"