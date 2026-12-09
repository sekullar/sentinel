"""
Sentinel - Web Sunucusu (core/web_server.py)

main.py'de telegram_thread ile AYNI desende, ayrı bir thread olarak başlar
(bkz. main.py'ye eklenecek entegrasyon bloğu, dosyanın sonundaki NOT). CLI,
Telegram ve GUI - üçü de aynı `history`/`lock`'u paylaşan paralel giriş
noktaları; hiçbiri diğerinin bağlamını görmezden gelmez.

Kurulum:
    pip install fastapi "uvicorn[standard]" websockets

Uç noktalar:
    WS   /ws/chat          - sohbet: gönderdiğin metin process_message()'a
                              gider, cevap (ve varsa ön anons) tüm bağlı
                              WebSocket istemcilere yayınlanır.
    WS   /ws/logs           - core/logs.py'nin pub/sub'ına abone olur, her
                              log() çağrısını canlı akışta gönderir.
    POST /api/away/toggle   - away_state.toggle() - modelden GEÇMEZ, direkt
                              plugin fonksiyonunu çağırır (hızlı + güvenilir).
    GET  /api/away/status   - away_state'in durumunu okumayı DENER (bkz. kod
                              içi not - away_state.py'nin arayüzüne göre
                              doğrulanması gerekebilir).
    GET  /api/battery       - system_monitor.get_status()
    POST /api/lock          - power_control.lock_computer()
    GET  /api/plugins       - PLUGIN_SPECS'i (ad, prompt, aktif mi) listeler.
    POST /api/plugins/save  - aç/kapa kararını kalıcı yapar VE main.py'deki
                              reload_plugins() ile CANLI uygular (restart
                              gerekmez, history korunur).
    GET  /                  - gui/dist içindeki React build'i servis eder
                              (yoksa, dev sırasında Vite kendi portunda
                              çalışır, bu route hiç kullanılmaz).
"""
import asyncio
import os
import re
import threading
import time

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from core.logs import log, subscribe as log_subscribe, unsubscribe as log_unsubscribe

_PICTURE_NAME = re.compile(r"[\w.-]+\.(?:png|jpe?g|webp|gif)", re.I)


def _pictures_dir() -> str:
    return os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "pictures")


def _new_pictures(since: float, limit: int = 4) -> list:
    """since'ten sonra pictures/ klasörüne yazılmış görsellerin adları (eskiden yeniye, en fazla limit)."""
    d = _pictures_dir()
    try:
        names = [n for n in os.listdir(d) if _PICTURE_NAME.fullmatch(n)]
    except OSError:
        return []
    hits = []
    for n in names:
        try:
            m = os.path.getmtime(os.path.join(d, n))
        except OSError:
            continue
        if m >= since - 1:
            hits.append((m, n))
    return [n for _m, n in sorted(hits)[-limit:]]


