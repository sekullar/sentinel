"""
Seçilebilir LLM sağlayıcı katmanı (core/llm.py).

Ollama varsayılan sağlayıcı olarak yerinde kalır; Gemini REST API üstüne
seçilebilir olarak eklenir. Kodun geri kalanı ollama.Client ile aynı arayüzü
(`chat`, `embed`, `generate`, `list`) kullanır; embedding (bge-m3) her zaman
yerel Ollama'da kalır.

Sabit güvenlik kuralları:
- Gemini API anahtarı ASLA koda, loga, hata mesajına veya GUI'ye gitmez.
- Anahtar okuma sırası: ortam değişkeni `GEMINI_API_KEY`, sonra
  `%LOCALAPPDATA%\\Sentinel\\gemini.key`.
- Ayarlar `%LOCALAPPDATA%\\Sentinel\\llm_settings.json` dosyasından 2 sn
  önbellekle okunur; çalışırken değişince yeniden başlatma gerekmez.
"""
import base64
import json
import os
import re
import threading
import time
from typing import Any, Callable, Optional

import requests

from core.logs import log

_LOCAL_APP_DATA = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
SENTINEL_DATA_DIR = os.path.join(_LOCAL_APP_DATA, "Sentinel")
GEMINI_KEY_PATH = os.path.join(SENTINEL_DATA_DIR, "gemini.key")
LLM_SETTINGS_PATH = os.path.join(SENTINEL_DATA_DIR, "llm_settings.json")

DEFAULT_PROVIDER = "ollama"
VALID_PROVIDERS = ("ollama", "gemini")
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.8-flash",
]

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"
GEMINI_TIMEOUT = 90
GEMINI_MAX_RETRIES = 2
SETTINGS_CACHE_TTL = 2.0

_settings_lock = threading.RLock()
_settings_cache: Optional[dict] = None
_settings_cache_at: float = 0.0

_API_KEY_RE = re.compile(r"AIza[0-9A-Za-z\-_]{10,}")
_DATA_URI_RE = re.compile(r"^data:([^;]+);base64,(.*)$", re.DOTALL)

_TYPE_MAP = {
    "string": "STRING",
    "integer": "INTEGER",
    "number": "NUMBER",
    "boolean": "BOOLEAN",
    "array": "ARRAY",
    "object": "OBJECT",
}

_ALLOWED_SCHEMA_KEYS = {
    "description",
    "format",
    "nullable",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
}


# ---------------------------------------------------------------------------
# Anahtar ve ayar yönetimi
# ---------------------------------------------------------------------------
def get_gemini_api_key() -> Optional[str]:
    """Okuma sırası: ortam değişkeni GEMINI_API_KEY -> %LOCALAPPDATA%\\Sentinel\\gemini.key."""
    env_key = (os.environ.get("GEMINI_API_KEY") or "").strip()
    if env_key:
        return env_key
    try:
        if os.path.isfile(GEMINI_KEY_PATH):
            with open(GEMINI_KEY_PATH, "r", encoding="utf-8") as f:
                file_key = f.read().strip()
            if file_key:
                return file_key
    except OSError:
        pass
    return None


def has_gemini_api_key() -> bool:
    return bool(get_gemini_api_key())


def mask_secret(text: Any, secret: Optional[str] = None) -> str:
    """Metin içindeki API anahtarını maskeler."""
    s = str(text or "")
    key = secret if secret is not None else get_gemini_api_key()
    if key:
        s = s.replace(key, "[GIZLI_ANAHTAR]")
    s = _API_KEY_RE.sub("[GIZLI_ANAHTAR]", s)
    return s


