"""
Sentinel - Basit pub/sub bildirim sistemi.

Web sunucusu, CLI, Telegram gibi tüketiciler subscribe olur; WhatsApp
servisi gibi arka plan bileşenleri notify() çağırır. Böylece "kullanıcıya
önemli bir şey söyle" ihtiyacı, ana sohbet geçmişine KARIŞMADAN karşılanır.
"""

import threading

_subscribers = set()
_lock = threading.Lock()


def subscribe(fn):
    with _lock:
        _subscribers.add(fn)


def unsubscribe(fn):
    with _lock:
        _subscribers.discard(fn)


def notify(text: str, source: str = "system"):
    """Tüm abonelere (text, source) iletir. Hata fırlatmaz."""
    with _lock:
        subs = list(_subscribers)
    for fn in subs:
        try:
            fn(text, source)
        except Exception:
            pass