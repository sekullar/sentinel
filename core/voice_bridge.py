"""
Ses köprüsü (core/voice_bridge.py) — /ws/voice <-> Gemini Live WebSocket.

Mimari:
- Tarayıcı/Electron mikrofon PCM16 mono 16 kHz verisini ikili çerçevelerle sunucuya yollar.
- Sunucu Gemini Live'a (`BidiGenerateContent` WebSocket) yalnız sunucu tarafındaki API
  anahtarıyla bağlanır; 24 kHz PCM16 çıkış sesini istemciye geri akıtır.
- Gemini Live aktif eklenti araçlarını (`ToolRegistry`) doğrudan çağırabilir; çok adımlı
  veya birden fazla aracı zincirleyen uzun işler için `ask_sentinel(request: string)` de
  mevcuttur.
- Güvenlik kuralları KODDA uygulanır (`core.agent.loop.requires_approval`):
  - `tool.risk_for(args) >= APPROVAL_FROM` (OUTBOUND/DESTRUCTIVE) ise ekran onayı şarttır.
  - Oturumda `untrusted_output=True` bir araç çalıştıysa (tainted), sonrasındaki okuma-dışı
    (READ olmayan) HER araç çağrısı da ekran onayına düşer.
  - Tehlikeli işlemlerin onayı ASLA sesle ("evet") verilmez; köprü istemciye
    `{type: "confirm", id, text}` gönderir ve yalnız ekrandaki düğmeden gelen
    `{type: "confirm_reply", id, ok}` ile onaylar/reddeder (60 sn zaman aşımı = red).
"""
import array
import asyncio
import base64
import datetime
import json
import math
import os
import re
import sys
import time
import uuid
from typing import Any, Callable, Optional

import websockets

from core.agent.loop import (
    GUN_ADLARI,
    format_tool_approval_text,
    requires_approval,
    wrap_untrusted_observation,
)
from core.llm import get_gemini_api_key, get_settings, mask_secret
from core.logs import log

DEFAULT_LIVE_MODEL = "gemini-3.8-live"
LIVE_MODEL_ALTERNATIVES = [
    "gemini-3.8-live",
    "gemini-3.1-flash-live-preview",
    "gemini-2.5-flash-native-audio-latest",
]

GEMINI_LIVE_WS_BASE = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)

CONFIRM_TIMEOUT_SEC = 60.0
SESSION_RECONNECT_SEC = 540.0  # ~10 dk sınırından önce sessiz sessionResumption yenileme

VOICE_LANGUAGES: dict = {
    "auto": {"label": "Otomatik", "bcp47": None},
    "tr": {"label": "Türkçe", "bcp47": "tr-TR"},
    "en": {"label": "English", "bcp47": "en-US"},
    "de": {"label": "Deutsch", "bcp47": "de-DE"},
    "es": {"label": "Español", "bcp47": "es-ES"},
    "fr": {"label": "Français", "bcp47": "fr-FR"},
    "ar": {"label": "العربية", "bcp47": "ar-XA"},
    "ru": {"label": "Русский", "bcp47": "ru-RU"},
}


def normalize_voice_language(raw: Any) -> str:
    """İstemciden gelen konuşma dilini doğrular; geçersizse 'auto' döner."""
    code = str(raw or "").strip().lower()
    return code if code in VOICE_LANGUAGES else "auto"


VOICE_SYSTEM_INSTRUCTION = (
    "Sen Sentinel'sin: kullanıcının kendi bilgisayarında çalışan kişisel asistanı ve arkadaşısın. "
    "Doğal, samimi ve kısa konuş; gereksiz uzatma. "
    "Sohbet, selamlaşma, şakalaşma gibi araç gerektirmeyen konuşmalara doğrudan kendin cevap ver. "
    "Kullanıcı bilgisayarda bir işlem yapmanı ya da dosya, mail, takvim, müzik, oyun, web, pil, "
    "hafıza gibi gerçek bir bilgi/eylem isterse, mümkünse doğrudan ilgili aracı çağır ve dönen sonucu "
    "kısa, anlaşılır doğal bir cümleyle seslendir. "
    "Eklenti araç çağrıları dil bağımsız çalışır; araç parametrelerini kullanıcının söylediği gibi geç, "
    "gerekirse aracın beklediği biçime çevir. "
    "ask_sentinel aracını yalnız birden fazla aracı zincirleyen çok adımlı veya uzun işler için kullan. "
    "Kullanıcı konuşmayı bitirirse (ör. 'kapanabilirsin', 'görüşürüz', 'tamam bu kadar') kısa bir veda et "
    "ve close_voice_panel aracını çağır; ekran kendiliğinden kapanır. "
    "Tehlikeli işlemlerin onayı sesle verilmez; kullanıcıdan ekrandaki Evet/Hayır düğmesini "
    "kullanmasını iste ve asla /onay veya /red komutu gönderme."
)