def _read_settings_disk() -> dict:
    provider = DEFAULT_PROVIDER
    gemini_model = DEFAULT_GEMINI_MODEL
    try:
        if os.path.isfile(LLM_SETTINGS_PATH):
            with open(LLM_SETTINGS_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                p = str(data.get("provider") or "").strip().lower()
                if p in VALID_PROVIDERS:
                    provider = p
                m = str(data.get("gemini_model") or "").strip()
                if m:
                    gemini_model = m
    except Exception as e:
        log(f"[LLM] ayar dosyası okunamadı, varsayılana dönülüyor: {mask_secret(e)}", level="warning")
    return {"provider": provider, "gemini_model": gemini_model}


def get_settings(force: bool = False) -> dict:
    """Aktif LLM ayarlarını 2 saniyelik önbellekle döner."""
    global _settings_cache, _settings_cache_at
    now = time.monotonic()
    with _settings_lock:
        if force or _settings_cache is None or (now - _settings_cache_at) >= SETTINGS_CACHE_TTL:
            _settings_cache = _read_settings_disk()
            _settings_cache_at = now
        return dict(_settings_cache)


def invalidate_settings_cache() -> None:
    global _settings_cache, _settings_cache_at
    with _settings_lock:
        _settings_cache = None
        _settings_cache_at = 0.0


def save_settings(provider: str, gemini_model: Optional[str] = None) -> dict:
    """LLM ayarlarını doğrular ve kalıcı olarak kaydeder."""
    global _settings_cache, _settings_cache_at
    prov = str(provider or "").strip().lower()
    if prov not in VALID_PROVIDERS:
        raise ValueError(f"Geçersiz sağlayıcı: '{provider}'. Geçerli değerler: ollama, gemini.")
    if prov == "gemini" and not has_gemini_api_key():
        raise ValueError(
            "Gemini API anahtarı bulunamadı. GEMINI_API_KEY ortam değişkenini veya "
            "%LOCALAPPDATA%\\Sentinel\\gemini.key dosyasını tanımlayın."
        )

    current = get_settings(force=True)
    model = str(gemini_model).strip() if gemini_model is not None and str(gemini_model).strip() else current["gemini_model"]
    if not model:
        model = DEFAULT_GEMINI_MODEL

    new_settings = {"provider": prov, "gemini_model": model}
    with _settings_lock:
        os.makedirs(os.path.dirname(LLM_SETTINGS_PATH), exist_ok=True)
        tmp = LLM_SETTINGS_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(new_settings, f, ensure_ascii=False, indent=2)
        os.replace(tmp, LLM_SETTINGS_PATH)
        _settings_cache = dict(new_settings)
        _settings_cache_at = time.monotonic()

    log(f"[LLM] sağlayıcı ayarlandı: provider={prov}, gemini_model={model}")
    return dict(new_settings)


def get_llm_status() -> dict:
    """/api/llm uç noktası için durum sözlüğü (API anahtarını ASLA içermez)."""
    s = get_settings(force=True)
    models = list(GEMINI_MODELS)
    if s["gemini_model"] and s["gemini_model"] not in models:
        models.insert(0, s["gemini_model"])
    return {
        "provider": s["provider"],
        "gemini_model": s["gemini_model"],
        "gemini_key_present": has_gemini_api_key(),
        "models": models,
    }


def is_gemini_active() -> bool:
    return get_settings()["provider"] == "gemini"


# ---------------------------------------------------------------------------
# Ollama-uyumlu yanıt nesneleri (hem dict hem attribute erişimi)
# ---------------------------------------------------------------------------
class _AttrDict(dict):
    def __getattr__(self, name: str) -> Any:
        try:
            return self[name]
        except KeyError as exc:
            raise AttributeError(name) from exc

    def __setattr__(self, name: str, value: Any) -> None:
        self[name] = value


class ChatMessage(_AttrDict):
    def __init__(self, role: str = "assistant", content: str = "", **extra):
        super().__init__(role=role, content=content, **extra)


class ChatResponse(_AttrDict):
    def __init__(self, content: str, model: str = "", role: str = "assistant", done: bool = True, **extra):
        msg = ChatMessage(role=role, content=content)
        super().__init__(model=model, message=msg, done=done, **extra)


class GenerateResponse(_AttrDict):
    def __init__(self, response: str = "", model: str = "", done: bool = True, **extra):
        super().__init__(model=model, response=response, done=done, **extra)


class ModelInfo(_AttrDict):
    def __init__(self, model: str):
        super().__init__(model=model, name=model)


class ListResponse(_AttrDict):
    def __init__(self, models: list):
        super().__init__(models=[m if isinstance(m, ModelInfo) else ModelInfo(str(m)) for m in models])


# ---------------------------------------------------------------------------
# Ollama <-> Gemini dönüşümleri
# ---------------------------------------------------------------------------
def detect_image_mime(image_data: Any) -> tuple:
    """Base64 string veya bytes görselden (mime_type, clean_b64) döner."""
    if isinstance(image_data, (bytes, bytearray)):
        b64 = base64.b64encode(bytes(image_data)).decode("ascii")
        mime = None
    else:
        raw = str(image_data or "").strip()
        m = _DATA_URI_RE.match(raw)
        if m:
            mime = m.group(1).strip()
            b64 = m.group(2).strip()
        else:
            mime = None
            b64 = raw

    if not mime:
        if b64.startswith("iVBORw0KGgo"):
            mime = "image/png"
        elif b64.startswith("/9j/"):
            mime = "image/jpeg"
        elif b64.startswith("UklGR"):
            mime = "image/webp"
        elif b64.startswith("R0lGOD"):
            mime = "image/gif"
        else:
            mime = "image/jpeg"
    return mime, b64


def ollama_messages_to_gemini(messages: list) -> tuple:
    """Ollama mesaj listesini (systemInstruction, contents) ikilisine çevirir."""
    system_parts = []
    contents = []

    for msg in messages or []:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").strip().lower()
        content = msg.get("content")
        images = msg.get("images") or []

        if role == "system":
            if content is not None and str(content).strip():
                system_parts.append(str(content))
            continue

        gemini_role = "model" if role == "assistant" else "user"
        parts = []
        if content is not None and str(content) != "":
            parts.append({"text": str(content)})
        for img in images:
            if img is None or img == "":
                continue
            mime, b64 = detect_image_mime(img)
            if b64:
                parts.append({"inlineData": {"mimeType": mime, "data": b64}})

        if not parts:
            parts.append({"text": ""})

        # Ardışık aynı roldeki mesajları birleştir (Gemini alternatif user/model bekler).
        if contents and contents[-1]["role"] == gemini_role:
            contents[-1]["parts"].extend(parts)
        else:
            contents.append({"role": gemini_role, "parts": parts})

    system_instruction = (
        {"parts": [{"text": "\n\n".join(system_parts)}]} if system_parts else None
    )
    if not contents:
        contents = [{"role": "user", "parts": [{"text": ""}]}]
    return system_instruction, contents


def convert_schema_for_gemini(schema: dict) -> tuple:
    """Ollama JSON Schema dict'ini Gemini responseSchema formatına çevirir.

    Gemini boş/serbest `{"type": "object"}` (properties olmadan) alanlarını reddettiği
    için bunları JSON-string alanına çevirir ve yollarını döner; dönüşte
    `restore_free_object_fields` ile tekrar dict'e parse edilir.

    Dönen: (gemini_schema, free_object_paths)
    """
    free_paths: list = []

    def _conv(node: Any, path: tuple) -> dict:
        if not isinstance(node, dict):
            return {"type": "STRING"}

        raw_type = node.get("type")
        nullable = bool(node.get("nullable", False))
        if isinstance(raw_type, list):
            non_null = [t for t in raw_type if str(t).lower() != "null"]
            if len(non_null) < len(raw_type):
                nullable = True
            raw_type = non_null[0] if non_null else "string"

        if not raw_type:
            if "properties" in node:
                raw_type = "object"
            elif "items" in node:
                raw_type = "array"
            else:
                raw_type = "string"

        norm_type = str(raw_type).strip().lower()
        g_type = _TYPE_MAP.get(norm_type, "STRING")

        # Serbest nesne (properties yok ya da boş) -> JSON string alanı
        if g_type == "OBJECT":
            props = node.get("properties")
            if not isinstance(props, dict) or len(props) == 0:
                free_paths.append(path)
                desc = str(node.get("description") or "").strip()
                hint = 'Geçerli JSON nesnesi string olarak (örn. "{}" veya "{\\"key\\":\\"val\\"}").'
                out = {
                    "type": "STRING",
                    "description": f"{desc} {hint}".strip() if desc else hint,
                }
                if nullable:
                    out["nullable"] = True
                return out

            out = {"type": "OBJECT"}
            for k in _ALLOWED_SCHEMA_KEYS:
                if k in node and node[k] is not None:
                    out[k] = node[k]
            if nullable:
                out["nullable"] = True

            conv_props = {}
            for prop_name, prop_schema in props.items():
                conv_props[str(prop_name)] = _conv(prop_schema, path + (str(prop_name),))
            out["properties"] = conv_props

            req = node.get("required")
            if isinstance(req, list):
                valid_req = [r for r in req if r in conv_props]
                if valid_req:
                    out["required"] = valid_req
            return out

        out = {"type": g_type}
        for k in _ALLOWED_SCHEMA_KEYS:
            if k in node and node[k] is not None:
                out[k] = node[k]
        if nullable:
            out["nullable"] = True

        if g_type == "STRING" and isinstance(node.get("enum"), list) and node["enum"]:
            out["enum"] = [str(v) for v in node["enum"]]

        if g_type == "ARRAY":
            items = node.get("items")
            out["items"] = _conv(items, path + ("*",)) if isinstance(items, dict) else {"type": "STRING"}

        return out

    converted = _conv(schema, ())
    return converted, free_paths


def _restore_at_path(obj: Any, path: tuple) -> None:
    if not path:
        return
    head, tail = path[0], path[1:]
    if head == "*":
        if isinstance(obj, list):
            for idx, item in enumerate(obj):
                if not tail:
                    obj[idx] = _parse_json_object_value(item)
                else:
                    _restore_at_path(item, tail)
        return
    if not isinstance(obj, dict) or head not in obj:
        return
    if not tail:
        obj[head] = _parse_json_object_value(obj[head])
    else:
        _restore_at_path(obj[head], tail)


def _parse_json_object_value(val: Any) -> Any:
    if isinstance(val, dict):
        return val
    if val is None:
        return {}
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return {}
        try:
            parsed = json.loads(s)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def restore_free_object_fields(raw_text: str, free_object_paths: list) -> str:
    """Gemini'den dönen JSON metninde JSON-string'e çevrilmiş serbest nesne alanlarını geri dict yapar."""
    if not free_object_paths:
        return raw_text
    text = str(raw_text or "").strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, flags=re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    try:
        data = json.loads(text)
    except Exception:
        return raw_text

    if () in free_object_paths:
        data = _parse_json_object_value(data)
    else:
        for path in free_object_paths:
            _restore_at_path(data, path)
    return json.dumps(data, ensure_ascii=False)


def build_gemini_request(
    messages: list,
    format: Any = None,
    options: Optional[dict] = None,
) -> tuple:
    """Gemini :generateContent gövdesini ve free_object_paths listesini oluşturur."""
    system_instruction, contents = ollama_messages_to_gemini(messages)
    payload: dict = {"contents": contents}
    if system_instruction is not None:
        payload["systemInstruction"] = system_instruction

    gen_cfg: dict = {}
    free_paths: list = []

    if isinstance(options, dict):
        if options.get("temperature") is not None:
            try:
                gen_cfg["temperature"] = float(options["temperature"])
            except (TypeError, ValueError):
                pass
        if options.get("top_p") is not None:
            try:
                gen_cfg["topP"] = float(options["top_p"])
            except (TypeError, ValueError):
                pass
        if options.get("top_k") is not None:
            try:
                gen_cfg["topK"] = int(options["top_k"])
            except (TypeError, ValueError):
                pass
        # num_ctx Gemini için geçerli değildir, yok sayılır.

    if format == "json":
        gen_cfg["responseMimeType"] = "application/json"
    elif isinstance(format, dict) and format:
        gen_cfg["responseMimeType"] = "application/json"
        gemini_schema, free_paths = convert_schema_for_gemini(format)
        gen_cfg["responseSchema"] = gemini_schema

    if gen_cfg:
        payload["generationConfig"] = gen_cfg

    return payload, free_paths


def extract_gemini_text(response_json: dict) -> str:
    """Gemini generateContent JSON yanıtından model metnini çıkarır (thought parçalarını atlar)."""
    candidates = response_json.get("candidates") or []
    if not candidates:
        block = (response_json.get("promptFeedback") or {}).get("blockReason")
        if block:
            raise RuntimeError(f"Gemini yanıtı engellendi ({block}).")
        return ""
    content = candidates[0].get("content") or {}
    parts = content.get("parts") or []
    texts = []
    fallback_texts = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        t = part.get("text")
        if t is None:
            continue
        if part.get("thought") is True:
            fallback_texts.append(str(t))
        else:
            texts.append(str(t))
    if texts:
        return "".join(texts)
    return "".join(fallback_texts)


def _call_gemini_rest(
    model: str,
    messages: list,
    format: Any = None,
    options: Optional[dict] = None,
    timeout: int = GEMINI_TIMEOUT,
    session: Optional[Any] = None,
) -> ChatResponse:
    """Gemini REST generateContent çağrısı (x-goog-api-key, 429/5xx için 2 kez üstel geri çekilme)."""
    api_key = get_gemini_api_key()
    if not api_key:
        raise RuntimeError(
            "Gemini API anahtarı bulunamadı. GEMINI_API_KEY ortam değişkenini veya "
            "%LOCALAPPDATA%\\Sentinel\\gemini.key dosyasını kontrol edin."
        )

    clean_model = str(model or DEFAULT_GEMINI_MODEL).strip()
    if clean_model.startswith("models/"):
        clean_model = clean_model[len("models/"):]

    url = f"{GEMINI_API_BASE}/models/{clean_model}:generateContent"
    payload, free_paths = build_gemini_request(messages, format=format, options=options)
    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
    }
    requester = session if session is not None else requests

    last_err: Optional[Exception] = None
    for attempt in range(GEMINI_MAX_RETRIES + 1):
        try:
            resp = requester.post(url, headers=headers, json=payload, timeout=timeout)
            status = resp.status_code
            if status == 429 or 500 <= status < 600:
                body_snippet = mask_secret(resp.text[:300], api_key)
                last_err = RuntimeError(f"Gemini HTTP {status} hatası: {body_snippet}")
                if attempt < GEMINI_MAX_RETRIES:
                    backoff = 2 ** attempt
                    log(
                        f"[LLM] Gemini geçici hata (HTTP {status}), {backoff} sn sonra yeniden denenecek "
                        f"({attempt + 1}/{GEMINI_MAX_RETRIES})",
                        level="warning",
                    )
                    time.sleep(backoff)
                    continue
                raise last_err

            if status >= 400:
                body_snippet = mask_secret(resp.text[:400], api_key)
                raise RuntimeError(f"Gemini API hatası (HTTP {status}): {body_snippet}")

            data = resp.json()
            text = extract_gemini_text(data)
            if free_paths:
                text = restore_free_object_fields(text, free_paths)
            return ChatResponse(content=text, model=clean_model, role="assistant", done=True)

        except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as e:
            last_err = RuntimeError(f"Gemini bağlantı/zaman aşımı hatası: {mask_secret(e, api_key)}")
            if attempt < GEMINI_MAX_RETRIES:
                backoff = 2 ** attempt
                log(
                    f"[LLM] Gemini bağlantı hatası, {backoff} sn sonra yeniden denenecek "
                    f"({attempt + 1}/{GEMINI_MAX_RETRIES}): {mask_secret(e, api_key)}",
                    level="warning",
                )
                time.sleep(backoff)
                continue
            raise last_err from None
        except RuntimeError:
            raise
        except Exception as e:
            raise RuntimeError(f"Gemini çağrısı başarısız: {mask_secret(e, api_key)}") from None

    raise last_err or RuntimeError("Gemini çağrısı başarısız oldu.")


