"""
Sentinel - Web arayüzü kimlik doğrulaması (core/web_auth.py)

Tüm HTTP ve WebSocket isteklerini HTTP Basic ile korur. Tarayıcı şifre sorar ve aynı
origin'e yaptığı sonraki istekler/WebSocket el sıkışmalarında kimliği kendisi gönderir,
yani GUI kodunda değişiklik gerekmez. Kullanıcı adı önemsiz, yalnız şifre denetlenir.

Şifre: SENTINEL_WEB_PASSWORD ortam değişkeni, yoksa web_password.txt (yoksa rastgele üretilir,
.gitignore'da). WebSocket'lerde ayrıca Origin == Host denetimi vardır; başka bir sitenin
sayfasından Sentinel'e bağlanılamaz (tarayıcı kimliği otomatik eklediği için gereken önlem).
Art arda yanlış deneme yapan IP geçici olarak engellenir.
"""
import base64
import hmac
import os
import secrets
import time
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PASSWORD_FILE = os.path.join(ROOT, "web_password.txt")
MAX_FAILS = 5
LOCKOUT_SEC = 300


def load_or_create_password() -> tuple:
    """(şifre, yeni_üretildi_mi)"""
    env = os.environ.get("SENTINEL_WEB_PASSWORD", "").strip()
    if env:
        return env, False
    try:
        with open(PASSWORD_FILE, encoding="utf-8") as f:
            existing = f.read().strip()
        if existing:
            return existing, False
    except FileNotFoundError:
        pass
    password = secrets.token_urlsafe(12)
    with open(PASSWORD_FILE, "w", encoding="utf-8") as f:
        f.write(password + "\n")
    return password, True


def _header(scope, name: bytes) -> str:
    for k, v in scope.get("headers", []):
        if k == name:
            return v.decode("latin-1")
    return ""


class BasicAuthMiddleware:
    def __init__(self, app, password: str, on_event=None):
        self.app = app
        self.password = password
        self.on_event = on_event or (lambda msg: None)
        self._fails = {}   # ip -> (sayı, son_deneme)

    def _locked(self, ip: str) -> bool:
        count, last = self._fails.get(ip, (0, 0.0))
        if count >= MAX_FAILS and time.time() - last < LOCKOUT_SEC:
            return True
        if count >= MAX_FAILS:
            self._fails.pop(ip, None)
        return False

    def _authorized(self, scope) -> bool:
        auth = _header(scope, b"authorization")
        if not auth.lower().startswith("basic "):
            return False
        try:
            decoded = base64.b64decode(auth[6:]).decode("utf-8")
        except Exception:
            return False
        supplied = decoded.partition(":")[2]
        return hmac.compare_digest(supplied.encode(), self.password.encode())

    @staticmethod
    def _origin_ok(scope) -> bool:
        origin = _header(scope, b"origin")
        if not origin:
            return True   # tarayıcı dışı istemci (curl vb.); yine de şifre ister
        return urlsplit(origin).netloc.lower() == _header(scope, b"host").lower()

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)

        client = scope.get("client") or ("?", 0)
        ip = client[0]
        ws = scope["type"] == "websocket"

        if self._locked(ip):
            return await self._deny(scope, send, 429, ws)
        if ws and not self._origin_ok(scope):
            self.on_event(f"[WEB] WebSocket reddedildi (yabancı origin) ip={ip}")
            return await self._deny(scope, send, 403, ws)
        if not self._authorized(scope):
            if _header(scope, b"authorization"):   # yanlış şifre denemesi
                count, _ = self._fails.get(ip, (0, 0.0))
                self._fails[ip] = (count + 1, time.time())
                self.on_event(f"[WEB] yanlış şifre ip={ip} ({count + 1}/{MAX_FAILS})")
            return await self._deny(scope, send, 401, ws)

        self._fails.pop(ip, None)
        return await self.app(scope, receive, send)

    @staticmethod
    async def _deny(scope, send, status: int, ws: bool):
        if ws:
            # el sıkışma tamamlanmadan kapat -> istemciye HTTP 403
            await send({"type": "websocket.close", "code": 1008})
            return
        headers = [(b"content-type", b"text/plain; charset=utf-8")]
        if status == 401:
            headers.append((b"www-authenticate", b'Basic realm="Sentinel", charset="UTF-8"'))
        body = {401: b"Giris gerekli", 403: b"Yasak", 429: b"Cok fazla deneme, sonra tekrar dene"}[status]
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": body})