ASK_SENTINEL_DECLARATION: dict = {
    "name": "ask_sentinel",
    "description": (
        "Çok adımlı, uzun süren veya birden fazla aracı zincirlemeyi gerektiren karmaşık görevleri "
        "(ör. uzun tarayıcı işi, çoklu dosya/araç akışı) yerel Sentinel ajanına devreder. "
        "Tek adımlı işler için bunun yerine doğrudan ilgili eklenti aracını çağır."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "request": {
                "type": "STRING",
                "description": "Kullanıcının Sentinel ajanından istediği çok adımlı görev talebi.",
            }
        },
        "required": ["request"],
    },
}

CLOSE_PANEL_TOOL = "close_voice_panel"
CLOSE_PANEL_DECLARATION: dict = {
    "name": CLOSE_PANEL_TOOL,
    "description": (
        "Sesli konuşma ekranını kapatır. Kullanıcı konuşmanın bittiğini söylerse ('kapanabilirsin', "
        "'tamam sağ ol bu kadar', 'görüşürüz', 'kapat') önce kısa bir veda cümlesi söyle, sonra bu aracı çağır. "
        "Kullanıcı konuşmaya devam etmek istiyorsa ASLA çağırma."
    ),
}
CLOSE_PANEL_FALLBACK_SEC = 8.0

_CLOSE_PHRASE_RE = re.compile(
    r"(?<!\w)(kapanabilirsin|kapanabilir|kapanır mısın|kapan artık|kapan|görüşürüz|görüşmek üzere|görüşelim|"
    r"hoşça ?kal|güle güle|iyi günler|iyi geceler|eyvallah|tamam bu kadar|bu kadar yeter|"
    r"bye|goodbye|see you|you can close|close yourself)(?!\w)",
    re.IGNORECASE,
)
_CLOSE_TARGET_RE = re.compile(
    r"(?<!\w)(ekranı|pencereyi|paneli|sesli modu|live|canlı modu|kendini|bunu)\s+kapat(ın)?(?!\w)", re.IGNORECASE
)
_CLOSE_MAX_WORDS = 7


def is_close_request(text: str) -> bool:
    """Kullanıcının kısa cümlesi sesli ekranı kapatma isteği mi? (araç çağırmaya bağlı kalmaz)
    'bilgisayarı kapat' gibi diğer kapatma komutlarını kapsamaz."""
    t = " ".join(str(text or "").lower().replace("İ", "i").split())
    if not t or len(t.split()) > _CLOSE_MAX_WORDS:
        return False
    return bool(_CLOSE_PHRASE_RE.search(t) or _CLOSE_TARGET_RE.search(t))

_APPROVAL_ID_PATTERNS = (
    re.compile(r"ONAY GEREKİYOR\s*\[([0-9a-fA-F]{6})\]"),
    re.compile(r"/onay\s+([0-9a-fA-F]{6})\b", re.IGNORECASE),
)
_VOICE_APPROVAL_CMD_RE = re.compile(r"^\s*/(onay|red)\b", re.IGNORECASE)


def get_live_model() -> str:
    env_model = (os.environ.get("SENTINEL_VOICE_MODEL") or "").strip()
    if env_model:
        return env_model
    try:
        settings = get_settings()
        m = str(settings.get("voice_model") or "").strip()
        if m:
            return m
    except Exception:
        pass
    return DEFAULT_LIVE_MODEL


def pcm16_rms_level(pcm_bytes: bytes) -> float:
    """PCM16 little-endian mono örneklerden 0..1 aralığında RMS ses düzeyi hesaplar (numpy yok)."""
    n = len(pcm_bytes) // 2
    if n <= 0:
        return 0.0
    samples = array.array("h")
    samples.frombytes(pcm_bytes[: n * 2])
    if sys.byteorder != "little":
        samples.byteswap()
    mean_sq = sum(s * s for s in samples) / n
    rms = math.sqrt(mean_sq) / 32768.0
    return round(min(1.0, max(0.0, rms)), 4)


def extract_approval_id(text: str) -> Optional[str]:
    """Ajan onay metninden 6 haneli hex onay kimliğini ayıklar."""
    s = str(text or "")
    for pat in _APPROVAL_ID_PATTERNS:
        m = pat.search(s)
        if m:
            return m.group(1).lower()
    return None


def tool_to_function_declaration(tool: Any) -> dict:
    """Tool nesnesini Gemini Live functionDeclaration sözlüğüne çevirir."""
    raw_params = getattr(tool, "params", None) or {}
    props: dict = {}
    if isinstance(raw_params, dict):
        for pname, pdesc in raw_params.items():
            key = str(pname).strip()
            if not key:
                continue
            props[key] = {
                "type": "STRING",
                "description": str(pdesc or key),
            }
    decl: dict = {
        "name": str(tool.name),
        "description": str(getattr(tool, "description", "") or tool.name),
    }
    if props:
        decl["parameters"] = {
            "type": "OBJECT",
            "properties": props,
        }
    return decl