# ---------------------------------------------------------------------------
# LLMRouter: ollama.Client ile birebir uyumlu sarmalayıcı
# ---------------------------------------------------------------------------
class LLMRouter:
    """ollama.Client arayüzünü sunan, ayara göre Ollama veya Gemini'ye yönlendiren yönlendirici.

    embed() çağrıları her zaman gerçek yerel Ollama istemcisine gider.
    """

    def __init__(
        self,
        ollama_client: Any = None,
        ollama_factory: Optional[Callable[[], Any]] = None,
    ):
        self._ollama_client = ollama_client
        self._ollama_factory = ollama_factory
        self._ollama_lock = threading.Lock()

    def _get_ollama(self) -> Any:
        if self._ollama_client is not None:
            return self._ollama_client
        with self._ollama_lock:
            if self._ollama_client is None:
                if self._ollama_factory is not None:
                    self._ollama_client = self._ollama_factory()
                else:
                    import ollama
                    host = (os.environ.get("OLLAMA_HOST") or "").strip()
                    if not host or host.split("://")[-1].split(":")[0] in ("0.0.0.0", "", "::"):
                        host = "http://127.0.0.1:11434"
                    elif "://" not in host:
                        host = f"http://{host}"
                    self._ollama_client = ollama.Client(host=host)
        return self._ollama_client

    @staticmethod
    def active_provider() -> str:
        return get_settings()["provider"]

    def chat(
        self,
        model: Optional[str] = None,
        messages: Optional[list] = None,
        format: Any = None,
        options: Optional[dict] = None,
        stream: bool = False,
        keep_alive: Any = None,
        **kw,
    ) -> Any:
        settings = get_settings()
        if settings["provider"] == "gemini":
            # Yerel model adları (MODEL_NAME, PLANNER_MODEL, VISION_MODEL vb.) Gemini modeliyle değiştirilir.
            gemini_model = settings["gemini_model"] or DEFAULT_GEMINI_MODEL
            resp = _call_gemini_rest(
                model=gemini_model,
                messages=messages or [],
                format=format,
                options=options,
            )
            if stream:
                return iter([resp])
            return resp

        client = self._get_ollama()
        call_kwargs = dict(kw)
        if model is not None:
            call_kwargs["model"] = model
        if messages is not None:
            call_kwargs["messages"] = messages
        if format is not None:
            call_kwargs["format"] = format
        if options is not None:
            call_kwargs["options"] = options
        if stream:
            call_kwargs["stream"] = stream
        if keep_alive is not None:
            call_kwargs["keep_alive"] = keep_alive
        return client.chat(**call_kwargs)

    def embed(self, *args, **kwargs) -> Any:
        """Embedding (bge-m3) HER ZAMAN yerel Ollama'da kalır."""
        return self._get_ollama().embed(*args, **kwargs)

    def embeddings(self, *args, **kwargs) -> Any:
        """Eski embedding imzası da yerel Ollama'ya gider."""
        return self._get_ollama().embeddings(*args, **kwargs)

    def generate(self, model: Optional[str] = None, prompt: str = "", keep_alive: Any = None, **kwargs) -> Any:
        settings = get_settings()
        if settings["provider"] == "gemini":
            # VRAM boşaltma çağrısı (prompt="" ve keep_alive=0): Gemini için no-op.
            if not prompt and keep_alive == 0:
                return GenerateResponse(response="", model=settings["gemini_model"], done=True)
            resp = self.chat(
                model=settings["gemini_model"],
                messages=[{"role": "user", "content": prompt}],
                format=kwargs.get("format"),
                options=kwargs.get("options"),
            )
            return GenerateResponse(response=resp["message"]["content"], model=resp["model"], done=True)

        call_kwargs = dict(kwargs)
        if model is not None:
            call_kwargs["model"] = model
        call_kwargs["prompt"] = prompt
        if keep_alive is not None:
            call_kwargs["keep_alive"] = keep_alive
        return self._get_ollama().generate(**call_kwargs)

    def list(self, *args, **kwargs) -> Any:
        settings = get_settings()
        if settings["provider"] == "gemini":
            return ListResponse([settings["gemini_model"] or DEFAULT_GEMINI_MODEL])
        return self._get_ollama().list(*args, **kwargs)


def get_client(
    ollama_client: Any = None,
    ollama_factory: Optional[Callable[[], Any]] = None,
) -> LLMRouter:
    """Verilen ollama_client (veya lazy factory) üstüne LLMRouter döner."""
    if isinstance(ollama_client, LLMRouter):
        return ollama_client
    return LLMRouter(ollama_client=ollama_client, ollama_factory=ollama_factory)


def ensure_router(client: Any) -> Any:
    """Eğer client ham bir ollama.Client ise LLMRouter ile sarar; sahte/test istemcilerine dokunmaz."""
    if client is None or isinstance(client, LLMRouter):
        return client
    try:
        import ollama
        if isinstance(client, ollama.Client):
            return LLMRouter(ollama_client=client)
    except Exception:
        pass
    return client
