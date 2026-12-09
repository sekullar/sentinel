"""
Sentinel - Log yönetimi (core/logs.py)

Amaç: CLI'de SADECE gerçek konuşma (Sen: / Sentinel: cevabın) görünsün.
Plugin yükleme, BG servisleri (mail nöbetçisi, away scheduler), ve her turdaki
ham model çıktısı + tool sonucu core/logs.py üzerinden sentinel.log dosyasına
yazılıyor. Canlı izlemek için ayrı bir terminalde: tail -f sentinel.log

Kullanım (herhangi bir dosyada):
    from core.logs import log
    log("bir şeyler oldu")
    log("ciddi bir hata", level="error")

NOT: bazı üçüncü parti kütüphaneler (browser-use, google-api-python-client
gibi) kendi içlerinde logging.basicConfig() çağırıp ROOT logger'a bir handler
ekliyor. Python'ın logging sistemi varsayılan olarak her kaydı root'a da
propagate ettiği için, bu tür bir kütüphane kurulunca "sentinel" logger'ının
kayıtları da SESSİZCE console'a sızmaya başlıyordu (CLI temiz kalsın diye
tasarlanan ayrım bozuluyordu). propagate=False bunu kalıcı olarak keser.
"""
import logging
from logging.handlers import RotatingFileHandler

_logger = logging.getLogger("sentinel")
_logger.setLevel(logging.DEBUG)
_logger.propagate = False  # root logger'a sızma - üçüncü parti kütüphaneler
                            # root'a handler eklese bile CLI'ye düşmesin

if not _logger.handlers:
    _handler = RotatingFileHandler(
        "sentinel.log", maxBytes=1_000_000, backupCount=3, encoding="utf-8"
    )
    _handler.setFormatter(
        logging.Formatter(
            "%(asctime)s [%(levelname)s] %(message)s",
            datefmt="%H:%M:%S",
        )
    )
    _logger.addHandler(_handler)

# Üçüncü parti kütüphanelerin kendi logger'larını da sadece sentinel.log'a
# değil, hiçbir yere (ya da en fazla WARNING üstünü) yazdırıyoruz - bunlar
# bizim log formatımızı kullanmıyor, console'a çıplak satır olarak düşüyorlardı.
_NOISY_LOGGER_NAMES = (
    "googleapiclient.discovery_cache",
    "googleapiclient",
    "browser_use",
    "playwright",
    "asyncio",
    "httpx",
    "httpcore",
    "urllib3",
)

for _noisy_logger_name in _NOISY_LOGGER_NAMES:
    logging.getLogger(_noisy_logger_name).setLevel(logging.WARNING)

_external_logging_configured = False


def configure_external_logging() -> None:
    """core/browser_task.py gibi modüllerin dosya başında çağırdığı,
    üçüncü parti kütüphanelerin gürültüsünü susturan fonksiyon. Yukarıdaki
    for döngüsü zaten modül import edildiği an bunu bir kez yapıyor - bu
    fonksiyon idempotent bir tekrar-çağrı güvencesi sağlıyor (birden fazla
    modül import zamanında çağırsa bile sorun çıkarmaz) ve ileride ek
    üçüncü parti logger'lar eklemek istersen tek bir yer olsun diye var."""
    global _external_logging_configured
    if _external_logging_configured:
        return
    _external_logging_configured = True

    for _name in _NOISY_LOGGER_NAMES:
        logging.getLogger(_name).setLevel(logging.WARNING)


def log(msg: str, level: str = "info") -> None:
    getattr(_logger, level, _logger.info)(msg)
    if _subscribers:
        _publish(level, msg)


# ---------------------------------------------------------------------------
# PUB/SUB - GUI'nin canlı log paneli için (core/web_server.py). dosyayı
# tail etmek yerine, her log() çağrısı kayıtlı abonelere de anında iletiliyor.
# Callback'ler log()'u çağıran HANGİ thread'den geliyorsa o thread'de,
# senkron olarak çalıştırılır - web_server kendi tarafında (asyncio event
# loop'a run_coroutine_threadsafe ile geçiş yaparak) thread-safe hale
# getirmekle yükümlü, burada asyncio'ya hiç bağımlılık yok.
# ---------------------------------------------------------------------------
import threading as _threading

_subscribers: "list[callable]" = []
_subscribers_lock = _threading.Lock()


def subscribe(callback) -> None:
    """callback(level: str, msg: str) imzasında bir fonksiyon alır, her
    log() çağrısında (level, msg) ile çağrılır. Bir callback'in içindeki
    hata log sistemini bozmasın diye _publish() içinde try/except var."""
    with _subscribers_lock:
        if callback not in _subscribers:
            _subscribers.append(callback)


def unsubscribe(callback) -> None:
    with _subscribers_lock:
        if callback in _subscribers:
            _subscribers.remove(callback)


def _publish(level: str, msg: str) -> None:
    with _subscribers_lock:
        callbacks = list(_subscribers)
    for cb in callbacks:
        try:
            cb(level, msg)
        except Exception:
            pass  # bir abonenin patlaması diğer abonelere/log sistemine yansımasın