def build_function_declarations(registry: Any = None) -> list:
    """Kayıttaki her Tool için bildirim üretir + çok adımlı işler için ask_sentinel ekler."""
    declarations: list = []
    seen = set()
    tools_map = getattr(registry, "tools", None) if registry is not None else None
    if isinstance(tools_map, dict):
        for tool in tools_map.values():
            tname = str(getattr(tool, "name", "") or "").strip()
            if not tname or tname in ("ask_sentinel", CLOSE_PANEL_TOOL) or tname in seen:
                continue
            seen.add(tname)
            declarations.append(tool_to_function_declaration(tool))
    declarations.append(dict(ASK_SENTINEL_DECLARATION))
    declarations.append(dict(CLOSE_PANEL_DECLARATION))
    return declarations


def build_voice_system_instruction(
    registry: Any = None,
    base_instruction: Optional[str] = None,
    now: Optional[datetime.datetime] = None,
    language: str = "auto",
) -> str:
    """Aktif araç adlarını, dil kuralını ve doğrudan araç kullanım kuralını içeren sistem talimatını üretir."""
    lang = normalize_voice_language(language)
    text = base_instruction or VOICE_SYSTEM_INSTRUCTION
    parts = [text]
    if lang == "auto":
        parts.append(
            "Dil kuralı: Kullanıcı hangi dilde konuşursa o dilde cevap ver; dili değiştirirse sen de değiştir."
        )
    else:
        lang_label = VOICE_LANGUAGES[lang]["label"]
        parts.append(f"Dil kuralı: Her zaman {lang_label} cevap ver.")

    tools_map = getattr(registry, "tools", None) if registry is not None else None
    if isinstance(tools_map, dict) and tools_map:
        tool_names = [str(n) for n in tools_map.keys() if str(n) not in ("ask_sentinel", CLOSE_PANEL_TOOL)]
        if tool_names:
            parts.append(
                "Doğrudan çağırabileceğin güncel eklenti araçları: "
                + ", ".join(tool_names)
                + ". Tek adımlı isteklerde mümkünse doğrudan ilgili aracı çağır; "
                "yalnız birden fazla aracı zincirleyen çok adımlı/uzun işlerde ask_sentinel kullan."
            )
    ts = now or datetime.datetime.now()
    parts.append(f"ŞİMDİ: {ts:%Y-%m-%d} {GUN_ADLARI[ts.weekday()]} {ts:%H:%M}")
    return "\n\n".join(parts)


def build_setup_message(
    model: str = DEFAULT_LIVE_MODEL,
    resume_handle: Optional[str] = None,
    system_instruction: Optional[str] = None,
    registry: Any = None,
    language: str = "auto",
) -> dict:
    """Gemini Live BidiGenerateContent ilk kurulum (setup) çerçevesini üretir."""
    model_name = str(model or DEFAULT_LIVE_MODEL).strip()
    if not model_name.startswith("models/"):
        model_name = f"models/{model_name}"

    lang = normalize_voice_language(language)
    decls = build_function_declarations(registry)
    instruction_text = (
        system_instruction
        if system_instruction is not None
        else build_voice_system_instruction(registry=registry, language=lang)
    )

    gen_config: dict = {
        "responseModalities": ["AUDIO"],
    }
    bcp47 = VOICE_LANGUAGES[lang]["bcp47"]
    if bcp47:
        gen_config["speechConfig"] = {"languageCode": bcp47}

    setup: dict = {
        "model": model_name,
        "generationConfig": gen_config,
        "systemInstruction": {
            "parts": [{"text": instruction_text}],
        },
        "tools": [
            {
                "functionDeclarations": decls,
            }
        ],
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
        "realtimeInputConfig": {
            "activityHandling": "START_OF_ACTIVITY_INTERRUPTS",
        },
        "sessionResumption": {"handle": resume_handle} if resume_handle else {},
    }
    return {"setup": setup}