def create_app(
    history: list,
    memory,
    client,
    lock: threading.Lock,
    process_message_fn,
    plugin_specs: list,
    reload_plugins_fn,
    get_registry_fn=None,
):
    """main.py'den history/memory/client/lock ve process_message fonksiyonunu
    alıp bunlara kapanan (closure) bir FastAPI app döner - GUI de böylece
    CLI/Telegram ile TAM OLARAK AYNI history ve lock üzerinden çalışır,
    ayrı bir kopya/oturum yok.

    plugin_specs: main.py'deki PLUGIN_SPECS listesi (tam liste - 'call'
    lambda'sı dahil, ama biz /api/plugins'te sadece JSON'a çevrilebilir
    alanları seçiyoruz, lambda'yı hiç serileştirmiyoruz).
    reload_plugins_fn: main.py'deki reload_plugins(history) - kaydet
    denince ACTIVE_PLUGINS/TOOL_HANDLERS/SYSTEM_PROMPT'u canlı yeniden kurar."""

    app = FastAPI()

    # Kimlik doğrulama: tüm HTTP ve WebSocket istekleri (core/web_auth.py). Şifre
    # SENTINEL_WEB_PASSWORD ya da web_password.txt'den gelir; ilk çalıştırmada üretilir.
    from core.web_auth import BasicAuthMiddleware, PASSWORD_FILE, load_or_create_password
    _password, _created = load_or_create_password()
    app.add_middleware(BasicAuthMiddleware, password=_password, on_event=lambda m: log(m, level="warning"))
    if _created:
        print(f"[WEB] Web arayüzü şifresi üretildi: {_password}  (dosya: {PASSWORD_FILE})")
    log("[WEB] kimlik doğrulama açık (şifre: web_password.txt)")
    _state = {"loop": None}  # asyncio event loop referansı - worker thread'lerden erişim için

    @app.middleware("http")
    async def _no_cache_html(request, call_next):
        # index.html eski paket adlarını önbellekte tutmasın (masaüstü kabuğu dahil)
        response = await call_next(request)
        path = request.url.path
        if path == "/" or path.endswith(".html"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    chat_connections: "set[WebSocket]" = set()
    log_connections: "set[WebSocket]" = set()
    voice_state = {"active": False}
    conn_lock = threading.Lock()

    # -- Thread-safe yayın: process_message senkron/bloklayıcı bir çağrı
    #    olduğu için run_in_threadpool ile ayrı bir worker thread'de koşuyor.
    #    O thread'den WebSocket.send_json'u DOĞRUDAN çağırmak asyncio'nun
    #    thread-safety kuralını çiğner - bu yüzden run_coroutine_threadsafe
    #    ile ana event loop'a "geri dönüyoruz". --
    def _broadcast_threadsafe(connections: "set[WebSocket]", payload: dict):
        loop = _state["loop"]
        if loop is None:
            return
        asyncio.run_coroutine_threadsafe(_broadcast(connections, payload), loop)

    async def _broadcast(connections: "set[WebSocket]", payload: dict):
        with conn_lock:
            targets = list(connections)
        dead = []
        for ws in targets:
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        if dead:
            with conn_lock:
                for ws in dead:
                    connections.discard(ws)

    @app.on_event("startup")
    async def _on_startup():
        _state["loop"] = asyncio.get_running_loop()

        def _on_log_line(level: str, msg: str):
            _broadcast_threadsafe(log_connections, {"type": "log", "level": level, "line": msg})

        _state["log_callback"] = _on_log_line
        log_subscribe(_on_log_line)

        from core import notify as notify_bus

        def _on_notify(text: str, source: str):
            _broadcast_threadsafe(
                chat_connections,
                {"type": "notification", "source": source, "text": text},
            )

        _state["notify_bus"] = notify_bus
        _state["notify_callback"] = _on_notify
        notify_bus.subscribe(_on_notify)
        log("[WEB] web sunucusu hazır")

    @app.on_event("shutdown")
    async def _on_shutdown():
        cb = _state.get("log_callback")
        if cb:
            log_unsubscribe(cb)
        notify_bus = _state.get("notify_bus")
        notify_callback = _state.get("notify_callback")
        if notify_bus and notify_callback:
            notify_bus.unsubscribe(notify_callback)

    # -----------------------------------------------------------------
    # SOHBET - CLI/Telegram ile AYNI process_message() üzerinden gider
    # -----------------------------------------------------------------
    try:
        from core.agent import tools as _agent_tools
        _agent_tools.add_listener(lambda ev: _broadcast_threadsafe(chat_connections, ev))
    except Exception:
        pass

    @app.websocket("/ws/chat")
    async def ws_chat(ws: WebSocket):
        await ws.accept()
        with conn_lock:
            chat_connections.add(ws)
        log("[WEB] yeni sohbet bağlantısı")

        try:
            while True:
                text = (await ws.receive_text()).strip()
                if not text:
                    continue

                await ws.send_json({"type": "chat", "role": "user", "text": text})

                def reply_fn(t: str, _ws=ws):
                    # Hem bunu gönderen istemciye hem (birden fazla sekme/
                    # telefon açıksa) diğerlerine de gitsin - "tek Sentinel,
                    # çoklu pencere" kararına uygun.
                    _broadcast_threadsafe(chat_connections, {"type": "chat", "role": "assistant", "text": t})

                started = time.time()
                await _broadcast(chat_connections, {"type": "thinking", "on": True})
                try:
                    await run_in_threadpool(
                        process_message_fn, text, reply_fn, history, memory, client, lock
                    )
                finally:
                    await _broadcast(chat_connections, {"type": "thinking", "on": False})
                # Bu mesaj işlenirken pictures/ klasörüne düşen görseller (image_gen, Photoshop
                # dışa aktarımı) sohbete resim olarak gelsin: model cevapta dosya adını yazmasa da.
                new_images = await run_in_threadpool(_new_pictures, started)
                if new_images:
                    _broadcast_threadsafe(chat_connections, {
                        "type": "chat", "role": "assistant", "text": "",
                        "images": [f"/api/pictures/{n}" for n in new_images],
                    })

        except WebSocketDisconnect:
            pass
        finally:
            with conn_lock:
                chat_connections.discard(ws)
            log("[WEB] sohbet bağlantısı kapandı")

    # -----------------------------------------------------------------
    # CANLI LOG AKIŞI
    # -----------------------------------------------------------------
    @app.websocket("/ws/logs")
    async def ws_logs(ws: WebSocket):
        await ws.accept()
        with conn_lock:
            log_connections.add(ws)
        try:
            while True:
                # Bu kanaldan istemciden bir şey beklemiyoruz, sadece bağlantının
                # düşüp düşmediğini anlamak için dinliyoruz.
                await ws.receive_text()
        except WebSocketDisconnect:
            pass
        finally:
            with conn_lock:
                log_connections.discard(ws)

    # -----------------------------------------------------------------
    # SES KÖPRÜSÜ - Gemini Live WebSocket (aynı anda tek oturum)
    # -----------------------------------------------------------------
    @app.websocket("/ws/voice")
    async def ws_voice(ws: WebSocket):
        from core.llm import get_gemini_api_key
        from core.voice_bridge import CONFIRM_TIMEOUT_SEC, VoiceBridge

        await ws.accept()
        ws_url_override = getattr(app.state, "voice_ws_url", None)
        api_key = get_gemini_api_key()
        if not api_key and not ws_url_override:
            await ws.send_json({
                "type": "error",
                "text": (
                    "Gemini API anahtarı bulunamadı. Ses özelliği için GEMINI_API_KEY "
                    "ortam değişkenini veya %LOCALAPPDATA%\\Sentinel\\gemini.key dosyasını ayarlayın."
                ),
            })
            await ws.close(code=1008)
            return

        with conn_lock:
            if voice_state["active"]:
                busy = True
            else:
                voice_state["active"] = True
                busy = False

        if busy:
            await ws.send_json({
                "type": "error",
                "text": "Başka bir ses oturumu zaten aktif. Önce mevcut oturumu kapatın.",
            })
            await ws.close(code=1013)
            return

        log("[WEB] yeni ses oturumu bağlantısı")
        try:
            def run_agent_fn(req_text: str, reply_fn):
                return process_message_fn(req_text, reply_fn, history, memory, client, lock)

            bridge = VoiceBridge(
                client_ws=ws,
                run_agent_fn=run_agent_fn,
                api_key=api_key,
                ws_url=ws_url_override,
                confirm_timeout=getattr(app.state, "voice_confirm_timeout", CONFIRM_TIMEOUT_SEC),
                registry_fn=getattr(app.state, "voice_registry_fn", get_registry_fn),
            )
            await bridge.run()
        finally:
            with conn_lock:
                voice_state["active"] = False
            log("[WEB] ses oturumu sonlandı")

    # -----------------------------------------------------------------
    # HIZLI AKSİYONLAR - modelden GEÇMEZ, direkt plugin fonksiyonunu çağırır
    # -----------------------------------------------------------------
    @app.post("/api/away/toggle")
    async def away_toggle(payload: dict | None = None):
        from core import away_state
        payload = payload or {}
        # Checkbox'tan: {"on": true/false}. Eski/elle çağrılar için query
        # string'i de ({"query": "aç"}) hâlâ destekleniyor.
        if "on" in payload:
            query = "aç" if payload["on"] else "kapat"
        else:
            query = payload.get("query", "aç")
        result = await run_in_threadpool(away_state.toggle, query)
        return {"result": result}

    @app.get("/api/away/status")
    async def away_status():
        """away_state modülünün bir durum-okuma fonksiyonu varsa (get_status/
        is_active/status - hangisi varsa) onu dener; yoksa {"on": None}
        döner ve GUI o zaman son tıklanan duruma göre iyimser (optimistic)
        çalışır. away_state.py'nin gerçek arayüzünü bilmediğimiz için EN
        İYİ TAHMİN budur - çalışmazsa away_state.py'yi paylaş, kesinleştirelim."""
        from core import away_state
        getter = (
            getattr(away_state, "get_status", None)
            or getattr(away_state, "is_active", None)
            or getattr(away_state, "status", None)
        )
        if getter is None:
            return {"on": None}
        result = await run_in_threadpool(getter)
        if isinstance(result, bool):
            on = result
        elif isinstance(result, str):
            on = result.strip().lower() in ("açık", "acik", "on", "true", "aktif", "1")
        else:
            on = None
        return {"on": on}

    # -----------------------------------------------------------------
    # EKLENTİ YÖNETİMİ - listele / aç-kapa kararını canlı uygula
    # -----------------------------------------------------------------
    @app.get("/api/plugins")
    async def list_plugins():
        from core.plugin_config import get_disabled
        disabled = await run_in_threadpool(get_disabled)
        pyramid_status = None
        if any(p["name"] == "pyramid" for p in plugin_specs):
            from core import pyramid_plugin
            pyramid_status = await run_in_threadpool(pyramid_plugin.status)
        out = []
        for p in plugin_specs:
            item = {
                "name": p["name"],
                "prompt": p["prompt"],
                "enabled": p["name"] not in disabled,
            }
            if p["name"] == "pyramid" and pyramid_status is not None:
                item["status"] = {"state": pyramid_status["state"], "message": pyramid_status["message"],
                                  "detail": pyramid_status["detail"]}
            out.append(item)
        return {"plugins": out}

    @app.get("/api/pyramid/status")
    async def pyramid_status_route(check: int = 0):
        """check=1: Pyramid not sunucusunu gerçekten başlatıp dener (yavaş olabilir)."""
        from core import pyramid_plugin
        st = await run_in_threadpool(pyramid_plugin.status, bool(check))
        return {"state": st["state"], "message": st["message"], "detail": st["detail"]}

    @app.get("/api/approvals")
    async def approvals_list():
        from core import approval_config as ac
        skipped = await run_in_threadpool(ac.get_skipped)
        return {"items": [{"name": n, "label": {"tr": v[0], "en": v[1]}, "skip": n in skipped}
                          for n, v in ac.OPTIONAL.items()]}

    @app.post("/api/approvals/save")
    async def approvals_save(payload: dict):
        from core import approval_config as ac
        names = payload.get("skip", [])
        if not isinstance(names, list):
            names = []
        saved = await run_in_threadpool(ac.set_skipped, [str(n) for n in names])
        log(f"[WEB] onay atlama ayarı kaydedildi: {sorted(saved)}")
        return {"skip": sorted(saved)}

    @app.post("/api/plugins/save")
    async def save_plugins(payload: dict):
        from core.plugin_config import set_disabled

        all_names = {p["name"] for p in plugin_specs}
        enabled_names = set(payload.get("enabled", []))
        disabled_names = all_names - enabled_names

        await run_in_threadpool(set_disabled, disabled_names)

        def _do_reload():
            with lock:  # process_message ile yarışmasın - aynı kilidi paylaşıyoruz
                return reload_plugins_fn(history)

        active = await run_in_threadpool(_do_reload)
        log(f"[WEB] eklenti ayarları kaydedildi, devre dışı: {sorted(disabled_names)}")
        return {"active": active}

    @app.get("/api/plugin-settings")
    async def get_plugin_settings():
        from core import plugin_secrets
        return await run_in_threadpool(plugin_secrets.describe)

    @app.post("/api/plugin-settings")
    async def save_plugin_settings(payload: dict):
        from core import plugin_secrets
        try:
            result = await run_in_threadpool(
                plugin_secrets.save, payload.get("values") or {}, payload.get("clear") or []
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        log("[WEB] eklenti anahtarları güncellendi (değerler loglanmaz)")
        return result

    @app.get("/api/gmail/status")
    async def gmail_status():
        from core import gmail_auth
        return await run_in_threadpool(gmail_auth.status)

    @app.post("/api/gmail/login")
    async def gmail_login():
        from core import gmail_auth
        result = await run_in_threadpool(gmail_auth.start_login)
        log(f"[WEB] Gmail girişi başlatıldı: {result.get('code')}")
        return result

    @app.post("/api/gmail/logout")
    async def gmail_logout(payload: dict = None):
        from core import gmail_auth
        email = str((payload or {}).get("email") or "").strip() or None
        result = await run_in_threadpool(gmail_auth.logout, email)
        log("[WEB] Gmail oturumu kapatıldı (tek hesap)" if email else "[WEB] Gmail oturumları kapatıldı (tümü)")
        return result

    @app.get("/api/pictures/{name}")
    async def picture(name: str):
        # Yalnız pictures/ klasöründeki düz dosya adları (alt klasör / ".." yok); kimlik doğrulama
        # ara katmanı bu adresi de korur.
        if not _PICTURE_NAME.fullmatch(name):
            raise HTTPException(status_code=404)
        path = os.path.join(_pictures_dir(), name)
        if not os.path.isfile(path):
            raise HTTPException(status_code=404)
        return FileResponse(path, headers={"Cache-Control": "private, max-age=3600"})

    @app.get("/api/battery")
    async def battery_status():
        from core import system_monitor
        result = await run_in_threadpool(system_monitor.get_status, "-")
        return {"result": result}

    @app.post("/api/lock")
    async def lock_computer():
        from core import power_control
        result = await run_in_threadpool(power_control.lock_computer, "-")
        return {"result": result}

    # -----------------------------------------------------------------
    # LLM SAĞLAYICI YÖNETİMİ (Ollama / Gemini) - API anahtarı ASLA dönmez
    # -----------------------------------------------------------------
    @app.get("/api/llm")
    async def get_llm():
        from core.llm import get_llm_status
        return await run_in_threadpool(get_llm_status)

    @app.post("/api/llm")
    async def set_llm(payload: dict):
        from core.llm import get_llm_status, save_settings
        if not isinstance(payload, dict) or "provider" not in payload:
            raise HTTPException(status_code=400, detail="İstek gövdesinde 'provider' alanı gerekli (ollama veya gemini).")
        try:
            await run_in_threadpool(save_settings, payload.get("provider"), payload.get("gemini_model"))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return await run_in_threadpool(get_llm_status)

    # -----------------------------------------------------------------
    # STATİK GUI - gui/dist henüz build edilmediyse (dev'de Vite kendi
    # portunda çalışır) bu route'u hiç eklemiyoruz, 404 yerine sessizce atlıyoruz.
    # -----------------------------------------------------------------
    dist_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "gui", "dist")
    if os.path.isdir(dist_dir):
        app.mount("/", StaticFiles(directory=dist_dir, html=True), name="gui")
        log(f"[WEB] statik GUI servis ediliyor: {dist_dir}")
    else:
        log(f"[WEB] gui/dist bulunamadı ({dist_dir}) - dev'de Vite'ı ayrı çalıştır (npm run dev)", level="warning")

    return app


def run_server(
    history: list,
    memory,
    client,
    lock: threading.Lock,
    process_message_fn,
    plugin_specs: list,
    reload_plugins_fn,
    host: str = "0.0.0.0",
    port: int = 8765,
    get_registry_fn=None,
) -> None:
    """main.py'den bir thread hedefi olarak çağrılır (bkz. dosya başı NOT)."""
    import uvicorn

    app = create_app(
        history,
        memory,
        client,
        lock,
        process_message_fn,
        plugin_specs,
        reload_plugins_fn,
        get_registry_fn=get_registry_fn,
    )
    uvicorn.run(app, host=host, port=port, log_level="warning")


# ---------------------------------------------------------------------------
# main.py ENTEGRASYONU
# ---------------------------------------------------------------------------
"""
main.py'de, telegram_thread başlatma bloğunun HEMEN ÖNÜNE ya da ARDINA
(fark etmez, ikisi de bağımsız thread) şunu ekle:

    try:
        from core.web_server import run_server
        web_thread = threading.Thread(
            target=run_server,
            args=(history, memory, client, lock, process_message, PLUGIN_SPECS, reload_plugins),
            kwargs={"host": "0.0.0.0", "port": 8765},
            daemon=True,
        )
        web_thread.start()
        log("[STARTUP] web sunucusu başlatıldı (http://localhost:8765)")
    except Exception as e:
        log(f"[STARTUP] web sunucusu devre dışı ({e})", level="warning")

Bu blok diğerleriyle (arka plan servisleri, away scheduler, telegram) AYNI
try/except-izole desende - biri patlarsa diğerleri etkilenmez.

Kurulum (aynı .venv içinde):
    pip install fastapi "uvicorn[standard]" websockets

Test (GUI/gui klasörü henüz yokken bile):
    python main.py
    # ayrı bir terminalde (WSL içinden):
    curl http://localhost:8765/api/battery
    # tarayıcıdan (Windows'tan, WSL'e localhost port-forwarding otomatik
    # çalışır - Ollama'nın tersine, bu yönde WSL2 zaten kendiliğinden
    # yönlendirme yapıyor):
    http://localhost:8765/api/battery
"""