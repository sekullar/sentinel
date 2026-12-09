"""
Sentinel Agent Runtime - Araç kaydı (core/agent/tools.py)

Her araç standart bir sonuç döner (ToolResult: ok/data/error). Böylece döngü
"başarılı mı?" sorusunu modelin tahminine değil araca sorar.

Risk seviyeleri (eylemi kimin onaylayacağını KOD belirler, model değil):
  0 READ        okuma/arama                -> sormadan çalışır
  1 REVERSIBLE  geri alınabilir yerel iş   -> çalışır, kullanıcıya haber verilir
  2 OUTBOUND    dışarıya mesaj/mail        -> önce kullanıcı onayı
  3 DESTRUCTIVE silme/kapatma/terminal     -> önce kullanıcı onayı

Doğrulama: bir aracın `verify` fonksiyonu varsa, araç "başarılı" dese bile sonuç
ayrıca kontrol edilir (örn. "ses %30 yapıldı" dedikten sonra gerçek ses seviyesini okumak).
"""
from dataclasses import dataclass, field
from typing import Callable, Optional

READ, REVERSIBLE, OUTBOUND, DESTRUCTIVE = 0, 1, 2, 3
RISK_NAMES = {READ: "okuma", REVERSIBLE: "geri alınabilir", OUTBOUND: "dışarıya gönderim", DESTRUCTIVE: "yıkıcı"}

# Bu seviyeden itibaren araç çalışmadan önce kullanıcı onayı gerekir.
APPROVAL_FROM = OUTBOUND


@dataclass
class ToolResult:
    ok: bool
    data: str = ""
    error: str = ""

    def render(self, limit: int = 1500) -> str:
        text = self.data if self.ok else self.error
        text = (text or "").strip()
        if len(text) > limit:
            text = text[:limit] + " …(kısaltıldı)"
        return ("BAŞARILI: " if self.ok else "HATA: ") + (text or "(boş)")


@dataclass
class Tool:
    name: str
    description: str
    params: dict                              # {"parametre": "açıklama"}
    fn: Callable[[dict], ToolResult]
    risk: int = READ
    verify: Optional[Callable[[dict, ToolResult], ToolResult]] = None
    untrusted_output: bool = False            # çıktısı dış içerik mi (mail, web, WhatsApp)?
    # Riski argümana bağlı araçlar (terminal: 'dir' okuma, 'del' yıkıcı). Verilirse risk alanı yalnız
    # açıklamada görünen taban seviyedir; kapı kararını risk_for() verir. Sonuç hiçbir zaman tabanın altına inmez.
    risk_fn: Optional[Callable[[dict], int]] = None
    # Onay metnine eklenecek ayrıntı (örn. kurulacak aracın kodu). Kod üretir, model değil.
    approval_detail: Optional[Callable[[dict], str]] = None

    def risk_for(self, args: Optional[dict]) -> int:
        if self.risk_fn is None:
            return self.risk
        try:
            return max(self.risk, int(self.risk_fn(args or {})))
        except Exception:
            return DESTRUCTIVE      # sınıflandırılamayan çağrı en kötü durum sayılır

    def describe(self) -> str:
        params = ", ".join(f"{k}: {v}" for k, v in self.params.items()) or "parametre yok"
        flags = f"risk={RISK_NAMES[self.risk]}"
        if self.risk >= APPROVAL_FROM:
            flags += ", kullanıcı onayı gerekir"
        return f"- {self.name}({params}) [{flags}]: {self.description}"


# Araç olayı dinleyicileri (arayüze "araç çalışıyor" göstermek için). Yalnız araç ADI ve sonuç
# durumu gider; argüman/çıktı asla yayınlanmaz. Dinleyici hataları araç çalışmasını etkilemez.
_listeners: list = []


def add_listener(fn) -> None:
    if fn not in _listeners:
        _listeners.append(fn)


def _emit(name: str, state: str, ok=None) -> None:
    for fn in list(_listeners):
        try:
            fn({"type": "tool", "name": name, "state": state, **({"ok": ok} if ok is not None else {})})
        except Exception:
            pass


@dataclass
class ToolRegistry:
    tools: dict = field(default_factory=dict)

    def add(self, tool: Tool) -> "ToolRegistry":
        self.tools[tool.name] = tool
        return self

    def get(self, name: str) -> Optional[Tool]:
        return self.tools.get(name)

    def describe(self) -> str:
        return "\n".join(t.describe() for t in self.tools.values())

    def run(self, name: str, args: dict) -> ToolResult:
        """Aracı çalıştırır (başlangıç/bitiş olayı yayınlar)."""
        _emit(name, "start")
        result = self._run(name, args)
        _emit(name, "end", bool(result.ok))
        return result

    def _run(self, name: str, args: dict) -> ToolResult:
        """Aracı çalıştırır, istisnaları ToolResult'a çevirir, varsa doğrulamayı uygular."""
        tool = self.get(name)
        if tool is None:
            return ToolResult(False, error=f"'{name}' diye bir araç yok. Kullanılabilir: {', '.join(self.tools)}")
        try:
            result = tool.fn(args or {})
            if not isinstance(result, ToolResult):
                result = ToolResult(True, data=str(result))
        except Exception as e:
            return ToolResult(False, error=f"araç çöktü: {type(e).__name__}: {e}")
        if result.ok and tool.verify is not None:
            try:
                check = tool.verify(args or {}, result)
            except Exception as e:
                check = ToolResult(False, error=f"doğrulama çalışmadı: {type(e).__name__}: {e}")
            if not check.ok:
                return ToolResult(False, error=f"araç başarılı dedi ama DOĞRULAMA BAŞARISIZ: {check.error}")
            if check.data:
                result = ToolResult(True, data=f"{result.data} (doğrulandı: {check.data})")
        return result
