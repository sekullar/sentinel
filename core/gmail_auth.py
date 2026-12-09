"""
Sentinel - Gmail girişi, en fazla 3 hesap (core/gmail_auth.py)

Tek tıkla giriş: arayüzdeki "Hesap ekle" düğmesi start_login() çağırır; sistem tarayıcısı
Google onay sayfasını (hesap seçici ile) açar, onaydan sonra token
%LOCALAPPDATA%\\Sentinel\\gmail_accounts\\<e-posta>.json dosyasına yazılır. Her hesap kendi
token'ını taşır. İstemci kimliği/gizli değeri eklenti ayarlarından (GOOGLE_CLIENT_ID /
GOOGLE_CLIENT_SECRET) ya da eski core/credentials.json dosyasından gelir.
Token ve gizli değerler API'den asla geri dönmez.

Eski tek hesaplı gmail_tokens.json dosyası ilk kullanımda otomatik taşınır.
Komut satırı: python -m core.gmail_auth
"""
import json
import os
import re
import tempfile
import threading
import time

SCOPES = [
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar",  # takvim eklentisi aynı girişi kullanır
]
MAX_ACCOUNTS = 3

_BASE = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
ACCOUNTS_DIR = os.path.join(_BASE, "Sentinel", "gmail_accounts")
_LEGACY_TOKENS = (
    os.path.join(_BASE, "Sentinel", "gmail_tokens.json"),
    "gmail_tokens.json",  # ilk sürümde çalışma dizininde duruyordu
)
_CREDENTIALS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "credentials.json")
LOGIN_TIMEOUT_SEC = 180

_lock = threading.Lock()
_login = {"state": "idle", "error": "", "started": 0.0}  # idle|pending|done|error
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+$")


def _norm(email: str) -> str:
    return str(email or "").strip().lower()


def _path_for(email: str) -> str:
    safe = re.sub(r"[^a-z0-9._@+-]", "_", _norm(email))
    return os.path.join(ACCOUNTS_DIR, safe + ".json")


