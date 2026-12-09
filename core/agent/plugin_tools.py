"""
Sentinel Agent Runtime - Mevcut eklentilerin araç adaptörleri (core/agent/plugin_tools.py)

Eklentilerin kendileri DEĞİŞMEZ; her biri hâlâ tek bir metin sorgusu alır
("başlık|tarih|tarih", "delete|yol" gibi). Bu dosya o küçük sözdizimlerini
yapılandırılmış parametrelere çevirir ve her araca risk seviyesi atar:
model artık `|` ayraçlarıyla uğraşmaz, risk kararını kod verir.

Sadece main.py'de BAŞARIYLA yüklenmiş eklentiler araç olur (GUI'den kapatılanlar gelmez).
"""
import datetime
import re
from typing import Callable, Optional

from core.agent.tools import DESTRUCTIVE, OUTBOUND, READ, REVERSIBLE, Tool, ToolRegistry, ToolResult

_TOKEN_RE = re.compile(r"confirm\|([0-9a-zA-Z]+)")


_BROWSER_RISKY = re.compile(
    r"giriş yap|oturum aç|login|sign in|şifre|parola|satın al|sipariş|sepete|ödeme|öde\b|kredi kart|kart bilgi|gönder|mesaj|mail|"
    r"e-posta|yorum yap|paylaş|abone ol|beğen|form|kaydol|üye ol|başvur|rezervasyon|randevu|sil\b|yükle|upload", re.I)   # dosya yüklemek dışarı veri göndermektir


def _wrap(raw) -> ToolResult:
    """Eklentilerin metin sonucunu standart sonuca çevirir: 'ERROR' ile başlıyorsa başarısız."""
    if isinstance(raw, list):
        raw = "\n".join(map(str, raw)) if raw else "(hiçbir şey bulunamadı)"
    text = str(raw if raw is not None else "").strip()
    if text.upper().startswith("ERROR"):
        return ToolResult(False, error=text)
    return ToolResult(True, data=text or "(boş sonuç)")


def _arg(args: dict, name: str, default: str = "") -> str:
    value = args.get(name, default)
    return str(value).strip() if value is not None else default


