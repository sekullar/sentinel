"""
Sentinel Agent Runtime - Uzun süreli hafıza (core/agent/memory.py)

Tek, anlam bazlı, insan tarafından düzenlenebilir hafıza. Eski iki hafızanın (chroma vektör deposu ve
companion/facts.json) yerine geçer.

Kaynak dosya: memory/MEMORY.md (OpenClaw'daki MEMORY.md gibi). Konulara ayrılmış, her satır bir bilgi:

    ## Kişiler
    - Kullanıcının kız arkadaşının adı Elif. [sevgili, kız arkadaş, partner, ilişki]

Kullanıcı dosyayı elle düzenleyebilir; değişiklik bir sonraki okumada fark edilir.

Hatırlama (recall) karma aramadır:
  1. Anahtar kelime: mesajdaki bir kelime kökü, bilginin metninde ya da anahtar kelimelerinde geçiyor mu?
     Anahtar kelimeleri bilgi KAYDEDİLİRKEN model bir kez üretir ("sevgili" -> Elif bilgisi).
  2. Anlam benzerliği: embedding kosinüs benzerliği eşiği geçiyor mu? (öngörülmemiş ifadeler için)
Eşik bilerek temkinli: alakasız bir hatırayı sohbete sokmaktansa hiç getirmemek tercih edilir.
"""
import datetime
import hashlib
import json
import math
import os
import re
import threading
from dataclasses import dataclass, field
from typing import Optional

from core.logs import log

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MEMORY_DIR = os.path.join(ROOT, "memory")

# Sınav sonucu (scripts/memory_bench.py, 21 doğru + 10 alakasız mesaj, 2026-10-24):
#   kelime eşleştirme 13/21 · nomic-embed-text 1/21 (Türkçede işe yaramıyor) · bge-m3 14/21
#   bge-m3 + kelime 17/21 · bge-m3 + zenginleştirme + kelime 18/21 — hepsinde 0 yanlış hatıra (eşik 0.60).
EMBED_MODEL = os.environ.get("SENTINEL_EMBED_MODEL") or "bge-m3"
EMBED_KEEP_ALIVE = "30m"         # küçük (1.2 GB, CPU'da) - sık yeniden yüklenmesin
RECALL_THRESHOLD = 0.60          # sohbete kendiliğinden girmek için; 0.55'te alakasız mesaja hatıra sızıyordu
SEARCH_THRESHOLD = 0.50          # search_memory aracında (kullanıcı/ajan özellikle arıyor, biraz daha geniş)
DUPLICATE_THRESHOLD = 0.93       # bundan benzer yeni bilgi eskisinin yerine geçer
RECALL_K = 3
SEARCH_K = 5

TOPICS = ["Kişiler", "İlgi alanları", "Planlar ve tarihler", "Tercihler", "Diğer"]
HEADER = (
    "# Sentinel'in hafızası\n\n"
    "Bu dosyayı düzenleyebilirsin: her satır bir bilgi, köşeli parantezdekiler anahtar kelimeler\n"
    "(Sentinel bilgiyi hangi kelimelerle hatırlayacağını bunlara bakarak bilir). Bir satırı silersen unutur.\n"
)

ENRICH_SCHEMA = {
    "type": "object",
    "properties": {"topic": {"type": "string", "enum": TOPICS}, "keywords": {"type": "array", "items": {"type": "string"}}},
    "required": ["topic", "keywords"],
}
ENRICH_PROMPT = (
    "Aşağıdaki bilgi bir kişisel asistanın kullanıcı hakkındaki hafızasına kaydedilecek.\n"
    "1) Konusunu seç: " + ", ".join(TOPICS) + ".\n"
    "2) Kullanıcının bu konudan bahsederken bilgideki kelimeler YERİNE kullanabileceği 2-5 Türkçe "
    "eşanlamlı/gündelik ifade yaz. SADECE bu bilgiye özgü olsun. 'arkadaş', 'zaman', 'oyun', 'müzik', "
    "'ev', 'ders', 'kişi' gibi her konuya uyan genel kelimeler YASAK. Anlamından emin olmadığın kelime yazma.\n"
    "Örnek: 'Kullanıcının kız arkadaşının adı Elif' -> [\"sevgili\", \"sevgilim\", \"partnerim\"]\n"
    "Örnek: 'Kullanıcı Fiat marka bir araba kullanıyor' -> [\"arabam\", \"aracım\", \"otomobil\"]\n"
    "Sadece JSON döndür: {\"topic\": \"...\", \"keywords\": [\"...\"]}\n\nBilgi: "
)
# Anahtar kelimeler embedding'e katılmaz, sadece kelime eşleşmesinde kullanılır.
# Sınav (scripts/memory_bench.py, 2026-10-24): katılmadan 18/21, katılınca 17/21 (ikisinde de 0 yanlış).
EMBED_KEYWORDS = False
KEYWORD_BONUS = 0.5             # anahtar kelime eşleşmesi benzerliğe eklenir (tam puan DEĞİL: yanlış
                                 # bir eşleşme doğru bilgiyi ilk sıralardan itmesin)