def client_config():
    """OAuth istemci yapılandırması ya da None."""
    cid = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
    secret = os.environ.get("GOOGLE_CLIENT_SECRET", "").strip()
    if cid and secret:
        return {
            "installed": {
                "client_id": cid,
                "client_secret": secret,
                "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                "token_uri": "https://oauth2.googleapis.com/token",
                "redirect_uris": ["http://localhost"],
            }
        }
    try:
        with open(_CREDENTIALS_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and ("installed" in data or "web" in data):
            return data
    except Exception:
        pass
    return None


def _write_token(email: str, creds) -> None:
    os.makedirs(ACCOUNTS_DIR, exist_ok=True)
    data = json.loads(creds.to_json())
    data["sentinel_email"] = _norm(email)
    path = _path_for(email)
    fd, tmp = tempfile.mkstemp(dir=ACCOUNTS_DIR, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _email_of(creds) -> str:
    try:
        from googleapiclient.discovery import build

        svc = build("gmail", "v1", credentials=creds, cache_discovery=False)
        return _norm(svc.users().getProfile(userId="me").execute().get("emailAddress", ""))
    except Exception:
        return ""


def _migrate_legacy() -> None:
    """Eski tek hesaplı token'ı yeni klasöre taşır (bir kez)."""
    from google.oauth2.credentials import Credentials
    from google.auth.transport.requests import Request

    for legacy in _LEGACY_TOKENS:
        if not os.path.isfile(legacy):
            continue
        try:
            creds = Credentials.from_authorized_user_file(legacy, SCOPES)
            if not creds.valid and creds.refresh_token:
                creds.refresh(Request())
            email = _email_of(creds)
            if email and _EMAIL_RE.match(email) and not os.path.isfile(_path_for(email)):
                _write_token(email, creds)
            if email:
                os.remove(legacy)
        except Exception:
            pass


def list_accounts() -> list:
    """Kayıtlı hesap e-postaları (alfabetik)."""
    _migrate_legacy()
    try:
        names = os.listdir(ACCOUNTS_DIR)
    except OSError:
        return []
    out = []
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(ACCOUNTS_DIR, name), "r", encoding="utf-8") as fh:
                email = _norm(json.load(fh).get("sentinel_email"))
            if email:
                out.append(email)
        except Exception:
            continue
    return sorted(set(out))[:MAX_ACCOUNTS]


def load_credentials(email: str = None):
    """Belirtilen hesabın geçerli (gerekirse yenilenmiş) kimlik bilgisi; yoksa None.
    email verilmezse ve tek hesap varsa o hesap kullanılır."""
    from google.oauth2.credentials import Credentials
    from google.auth.transport.requests import Request

    if email is None:
        accounts = list_accounts()
        if len(accounts) != 1:
            return None
        email = accounts[0]
    path = _path_for(email)
    if not os.path.isfile(path):
        return None
    try:
        creds = Credentials.from_authorized_user_file(path, SCOPES)
    except Exception:
        return None
    if creds.valid:
        return creds
    if creds.expired and creds.refresh_token:
        try:
            creds.refresh(Request())
            _write_token(email, creds)
            return creds
        except Exception:
            return None
    return None


def resolve_account(name: str):
    """'gmail' / 'gmail:ad' / e-posta / e-posta öneki -> (hedef_liste, hata).
    'gmail' tüm hesapları döndürür; belirli ad tek hesaba çözülür."""
    accounts = list_accounts()
    if not accounts:
        return [], "Gmail girişi yapılmamış. Kullanıcıya arayüzden 'Hesap ekle' ile giriş yapmasını söyle."
    raw = _norm(name)
    if raw.startswith("gmail:"):
        raw = raw[6:].strip()
    if raw in ("", "gmail"):
        return accounts, ""
    exact = [a for a in accounts if a == raw]
    if exact:
        return exact, ""
    part = [a for a in accounts if a.startswith(raw)]
    if len(part) == 1:
        return part, ""
    return [], "Bağlı hesaplar: " + ", ".join(accounts) + ". Kullanıcıya hangisini kastettiğini sor."


def status() -> dict:
    """{configured, max, accounts:[{email, ok}], connected, state, error} — gizli değer içermez."""
    with _lock:
        state, error, started = _login["state"], _login["error"], _login["started"]
    if state == "pending" and time.time() - started > LOGIN_TIMEOUT_SEC + 5:
        state, error = "error", "timeout"
    accounts = [{"email": e, "ok": load_credentials(e) is not None} for e in list_accounts()]
    return {
        "configured": client_config() is not None,
        "max": MAX_ACCOUNTS,
        "accounts": accounts,
        "connected": any(a["ok"] for a in accounts),
        "state": state,
        "error": error,
    }


def _login_worker(config) -> None:
    from google_auth_oauthlib.flow import InstalledAppFlow

    try:
        flow = InstalledAppFlow.from_client_config(config, SCOPES)
        creds = flow.run_local_server(
            host="127.0.0.1",
            port=0,  # boş bir port; masaüstü istemcilerde yönlendirme adresi kayıtsız çalışır
            open_browser=True,
            timeout_seconds=LOGIN_TIMEOUT_SEC,
            authorization_prompt_message="",
            success_message="Sentinel'e Gmail girişi tamamlandı. Bu sekmeyi kapatabilirsiniz.",
            prompt="select_account consent",  # her seferinde hesap seçtir, refresh token garanti
        )
        email = _email_of(creds)
        if not email or not _EMAIL_RE.match(email):
            raise RuntimeError("no_email")
        existing = list_accounts()
        if email not in existing and len(existing) >= MAX_ACCOUNTS:
            raise RuntimeError("limit")
        _write_token(email, creds)
        with _lock:
            _login.update(state="done", error="")
    except Exception as exc:  # zaman aşımı, kullanıcı reddi, ağ hatası, limit
        code = str(exc) if str(exc) in ("limit", "no_email") else type(exc).__name__
        with _lock:
            _login.update(state="error", error=code)


def start_login() -> dict:
    """Tarayıcıda Google onayını başlatır; arka planda bekler. Hemen döner."""
    config = client_config()
    if config is None:
        return {"ok": False, "code": "not_configured"}
    if len(list_accounts()) >= MAX_ACCOUNTS:
        # Mevcut bir hesabı yeniden doğrulamak yine mümkün; ama yeni hesap eklenemez.
        # Kullanıcı onayladığı hesap listede yoksa worker "limit" hatası verir.
        pass
    with _lock:
        if _login["state"] == "pending" and time.time() - _login["started"] < LOGIN_TIMEOUT_SEC:
            return {"ok": True, "code": "already_pending"}
        _login.update(state="pending", error="", started=time.time())
    threading.Thread(target=_login_worker, args=(config,), daemon=True, name="gmail-login").start()
    return {"ok": True, "code": "started"}


def logout(email: str = None) -> dict:
    """Belirtilen hesabın oturumunu kapatır; email verilmezse tümünü."""
    removed = []
    targets = list_accounts() if not email else [_norm(email)]
    for addr in targets:
        path = _path_for(addr)
        try:
            if os.path.isfile(path):
                os.remove(path)
                removed.append(addr)
        except OSError:
            pass
    with _lock:
        _login.update(state="idle", error="")
    return {"ok": True, "removed": removed}


def setup_gmail():  # komut satırı kullanımı
    result = start_login()
    if not result.get("ok"):
        print("Önce GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET girin (arayüz > Eklenti anahtarları).")
        return
    print("Tarayıcı açıldı, Google hesabınızla onay verin...")
    while status()["state"] == "pending":
        time.sleep(1)
    print("Durum:", status())


if __name__ == "__main__":
    setup_gmail()