class VoiceBridge:
    """Tek bir istemci WebSocket oturumu ile Gemini Live arasındaki çift yönlü ses köprüsü."""

    def __init__(
        self,
        client_ws: Any,
        run_agent_fn: Callable[[str, Callable[[str], None]], Any],
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        ws_url: Optional[str] = None,
        confirm_timeout: float = CONFIRM_TIMEOUT_SEC,
        session_reconnect_sec: float = SESSION_RECONNECT_SEC,
        system_instruction: Optional[str] = None,
        registry_fn: Optional[Callable[[], Any]] = None,
    ):
        self.client_ws = client_ws
        self.run_agent_fn = run_agent_fn
        self.api_key = api_key if api_key is not None else get_gemini_api_key()
        self.model = model or get_live_model()
        self.ws_url = ws_url
        self.confirm_timeout = float(confirm_timeout)
        self.session_reconnect_sec = float(session_reconnect_sec)
        self.system_instruction = system_instruction
        self.registry_fn = registry_fn

        self._state = "idle"
        self._send_lock = asyncio.Lock()
        self._gemini_lock = asyncio.Lock()
        self._gemini_ws: Any = None
        self._gemini_task: Optional[asyncio.Task] = None
        self._timer_task: Optional[asyncio.Task] = None
        self._active = False
        self._closed = False
        self._connected_at: float = 0.0
        self._resume_handle: Optional[str] = None
        self._tool_tasks: dict = {}           # call_id -> asyncio.Task
        self._pending_confirms: dict = {}     # confirm_id -> asyncio.Future[bool]
        self._open_transcript_role: Optional[str] = None
        self._open_transcript_buf: str = ""
        self._session_registry: Any = None
        self._session_tainted: bool = False
        self._session_language: str = "auto"

    # -- istemciye gönderim ---------------------------------------------------
    async def _send_json(self, payload: dict) -> None:
        if self._closed:
            return
        async with self._send_lock:
            try:
                await self.client_ws.send_json(payload)
            except Exception:
                pass

    async def _send_bytes(self, data: bytes) -> None:
        if self._closed or not data:
            return
        async with self._send_lock:
            try:
                await self.client_ws.send_bytes(data)
            except Exception:
                pass

    async def _set_state(self, state: str, force: bool = False) -> None:
        if force or state != self._state:
            self._state = state
            await self._send_json({"type": "state", "state": state})

    async def _send_error(self, text: str) -> None:
        await self._send_json({"type": "error", "text": mask_secret(text, self.api_key)})

    # -- Gemini bağlantısı ----------------------------------------------------
    def _build_ws_uri(self) -> str:
        if self.ws_url:
            return self.ws_url
        return f"{GEMINI_LIVE_WS_BASE}?key={self.api_key}"

    def _load_session_registry(self) -> Any:
        if self.registry_fn is None:
            return None
        try:
            return self.registry_fn()
        except Exception as e:
            log(f"[VOICE] araç kaydı okunamadı, yalnız ask_sentinel kullanılacak: {e}", level="warning")
            return None

    async def _connect_gemini(self, resume_handle: Optional[str] = None) -> Any:
        uri = self._build_ws_uri()
        gws = await websockets.connect(
            uri,
            max_size=16 * 1024 * 1024,
            ping_interval=20,
            ping_timeout=20,
            open_timeout=20,
        )
        try:
            setup_msg = build_setup_message(
                model=self.model,
                resume_handle=resume_handle,
                system_instruction=self.system_instruction,
                registry=self._session_registry,
                language=self._session_language,
            )
            await gws.send(json.dumps(setup_msg, ensure_ascii=False))
            # İlk yanıt olarak setupComplete bekle
            raw = await asyncio.wait_for(gws.recv(), timeout=20.0)
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", errors="replace")
            first = json.loads(raw)
            if "setupComplete" not in first:
                # Bazı sunucular ilk mesajda sessionResumptionUpdate vb. yollayabilir; setupComplete'i bekle
                deadline = time.monotonic() + 15.0
                while "setupComplete" not in first:
                    self._capture_resumption(first)
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        raise RuntimeError("Gemini Live kurulum onayı (setupComplete) alınamadı.")
                    raw = await asyncio.wait_for(gws.recv(), timeout=rem)
                    if isinstance(raw, bytes):
                        raw = raw.decode("utf-8", errors="replace")
                    first = json.loads(raw)
            return gws
        except Exception:
            try:
                await gws.close()
            except Exception:
                pass
            raise

    def _capture_resumption(self, msg: dict) -> None:
        upd = msg.get("sessionResumptionUpdate")
        if isinstance(upd, dict):
            handle = upd.get("newHandle") or upd.get("token")
            if handle and upd.get("resumable", True):
                self._resume_handle = str(handle)

    async def _gemini_send_json(self, payload: dict) -> None:
        async with self._gemini_lock:
            gws = self._gemini_ws
            if gws is None:
                return
            await gws.send(json.dumps(payload, ensure_ascii=False))

    async def _start_session(self, language: Any = "auto") -> None:
        if self._active and self._gemini_ws is not None:
            await self._set_state("listening")
            return
        if not self.api_key and not self.ws_url:
            await self._send_error(
                "Gemini API anahtarı bulunamadı. GEMINI_API_KEY veya gemini.key dosyasını ayarlayın."
            )
            await self._set_state("idle", force=True)
            return
        self._session_language = normalize_voice_language(language)
        self._session_registry = await asyncio.to_thread(self._load_session_registry)
        self._session_tainted = False
        self._close_requested = False
        try:
            gws = await self._connect_gemini(resume_handle=None)
        except Exception as e:
            self._session_registry = None
            err_msg = mask_secret(e, self.api_key)
            log(f"[VOICE] Gemini Live bağlantısı başarısız: {err_msg}", level="warning")
            await self._send_error(f"Ses bağlantısı kurulamadı: {err_msg}")
            await self._set_state("idle", force=True)
            return

        self._gemini_ws = gws
        self._active = True
        self._connected_at = time.monotonic()
        self._resume_handle = None
        self._open_transcript_role = None
        self._open_transcript_buf = ""
        await self._set_state("listening", force=True)
        log(f"[VOICE] Gemini Live oturumu başlatıldı (model={self.model})")

        self._gemini_task = asyncio.create_task(self._gemini_loop())
        if self.session_reconnect_sec > 0:
            self._timer_task = asyncio.create_task(self._session_lifetime_watcher())

    async def _stop_session(self, emit_idle: bool = True) -> None:
        self._active = False
        self._open_transcript_role = None
        self._open_transcript_buf = ""
        self._session_tainted = False
        self._close_requested = False
        self._session_registry = None
        self._session_language = "auto"
        if self._timer_task is not None:
            self._timer_task.cancel()
            try:
                await self._timer_task
            except (asyncio.CancelledError, Exception):
                pass
            self._timer_task = None

        # Bekleyen onayları iptal et
        for cid, fut in list(self._pending_confirms.items()):
            if not fut.done():
                fut.set_result(False)
        self._pending_confirms.clear()

        # Çalışan araç görevlerini iptal et
        for cid, task in list(self._tool_tasks.items()):
            task.cancel()
        if self._tool_tasks:
            await asyncio.gather(*self._tool_tasks.values(), return_exceptions=True)
        self._tool_tasks.clear()

        gws = self._gemini_ws
        self._gemini_ws = None
        if gws is not None:
            try:
                await gws.close()
            except Exception:
                pass

        if self._gemini_task is not None and self._gemini_task is not asyncio.current_task():
            self._gemini_task.cancel()
            try:
                await self._gemini_task
            except (asyncio.CancelledError, Exception):
                pass
        self._gemini_task = None

        if emit_idle and not self._closed:
            await self._send_json({"type": "level", "v": 0.0})
            await self._set_state("idle", force=True)

    async def _reconnect_session(self, reason: str) -> bool:
        """~10 dk sınırı veya goAway gelince sessionResumption ile sessiz yeniden bağlanır."""
        if not self._active or self._closed:
            return False
        handle = self._resume_handle
        if not handle:
            log(f"[VOICE] oturum yeniden bağlanamadı (handle yok, neden={reason})", level="warning")
            await self._send_error("Ses oturumu süre sınırına ulaştı, yeniden başlatabilirsiniz.")
            await self._stop_session(emit_idle=True)
            return False

        log(f"[VOICE] Gemini Live oturumu sessizce yenileniyor (neden={reason})")
        old_ws = self._gemini_ws
        try:
            new_ws = await self._connect_gemini(resume_handle=handle)
        except Exception as e:
            err_msg = mask_secret(e, self.api_key)
            log(f"[VOICE] oturum yenileme başarısız: {err_msg}", level="warning")
            await self._send_error(f"Ses oturumu yenilenemedi: {err_msg}")
            await self._stop_session(emit_idle=True)
            return False

        async with self._gemini_lock:
            self._gemini_ws = new_ws
            self._connected_at = time.monotonic()
        if old_ws is not None:
            try:
                await old_ws.close()
            except Exception:
                pass
        return True

    async def _session_lifetime_watcher(self) -> None:
        try:
            while self._active and not self._closed:
                elapsed = time.monotonic() - self._connected_at
                wait_for = max(1.0, self.session_reconnect_sec - elapsed)
                await asyncio.sleep(wait_for)
                if not self._active or self._closed:
                    return
                if (time.monotonic() - self._connected_at) >= self.session_reconnect_sec:
                    ok = await self._reconnect_session("sure_siniri")
                    if not ok:
                        return
        except asyncio.CancelledError:
            return

    # -- Gemini mesaj alıcı döngüsü -------------------------------------------
    async def _gemini_loop(self) -> None:
        try:
            while self._active and not self._closed:
                gws = self._gemini_ws
                if gws is None:
                    break
                try:
                    raw = await gws.recv()
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    # Sessiz yenileme sırasında eski soket kapatıldıysa yeni soketle devam et
                    if self._active and self._gemini_ws is not None and self._gemini_ws is not gws:
                        continue
                    if not self._active or self._closed:
                        break
                    # Bağlantı koptuysa ve resumption handle varsa bir kez sessizce yenilemeyi dene
                    if self._resume_handle:
                        ok = await self._reconnect_session("baglanti_koptu")
                        if ok:
                            continue
                        break
                    err_msg = mask_secret(e, self.api_key)
                    log(f"[VOICE] Gemini Live bağlantısı kapandı: {err_msg}", level="warning")
                    await self._send_error(f"Ses bağlantısı kesildi: {err_msg}")
                    await self._stop_session(emit_idle=True)
                    break

                if isinstance(raw, bytes):
                    raw = raw.decode("utf-8", errors="replace")
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue

                await self._handle_gemini_message(msg)
        except asyncio.CancelledError:
            return

    async def _handle_gemini_message(self, msg: dict) -> None:
        self._capture_resumption(msg)

        if "goAway" in msg:
            log("[VOICE] Gemini goAway sinyali alındı, oturum yenileniyor")
            asyncio.create_task(self._reconnect_session("goAway"))

        if "toolCallCancellation" in msg:
            ids = (msg.get("toolCallCancellation") or {}).get("ids") or []
            for cid in ids:
                task = self._tool_tasks.pop(str(cid), None)
                if task is not None:
                    task.cancel()

        tool_call = msg.get("toolCall")
        if isinstance(tool_call, dict):
            for fc in tool_call.get("functionCalls") or []:
                call_id = str(fc.get("id") or "")
                name = str(fc.get("name") or "")
                args = fc.get("args") if isinstance(fc.get("args"), dict) else {}
                task = asyncio.create_task(self._run_tool_call(call_id, name, args))
                self._tool_tasks[call_id] = task

        sc = msg.get("serverContent")
        if isinstance(sc, dict):
            await self._handle_server_content(sc)

    async def _close_open_transcript(self, role: Optional[str] = None) -> None:
        """Açık olan transkript tur satırını final:true delta kapanış çerçevesiyle kapatır."""
        if self._open_transcript_role is None:
            return
        if role is not None and self._open_transcript_role != role:
            return
        closing_role = self._open_transcript_role
        if closing_role == "user" and is_close_request(self._open_transcript_buf):
            self._request_close()
        self._open_transcript_role = None
        self._open_transcript_buf = ""
        await self._send_json({
            "type": "transcript",
            "text": "",
            "final": True,
            "role": closing_role,
            "delta": True,
        })

    async def _emit_transcript_delta(
        self,
        role: str,
        text: str,
        finished: bool = False,
    ) -> None:
        """Role göre artımlı (delta) transkript parçalarını biriktirir ve istemciye iletir.
        Parçaların başındaki/sonundaki boşluklar olduğu gibi korunur."""
        if self._open_transcript_role is not None and self._open_transcript_role != role:
            await self._close_open_transcript()

        if text:
            if self._open_transcript_role != role:
                self._open_transcript_role = role
                self._open_transcript_buf = text
            else:
                self._open_transcript_buf += text
            await self._send_json({
                "type": "transcript",
                "text": text,
                "final": False,
                "role": role,
                "delta": True,
            })

        if finished and self._open_transcript_role == role:
            await self._close_open_transcript(role=role)

    async def _handle_server_content(self, sc: dict) -> None:
        if sc.get("interrupted") is True:
            await self._close_open_transcript()
            await self._send_json({"type": "level", "v": 0.0})
            if not self._tool_tasks:
                await self._set_state("listening")

        # Giriş (kullanıcı) transkripsiyonu (delta parçaları; finished yoksa açık kalır)
        in_tr = sc.get("inputTranscription")
        if isinstance(in_tr, dict):
            raw_in = in_tr.get("text")
            in_text = str(raw_in) if raw_in is not None else ""
            in_finished = bool(in_tr.get("finished", False))
            if in_text or in_finished:
                await self._emit_transcript_delta("user", in_text, finished=in_finished)

        # Çıkış (asistan) transkripsiyonu (delta parçaları)
        out_tr = sc.get("outputTranscription")
        out_tr_emitted = False
        if isinstance(out_tr, dict):
            raw_out = out_tr.get("text")
            out_text = str(raw_out) if raw_out is not None else ""
            out_finished = bool(out_tr.get("finished", False))
            if out_text:
                out_tr_emitted = True
            if out_text or out_finished:
                await self._emit_transcript_delta("assistant", out_text, finished=out_finished)

        # Model çıkışı (PCM16 24 kHz ikili ses çerçeveleri + varsa düz metin)
        model_turn = sc.get("modelTurn")
        if isinstance(model_turn, dict):
            for part in model_turn.get("parts") or []:
                if not isinstance(part, dict):
                    continue
                inline = part.get("inlineData")
                if isinstance(inline, dict) and inline.get("data"):
                    try:
                        pcm = base64.b64decode(inline["data"])
                    except Exception:
                        continue
                    if pcm:
                        await self._set_state("speaking")
                        level = pcm16_rms_level(pcm)
                        await self._send_json({"type": "level", "v": level})
                        await self._send_bytes(pcm)
                elif part.get("text") and not out_tr_emitted and not part.get("thought"):
                    await self._emit_transcript_delta("assistant", str(part["text"]), finished=False)

        if sc.get("turnComplete") is True:
            await self._close_open_transcript()
            if not self._tool_tasks:
                if getattr(self, "_close_requested", False):
                    await self._emit_close()
                    return
                await self._send_json({"type": "level", "v": 0.0})
                await self._set_state("listening")

    def _request_close(self) -> None:
        """Panel kapanışını planla: veda turu bitince (ya da zaman aşımında) istemciye 'close' gider."""
        self._close_requested = True
        task = getattr(self, "_close_task", None)
        if task is None or task.done():
            self._close_task = asyncio.create_task(self._close_fallback())
        log("[VOICE] kapatma isteği algılandı, panel veda sonrası kapanacak")

    async def _emit_close(self) -> None:
        """Panel kapatma isteğini (bir kez) istemciye iletir."""
        if not getattr(self, "_close_requested", False):
            return
        self._close_requested = False
        log("[VOICE] kapatma çerçevesi istemciye gönderildi")
        await self._send_json({"type": "close"})

    async def _close_fallback(self) -> None:
        """Model veda turunu hiç tamamlamazsa paneli yine de kapat."""
        try:
            await asyncio.sleep(CLOSE_PANEL_FALLBACK_SEC)
            await self._emit_close()
        except asyncio.CancelledError:
            pass

    # -- araç çağrısı -> process_message + ekran onayı ------------------------
    async def _wait_for_confirm(self, confirm_id: str, text: str) -> tuple:
        """İstemciye confirm gönderir ve confirm_reply bekler (60 sn zaman aşımı = red).
        Dönen: (approved: bool, timed_out: bool)"""
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        self._pending_confirms[confirm_id] = fut
        await self._send_json({"type": "confirm", "id": confirm_id, "text": text})
        try:
            ok = await asyncio.wait_for(fut, timeout=self.confirm_timeout)
            return bool(ok), False
        except asyncio.TimeoutError:
            return False, True
        finally:
            self._pending_confirms.pop(confirm_id, None)

    async def _execute_direct_tool(self, name: str, args: dict) -> tuple:
        """Kayıttaki eklenti aracını güvenlik kapısı + onay + tainted kuralıyla çalıştırır.
        Dönen: (result_text: str, status: 'ok' | 'error')"""
        registry = self._session_registry
        tool = registry.get(name) if registry is not None else None
        if tool is None:
            return f"Bilinmeyen veya devre dışı araç: {name}", "error"

        safe_args = args if isinstance(args, dict) else {}

        # Kod seviyesi güvenlik kapısı (core/agent/loop.py ile birebir aynı mantık):
        # OUTBOUND/DESTRUCTIVE veya oturum tainted ise READ-dışı her araç ekran onayı ister.
        if requires_approval(tool, safe_args, tainted=self._session_tainted):
            confirm_id = uuid.uuid4().hex[:6]
            confirm_text = format_tool_approval_text(tool, safe_args, tainted=self._session_tainted)
            approved, timed_out = await self._wait_for_confirm(confirm_id, confirm_text)
            if not approved:
                if timed_out:
                    return (
                        "60 saniye içinde ekrandan onay verilmediği için kullanıcı reddetti; araç çalıştırılmadı.",
                        "error",
                    )
                return "Kullanıcı ekrandan reddetti; araç çalıştırılmadı.", "error"

        tool_result = await asyncio.to_thread(registry.run, name, safe_args)
        rendered = tool_result.render()
        if tool.untrusted_output and tool_result.ok:
            self._session_tainted = True
            rendered = wrap_untrusted_observation(rendered)
        log(f"[VOICE_TOOL:{name}] args={safe_args} ok={tool_result.ok} tainted={self._session_tainted}")
        return rendered, ("ok" if tool_result.ok else "error")

    async def _run_tool_call(self, call_id: str, name: str, args: dict) -> None:
        emitted_end = False
        try:
            await self._set_state("thinking")
            await self._send_json({"type": "tool", "name": name, "status": "start"})

            if name == CLOSE_PANEL_TOOL:
                self._request_close()
                result_text = "Tamam. Ekran, sen konuşmayı bitirince kapanacak; çok kısa bir veda cümlesi söyle."
                tool_status = "ok"
            elif name == "ask_sentinel":
                request = str((args or {}).get("request") or "").strip()
                if not request:
                    result_text = "İstek boş geldi."
                    tool_status = "error"
                elif _VOICE_APPROVAL_CMD_RE.match(request):
                    # Kod seviyesi garanti: sesle "/onay" veya "/red" gönderilemez.
                    result_text = (
                        "Sesli komutla onay veya red verilemez. "
                        "Lütfen ekrandaki Evet/Hayır düğmesini kullanın."
                    )
                    tool_status = "error"
                else:
                    result_text = await self._execute_agent_with_confirm(request)
                    tool_status = "ok"
            else:
                result_text, tool_status = await self._execute_direct_tool(name, args or {})

            await self._send_json({"type": "tool", "name": name, "status": tool_status})
            emitted_end = True

            if self._active and not self._closed:
                await self._gemini_send_json({
                    "toolResponse": {
                        "functionResponses": [
                            {
                                "id": call_id,
                                "name": name,
                                "response": {"result": result_text},
                            }
                        ]
                    }
                })
        except asyncio.CancelledError:
            if not emitted_end:
                await self._send_json({"type": "tool", "name": name, "status": "error"})
                emitted_end = True
            return
        except Exception as e:
            err_msg = mask_secret(e, self.api_key)
            log(f"[VOICE] araç çağrısı hatası ({name}): {err_msg}", level="warning")
            if not emitted_end:
                await self._send_json({"type": "tool", "name": name, "status": "error"})
                emitted_end = True
            if self._active and not self._closed:
                try:
                    await self._gemini_send_json({
                        "toolResponse": {
                            "functionResponses": [
                                {
                                    "id": call_id,
                                    "name": name,
                                    "response": {"error": f"İşlem sırasında hata oluştu: {err_msg}"},
                                }
                            ]
                        }
                    })
                except Exception:
                    pass
        finally:
            self._tool_tasks.pop(call_id, None)

    async def _execute_agent_with_confirm(self, request: str) -> str:
        """İsteği process_message hattından geçirir; onay istenirse ekran onayını bekler."""
        current_input = request
        final_parts: list = []

        for _ in range(5):  # zincirleme onaylarda sonsuz döngü koruması
            replies: list = []

            def _collect(text: str) -> None:
                if text:
                    replies.append(str(text))

            await asyncio.to_thread(self.run_agent_fn, current_input, _collect)

            approval_id = None
            approval_text = None
            non_approval = []
            for r in replies:
                cid = extract_approval_id(r)
                if cid and approval_id is None:
                    approval_id = cid
                    approval_text = r
                else:
                    non_approval.append(r)

            if approval_id is None:
                final_parts.extend(non_approval)
                break

            # Tehlikeli/tainted işlem: yalnız ekrandaki düğme onayı geçerli, 60 sn = red.
            approved, timed_out = await self._wait_for_confirm(approval_id, approval_text or "")
            if approved:
                current_input = f"/onay {approval_id}"
                continue

            # Red veya zaman aşımı -> runtime tarafında da temizce reddet.
            await asyncio.to_thread(self.run_agent_fn, f"/red {approval_id}", lambda _t: None)
            if timed_out:
                return "60 saniye içinde ekrandan onay verilmediği için işlem iptal edildi."
            return "İşlem kullanıcı tarafından ekrandan reddedildi ve çalıştırılmadı."

        text = "\n".join(p.strip() for p in final_parts if p and p.strip()).strip()
        return text or "İşlem tamamlandı."

    # -- ana istemci döngüsü --------------------------------------------------
    async def run(self) -> None:
        """İstemci WebSocket'i kapanana kadar ses köprüsünü çalıştırır."""
        await self._set_state("idle", force=True)
        try:
            while True:
                event = await self.client_ws.receive()
                ev_type = event.get("type")
                if ev_type == "websocket.disconnect":
                    break

                if event.get("bytes") is not None:
                    pcm = event["bytes"]
                    if pcm and self._active and self._gemini_ws is not None:
                        b64 = base64.b64encode(pcm).decode("ascii")
                        try:
                            await self._gemini_send_json({
                                "realtimeInput": {
                                    "audio": {
                                        "mimeType": "audio/pcm;rate=16000",
                                        "data": b64,
                                    }
                                }
                            })
                        except Exception as e:
                            log(f"[VOICE] ses çerçevesi gönderilemedi: {mask_secret(e, self.api_key)}", level="warning")
                    continue

                text = event.get("text")
                if not text:
                    continue
                try:
                    cmd = json.loads(text)
                except Exception:
                    await self._send_error("Geçersiz JSON mesajı.")
                    continue
                if not isinstance(cmd, dict):
                    continue

                msg_type = str(cmd.get("type") or "").strip().lower()
                if msg_type == "start":
                    await self._start_session(language=cmd.get("language"))
                elif msg_type == "stop":
                    await self._stop_session(emit_idle=True)
                elif msg_type == "confirm_reply":
                    cid = str(cmd.get("id") or "").strip().lower()
                    ok = bool(cmd.get("ok"))
                    fut = self._pending_confirms.get(cid)
                    if fut is not None and not fut.done():
                        fut.set_result(ok)
        except Exception as e:
            # WebSocketDisconnect veya beklenmeyen kapatma
            if type(e).__name__ != "WebSocketDisconnect":
                log(f"[VOICE] oturum hatası: {mask_secret(e, self.api_key)}", level="warning")
        finally:
            self._closed = True
            await self._stop_session(emit_idle=False)
            log("[VOICE] ses bağlantısı kapatıldı")