_STOPWORDS = {"kullanıcı", "kullanıcının", "kullanıcıya", "olarak", "şey", "bunu", "için", "gibi", "daha",
              "ama", "çok", "bir", "ile", "olan", "var", "yok", "kendi", "şimdi", "bugün"}
_LINE = re.compile(r"^-\s+(.*?)\s*(?:\[([^\]]*)\])?\s*$")


def normalize(text: str) -> str:
    text = (text or "").replace("İ", "i").replace("I", "ı").lower()
    text = re.sub(r"[^\w\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _words(text: str) -> list:
    return [w for w in normalize(text).split() if len(w) >= 4 and w not in _STOPWORDS]


def keyword_hit(fact_words: list, message: str) -> bool:
    """'elif' ~ 'elifle', 'sevgili' ~ 'sevgilim': kısa olanın ilk 5 harfiyle başlıyorsa aynı kök say."""
    msg = _words(message)
    return any(m.startswith(w[:5]) or w.startswith(m[:5]) for w in fact_words for m in msg)


def cosine(a: list, b: list) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


@dataclass
class Fact:
    text: str
    topic: str = "Diğer"
    keywords: list = field(default_factory=list)

    def words(self) -> list:
        return _words(self.text + " " + " ".join(self.keywords))

    def embed_text(self) -> str:
        if EMBED_KEYWORDS and self.keywords:
            return self.text + " | " + ", ".join(self.keywords)
        return self.text

    def render(self) -> str:
        return f"- {self.text}" + (f" [{', '.join(self.keywords)}]" if self.keywords else "")


class MemoryBank:
    def __init__(self, client=None, directory: str = MEMORY_DIR, embed_model: str = EMBED_MODEL,
                 enrich_model: Optional[str] = None, use_keywords: bool = True, use_embeddings: bool = True,
                 recall_threshold: float = RECALL_THRESHOLD):
        from core.llm import ensure_router
        self.client = ensure_router(client)
        self.directory = directory
        self.embed_model = embed_model
        self.enrich_model = enrich_model          # None: zenginleştirme yok (anahtar kelime üretilmez)
        self.use_keywords = use_keywords
        self.use_embeddings = use_embeddings and client is not None
        self.recall_threshold = recall_threshold
        self._lock = threading.RLock()
        self._facts: list = []
        self._mtime = None
        self._cache = None                        # {"model": ..., "vectors": {sha1: [...]}}

    # -- dosya ----------------------------------------------------------------
    @property
    def path(self) -> str:
        return os.path.join(self.directory, "MEMORY.md")

    @property
    def cache_path(self) -> str:
        return os.path.join(self.directory, "embeddings.json")

    def _load(self) -> None:
        """MEMORY.md değiştiyse (kullanıcı elle düzenlediyse de) yeniden okur."""
        try:
            mtime = os.path.getmtime(self.path)
        except OSError:
            self._facts, self._mtime = [], None
            return
        if mtime == self._mtime:
            return
        facts, topic = [], "Diğer"
        with open(self.path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.rstrip("\n")
                if line.startswith("## "):
                    topic = line[3:].strip() or "Diğer"
                    continue
                m = _LINE.match(line)
                if m and m.group(1).strip():
                    kws = [k.strip() for k in (m.group(2) or "").split(",") if k.strip()]
                    facts.append(Fact(m.group(1).strip(), topic, kws))
        self._facts, self._mtime = facts, mtime

    def _save(self) -> None:
        os.makedirs(self.directory, exist_ok=True)
        topics = TOPICS + sorted({f.topic for f in self._facts} - set(TOPICS))
        parts = [HEADER]
        for topic in topics:
            rows = [f.render() for f in self._facts if f.topic == topic]
            if rows:
                parts.append(f"\n## {topic}\n" + "\n".join(rows) + "\n")
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("".join(parts))
        os.replace(tmp, self.path)
        self._mtime = os.path.getmtime(self.path)

    # -- embedding ---------------------------------------------------------------
    def _load_cache(self) -> dict:
        if self._cache is None:
            try:
                with open(self.cache_path, "r", encoding="utf-8") as f:
                    self._cache = json.load(f)
            except Exception:
                self._cache = {}
            if self._cache.get("model") != self.embed_model:   # model değiştiyse eski vektörler geçersiz
                self._cache = {"model": self.embed_model, "vectors": {}}
        return self._cache

    def _embed(self, texts: list) -> list:
        # num_gpu=0: embedding modeli CPU'da çalışır. GPU'da çalışınca ana modeli (qwen) VRAM'den atıyordu ve
        # her mesaj ~30 sn yeniden yükleme yaşıyordu (ölçüldü: bge 6 sn + qwen 24 sn). CPU'da ikisi birlikte
        # yüklü kalır; ilk yüklemeden sonra bir sorgu ~0.1 sn.
        resp = self.client.embed(model=self.embed_model, input=texts, options={"num_gpu": 0},
                                 keep_alive=EMBED_KEEP_ALIVE)
        return resp["embeddings"]

    def _fact_vectors(self) -> list:
        cache = self._load_cache()
        keys = [hashlib.sha1(f.embed_text().encode("utf-8")).hexdigest() for f in self._facts]
        missing = [(k, f) for k, f in zip(keys, self._facts) if k not in cache["vectors"]]
        if missing:
            vectors = self._embed([f.embed_text() for _, f in missing])
            for (k, _), v in zip(missing, vectors):
                cache["vectors"][k] = v
            alive = set(keys)   # silinen bilgilerin vektörlerini at
            cache["vectors"] = {k: v for k, v in cache["vectors"].items() if k in alive}
            os.makedirs(self.directory, exist_ok=True)
            with open(self.cache_path, "w", encoding="utf-8") as f:
                json.dump(cache, f)
        return [cache["vectors"][k] for k in keys]

    # -- zenginleştirme ---------------------------------------------------------------
    def enrich(self, text: str) -> tuple:
        """Bilgi için konu ve anahtar kelimeler üretir (kayıt sırasında bir kez). Hata: ('Diğer', [])."""
        if not (self.client and self.enrich_model):
            return "Diğer", []
        try:
            resp = self.client.chat(model=self.enrich_model, format=ENRICH_SCHEMA,
                                    messages=[{"role": "user", "content": ENRICH_PROMPT + text}],
                                    options={"temperature": 0.2, "num_ctx": 16384})
            data = json.loads(resp["message"]["content"])
            topic = data.get("topic") if data.get("topic") in TOPICS else "Diğer"
            kws = [str(k).strip()[:40] for k in data.get("keywords", []) if str(k).strip()][:8]
            return topic, kws
        except Exception as e:
            log(f"[MEMORY] zenginleştirme başarısız: {e}", level="warning")
            return "Diğer", []

    # -- dış API ------------------------------------------------------------------
    def all(self) -> list:
        with self._lock:
            self._load()
            return list(self._facts)

    def scored(self, message: str) -> list:
        """[(Fact, puan, neden)] en yüksekten. Anahtar kelime eşleşmesi 1.0 sayılır."""
        with self._lock:
            self._load()
            if not self._facts or not normalize(message):
                return []
            sims = [0.0] * len(self._facts)
            embedded = False
            if self.use_embeddings:
                try:
                    vectors = self._fact_vectors()
                    q = self._embed([message])[0]
                    sims = [cosine(q, v) for v in vectors]
                    embedded = True
                except Exception as e:
                    log(f"[MEMORY] embedding başarısız, sadece anahtar kelime: {e}", level="warning")
            out = []
            for fact, sim in zip(self._facts, sims):
                if self.use_keywords and keyword_hit(fact.words(), message):
                    # embedding yoksa ya da o an çalışmadıysa (sim=0) eşleşme yine de eşiği geçsin
                    out.append((fact, sim + KEYWORD_BONUS if embedded else 1.0, "anahtar"))
                else:
                    out.append((fact, sim, "anlam"))
            return sorted(out, key=lambda x: -x[1])

    def recall(self, message: str, k: int = RECALL_K, threshold: Optional[float] = None) -> list:
        """Sohbete kendiliğinden girecek hatıralar (temkinli eşik)."""
        limit = self.recall_threshold if threshold is None else threshold
        return [f for f, score, _ in self.scored(message) if score >= limit][:k]

    def add(self, text: str, role: str = "fact", source: str = "") -> str:
        """Bilgi ekler. Aynısı varsa eklemez; çok benzeri varsa onun yerine geçer (bilgi güncellenmiş)."""
        text = re.sub(r"\s+", " ", (text or "").replace("[", "(").replace("]", ")")).strip()
        if not text:
            return "boş"
        with self._lock:
            self._load()
            if any(normalize(f.text) == normalize(text) for f in self._facts):
                return "zaten var"
            topic, kws = self.enrich(text)
            new = Fact(text, topic, kws)
            replaced = None
            if self.use_embeddings and self._facts:
                try:
                    q = self._embed([new.embed_text()])[0]
                    best_i, best = max(enumerate(cosine(q, v) for v in self._fact_vectors()), key=lambda x: x[1])
                    if best >= DUPLICATE_THRESHOLD:
                        replaced = self._facts[best_i].text
                        self._facts[best_i] = new
                except Exception as e:
                    log(f"[MEMORY] tekrar kontrolü yapılamadı: {e}", level="warning")
            if replaced is None:
                self._facts.append(new)
            self._save()
        log(f"[MEMORY] {'güncellendi' if replaced else 'eklendi'}: {text} [{', '.join(kws)}]"
            + (f" (eskisi: {replaced})" if replaced else "") + (f" kaynak={source}" if source else ""))
        return "güncellendi" if replaced else "eklendi"

    def search(self, query: str, top_k: int = SEARCH_K) -> list:
        """search_memory aracı ve eski arayüz (core/memory.MemoryStore ile aynı imza)."""
        return [f.text for f, score, _ in self.scored(query) if score >= SEARCH_THRESHOLD][:top_k]

    def facts_text(self, limit: int = 10) -> list:
        """Companion'ın kendi düşünme bağlamı için son bilgiler (eski facts.json biçiminde)."""
        return [{"t": "", "text": f.text} for f in self.all()[-limit:]]

    def forget(self, query: str) -> Optional[str]:
        """En uygun bilgiyi siler. Emin değilse (eşik altı) hiçbir şey silmez."""
        with self._lock:
            ranked = self.scored(query)
            if not ranked or ranked[0][1] < SEARCH_THRESHOLD:
                return None
            target = ranked[0][0]
            self._facts = [f for f in self._facts if f is not target]
            self._save()
        log(f"[MEMORY] unutuldu: {target.text}")
        return target.text


def migrate_legacy_facts(bank: MemoryBank, legacy_path: Optional[str] = None) -> list:
    """Companion'ın eski companion/facts.json dosyasındaki hatıraları yeni hafızaya bir kez taşır.
    Taşındıktan sonra dosya facts.migrated.json olarak yeniden adlandırılır (silinmez)."""
    legacy_path = legacy_path or os.path.join(ROOT, "companion", "facts.json")
    if not os.path.isfile(legacy_path):
        return []
    try:
        with open(legacy_path, "r", encoding="utf-8") as f:
            rows = json.load(f)
    except Exception:
        return []
    moved = []
    for row in rows:
        text = str(row.get("text", "")).strip().rstrip(".")
        if text and bank.add(text, source="eski facts.json") in ("eklendi", "güncellendi"):
            moved.append(text)
    os.replace(legacy_path, legacy_path.replace("facts.json", "facts.migrated.json"))
    return moved