def _calendar_end(start: str, end: str) -> str:
    if end:
        return end
    try:
        return (datetime.datetime.fromisoformat(start) + datetime.timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M")
    except ValueError:
        return start


def _file_destructive(mod, op: str) -> Callable[[dict], ToolResult]:
    """write/delete: eklenti kendi onay token'ını döner. Bu araç runtime'ın onay kapısından
    (kullanıcı /onay dedikten) SONRA çalıştığı için token burada otomatik onaylanır."""
    def run(args: dict) -> ToolResult:
        path = _arg(args, "path")
        query = f"{op}|{path}" if op == "delete" else f"{op}|{path}|{_arg(args, 'content')}"
        first = str(mod.explore(query))
        token = _TOKEN_RE.search(first)
        if token is None:
            return _wrap(first)
        return _wrap(mod.explore(f"confirm|{token.group(1)}"))
    return run


def _specs(mod, memory) -> dict:
    """eklenti adı -> o eklentinin araçları. Lambda'lar modülü (mod) kapatır."""
    explore = lambda q: _wrap(mod.explore(q))  # noqa: E731
    return {
        "web_search": [
            Tool("web_search", "Web'de güncel bilgi arar (aylık kotalı; zaten bildiğin şeyler için kullanma)",
                 {"query": "arama metni"}, lambda a: _wrap(mod.search(_arg(a, "query"))), READ,
                 untrusted_output=True),
        ],
        "file_explorer": [
            Tool("file_roots", "İzinli klasörleri listeler", {}, lambda a: explore("roots|-"), READ),
            Tool("file_list", "Bir klasörün içeriğini listeler", {"path": "klasör yolu"},
                 lambda a: explore(f"list|{_arg(a, 'path')}"), READ),
            Tool("file_find", "İzinli klasörlerde dosya/klasör adı arar",
                 {"folder": "klasör yolu ya da '-' (hepsi)", "pattern": "ad ya da *.pdf gibi desen"},
                 lambda a: explore(f"find|{_arg(a, 'folder', '-') or '-'}|{_arg(a, 'pattern')}"), READ),
            Tool("file_read", "Metin dosyası okur", {"path": "dosya yolu"},
                 lambda a: explore(f"read|{_arg(a, 'path')}"), READ, untrusted_output=True),
            Tool("file_search", "Dosya içeriklerinde metin arar",
                 {"folder": "klasör yolu ya da '-'", "text": "aranan ifade"},
                 lambda a: explore(f"search|{_arg(a, 'folder', '-') or '-'}|{_arg(a, 'text')}"), READ,
                 untrusted_output=True),
            Tool("file_create", "YENİ dosya oluşturur (varsa hata verir)", {"path": "dosya yolu", "content": "içerik"},
                 lambda a: explore(f"create|{_arg(a, 'path')}|{_arg(a, 'content')}"), REVERSIBLE),
            Tool("file_append", "Var olan dosyanın sonuna ekler", {"path": "dosya yolu", "content": "eklenecek metin"},
                 lambda a: explore(f"append|{_arg(a, 'path')}|{_arg(a, 'content')}"), REVERSIBLE),
            Tool("file_write", "Var olan dosyanın TAMAMINI değiştirir (eski hali çöpe gider)",
                 {"path": "dosya yolu", "content": "yeni tam içerik"}, _file_destructive(mod, "write"), DESTRUCTIVE),
            Tool("file_delete", "Dosyayı siler (30 gün çöpte kalır)", {"path": "dosya yolu"},
                 _file_destructive(mod, "delete"), DESTRUCTIVE),
            Tool("file_restore", "Silinmiş dosyayı çöpten geri getirir", {"path": "dosya yolu"},
                 lambda a: explore(f"restore|{_arg(a, 'path')}"), REVERSIBLE),
        ],
        "spotify": [
            Tool("spotify_play", "Spotify'da şarkı çalar", {"query": "şarkı adı ve biliyorsan sanatçı"},
                 lambda a: _wrap(mod.play(_arg(a, "query"))), REVERSIBLE),
        ],
        "steam": [
            Tool("launch_game", "Steam oyunu başlatır (kısaltmalar da olur: cs2, rdr2)",
                 {"name": "oyun adı (kullanıcının dediği gibi)"},
                 lambda a: _wrap(mod.launch_game(_arg(a, "name"))), REVERSIBLE),
            Tool("list_games", "Bilgisayarda yüklü Steam oyunlarının tam listesi", {},
                 lambda a: _wrap(mod.list_games()), READ),
        ],
        "calendar_list": [
            Tool("calendar_list", "Önümüzdeki 7 günün takvim etkinliklerini listeler", {},
                 lambda a: _wrap(mod.list_upcoming("-")), READ),
        ],
        "calendar_create": [
            Tool("calendar_create", "Takvime etkinlik ekler",
                 {"title": "başlık", "start": "YYYY-MM-DDTHH:MM", "end": "YYYY-MM-DDTHH:MM (boşsa +1 saat)"},
                 lambda a: _wrap(mod.create_event(
                     f"{_arg(a, 'title')}|{_arg(a, 'start')}|{_calendar_end(_arg(a, 'start'), _arg(a, 'end'))}")),
                 REVERSIBLE),
        ],
        "calendar_update": [
            Tool("calendar_update", "Var olan bir etkinliği değiştirir",
                 {"event": "hangi etkinlik", "changes": "yeni bilgiler (tarih YYYY-MM-DDTHH:MM)"},
                 lambda a: _wrap(mod.update_event(f"{_arg(a, 'event')}|{_arg(a, 'changes')}")), DESTRUCTIVE),
        ],
        "calendar_delete": [
            Tool("calendar_delete", "Takvimden etkinlik siler", {"event": "hangi etkinlik (tarih/saatle)"},
                 lambda a: _wrap(mod.delete_event(_arg(a, "event"))), DESTRUCTIVE),
        ],
        "mail_check": [
            Tool("check_mail", "Son mailleri getirir", {"account": "gmail (tüm bağlı hesaplar) ya da hesabın e-posta adresi"},
                 lambda a: _wrap(mod.check_mail(_arg(a, "account"))), READ, untrusted_output=True),
        ],
        "mail_send": [
            Tool("send_mail", "Mail gönderir",
                 {"account": "gönderen hesabın e-posta adresi (tek hesap varsa gmail)", "to": "alıcı adresi", "subject": "konu", "body": "içerik"},
                 lambda a: _wrap(mod.send_mail(
                     f"{_arg(a, 'account')}|{_arg(a, 'to')}|{_arg(a, 'subject')}|{_arg(a, 'body')}")), OUTBOUND),
        ],
        "away_toggle": [
            Tool("toggle_away_mode", "Away modunu açar/kapatır", {"state": "aç ya da kapat"},
                 lambda a: _wrap(mod.toggle(_arg(a, "state", "aç"))), REVERSIBLE),
        ],
        "system_monitor": [
            Tool("battery_status", "Pil yüzdesini okur", {}, lambda a: _wrap(mod.get_status("-")), READ),
        ],
        "power_lock": [
            Tool("lock_computer", "Bilgisayarı kilitler", {}, lambda a: _wrap(mod.lock_computer("-")), REVERSIBLE),
        ],
        "power_shutdown": [
            Tool("request_shutdown", "Bilgisayarı kapatır", {"seconds": "kaç saniye sonra (en az 60, en fazla 3600)"},
                 lambda a: _wrap(mod.request_shutdown(_arg(a, "seconds", "120"))),
                 DESTRUCTIVE),
        ],
        "power_cancel_shutdown": [
            Tool("cancel_shutdown", "Zamanlanmış kapatmayı iptal eder", {},
                 lambda a: _wrap(mod.cancel_shutdown("-")), REVERSIBLE),
        ],
        "file_send": [
            Tool("file_send", "İzinli klasördeki bir dosyayı kullanıcının Telegram'ına gönderir",
                 {"path": "dosya yolu"}, lambda a: _wrap(mod.send_file(_arg(a, "path"))), OUTBOUND),
        ],
        "image_gen": [
            Tool("generate_image", "Görsel üretir (yavaş)", {"prompt": "görselin İNGİLİZCE açıklaması"},
                 lambda a: _wrap(mod.generate(_arg(a, "prompt"))), REVERSIBLE),
        ],
        "image_send": [
            Tool("send_image_telegram", "Üretilmiş görseli kullanıcının Telegram'ına gönderir",
                 {"filename": "dosya_adı.png"}, lambda a: _wrap(mod.send_to_telegram(_arg(a, "filename"))), REVERSIBLE),
        ],
        "browser_task": [
            # Okuma/arama işleri geri alınabilir; giriş, satın alma, gönderme, form doldurma geçen görevler onaylı.
            # (browser_task da görevde açıkça istenmeyen beğen/abone/sil/satın al/gönder düğmelerini engeller.)
            Tool("browser_task", "Tarayıcıda web işi: sitede arama, ilk videoyu/sonucu açma, ürünleri fiyatıyla "
                 "listeleme, sayfa okuyup özetleme; her sitede form doldurma, giriş, seçim, dosya yükleme (yüklenecek "
                 "dosyanın tam yolunu görevde yaz), çok adımlı gezinme (yarım dakika-birkaç dakika sürer)",
                 {"task": "kullanıcının isteği, kendi sözleriyle: site, aranacak ifade, istenen sonuç"},
                 lambda a: _wrap(mod.browser_task(_arg(a, "task"))), REVERSIBLE,
                 risk_fn=lambda a: OUTBOUND if _BROWSER_RISKY.search(_arg(a, "task")) else REVERSIBLE,
                 untrusted_output=True),
        ],
        "whatsapp": [
            # Otomatik yanıt modu başkalarına kullanıcı adına yazar: dışarıya gönderim sayılır.
            Tool("whatsapp_status",
                 "WhatsApp otomatik yanıt modunu açar/durum metnini ayarlar ya da kapatır. Tanıtım cümlesini "
                 "sistem kendisi ekler, metne yazma",
                 {"text": "WhatsApp asistanına talimat: kullanıcı hakkında 3. şahısla, kullanıcının "
                          "söylediklerini (nerede olduğu, acilse ne yapılacağı) AYNEN koruyarak yaz. "
                          "Örn: 'Ahmet şu an derste. Acil bir durum varsa onu telefonla arasınlar.' "
                          "Kapatmak için 'kapat'"},
                 lambda a: _wrap(mod.set_status(_arg(a, "text"))), OUTBOUND),
        ],
    }


def _schedule_tool(clock: Callable[[], datetime.datetime]) -> Tool:
    """Faz 3'teki gerçek zamanlayıcı gelene kadar: companion'ın hatırlatma altyapısına bağlanır.
    Zamanı gelince companion uyanır ve notu bağlamında görür."""
    def run(args: dict) -> ToolResult:
        from core import companion
        now = clock()
        at = _arg(args, "at")
        minutes = _arg(args, "in_minutes")
        if minutes and not at:
            try:
                at = (now + datetime.timedelta(minutes=float(minutes))).strftime("%Y-%m-%dT%H:%M")
            except ValueError:
                return ToolResult(False, error="in_minutes sayı olmalı")
        if not at:
            return ToolResult(False, error="at ya da in_minutes gerekli")
        added = companion.add_reminders([{"at": at, "why": _arg(args, "note")}], now)
        if not added:
            return ToolResult(False, error=f"kurulamadı (geçersiz/çok uzak zaman, aynı saatte başka kontrol ya da sınır dolu): {at}")
        return ToolResult(True, f"{added[0]['at']} için kontrol kuruldu: {added[0]['why']}")
    return Tool("schedule", "Kendine ileri bir zamanda kontrol/hatırlatma kurar (o zaman uyanıp bakarsın)",
                {"in_minutes": "kaç dakika sonra (ya da at)", "at": "HH:MM, 'yarın HH:MM' ya da YYYY-MM-DDTHH:MM",
                 "note": "o zaman neye bakacaksın"}, run, READ)   # sadece kendi notu: dışarıya etkisi yok


def _cancel_schedule_tool(clock: Callable[[], datetime.datetime]) -> Tool:
    """Kullanıcı istemediği bir kontrolü iptal ettirebilsin ("yok hayır, hatırlatma kurmana gerek yok")."""
    def run(args: dict) -> ToolResult:
        from core import companion
        now = clock()
        pending = companion.pending_reminders(now)
        if not pending:
            return ToolResult(False, error="iptal edilecek bekleyen bir kontrol yok")
        what = _arg(args, "what")
        targets = [r for r in pending if what and companion.is_relevant(r["why"], what)]
        if not targets:   # eşleşme yoksa (ya da ne olduğu söylenmediyse) en son kurulanı iptal et
            targets = [max(pending, key=lambda r: r.get("created", ""))]
        companion.close_reminders({r["id"] for r in targets}, now, "cancelled")
        return ToolResult(True, "iptal edildi: " + "; ".join(f"{r['at']} {r['why']}" for r in targets))
    return Tool("cancel_schedule", "Kurduğun bir kontrol/hatırlatmayı iptal eder",
                {"what": "hangisi (boşsa en son kurulan)"}, run, READ)


def build_registry(active_plugins: list, memory=None, include_schedule: bool = True,
                   clock: Callable[[], datetime.datetime] = datetime.datetime.now) -> ToolRegistry:
    """main.ACTIVE_PLUGINS'ten araç kaydı kurar. Bilinmeyen eklentiler atlanır."""
    registry = ToolRegistry()
    if memory is not None:
        # Vektör hafıza her zaman EN YAKIN sonuçları döner, alakasız olsalar bile. Model bunu oyun listesi,
        # pil gibi sistem bilgisi için kullanıp alakasız "sonuçlarla" döngüye giriyordu.
        registry.add(Tool("search_memory",
                          "SADECE kullanıcının geçmişte sana anlattığı şeyleri hatırlamak için (adı, okulu, planları). "
                          "Sistem bilgisi, oyun listesi, pil, dosya gibi şeyler için KULLANMA. Sonuçlar alakasız "
                          "çıkabilir; alakasızsa yok say", {"query": "ne arıyorsun"},
                          lambda a: _wrap(memory.search(_arg(a, "query"))), READ))

        def save(a):
            fact = _arg(a, "fact")
            if not fact:
                return ToolResult(False, error="fact boş")
            status = memory.add(fact, role="fact")
            if status == "zaten var":
                return ToolResult(True, f"bu zaten hafızada vardı: {fact}")
            return ToolResult(True, f"hafızaya {status or 'kaydedildi'}: {fact}")
        registry.add(Tool("save_memory", "Kullanıcının KENDİSİ hakkında söylediği kalıcı, ileride işe yarayacak bir "
                          "bilgiyi hafızaya yazar ('Kullanıcının ...' diye üçüncü şahısla yaz). Selamlaşma, ruh hali "
                          "gibi geçici şeyler için kullanma", {"fact": "kısa bilgi cümlesi"}, save, REVERSIBLE))

        if hasattr(memory, "forget"):
            def forget(a):
                what = _arg(a, "what")
                removed = memory.forget(what) if what else None
                if removed is None:
                    return ToolResult(False, error=f"'{what}' ile eşleşen bir hatıra bulamadım, hiçbir şey silinmedi")
                return ToolResult(True, f"unutuldu: {removed}")
            registry.add(Tool("forget_memory", "Kullanıcı bir şeyi unutmanı istediğinde o hatırayı hafızadan siler",
                              {"what": "unutulacak şey"}, forget, REVERSIBLE))
    seen = set()
    for plugin in active_plugins:
        name = plugin.get("name")
        if name in seen or name == "companion":
            continue
        seen.add(name)
        if name in ("photoshop", "pyramid"):
            # MCP üzerinden Photoshop: araçlar sunucunun şemasından üretilir (core/photoshop_plugin.py).
            for tool in plugin["module_obj"].agent_tools():
                registry.add(tool)
            continue
        tools = _specs(plugin["module_obj"], memory).get(name)
        for tool in tools or []:
            registry.add(tool)
    if include_schedule:
        # Görev defteri: uzun süren işler (core/agent/tasks.py). Sadece Sentinel'in kendi defteri.
        from core.agent import tasks as task_ledger
        for tool in task_ledger.agent_tools(clock):
            registry.add(tool)
        # Sahibine ulaşma/tırmanma (core/agent/reach.py) ve kendi yazdığı araçlar (core/agent/skills.py).
        from core.agent import reach, skills
        for tool in reach.agent_tools(clock) + skills.agent_tools(clock):
            registry.add(tool)
    if include_schedule and any(p.get("name") == "companion" for p in active_plugins):
        registry.add(_schedule_tool(clock))
        registry.add(_cancel_schedule_tool(clock))
        from core import companion
        for tool in companion.agent_tools():
            registry.add(tool)
    return registry


def known_plugin_names() -> set:
    return set(_specs(None, None))
