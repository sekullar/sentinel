# Görev 2: Seçilebilir LLM (Ollama / Gemini), güvenlik yamaları, ses köprüsü

Çalışma klasörü: bu klasör (Sentinel `app` kopyası: `main.py`, `core/`, `gui/dist`). Bu klasör git deposu DEĞİL; üstünde çalıştığın kopya `sentinel-core` (kökte `git init` yapıldı, ilk commit var). Her ADIM sonunda `python -m py_compile` ile değiştirdiğin dosyaları doğrula. Commit YAPMA.
Python: `C:\Users\asdkr\AppData\Local\SentinelHub\apps\sentinel\resources\bundle\python\python.exe` (yüklü: requests, httpx, websockets 17, fastapi, uvicorn, ollama; YOK: numpy, google-genai, aiohttp). YENİ PAKET EKLEME; Gemini'ye `requests` (REST) ve `websockets` ile bağlan.

## Sabit kurallar
- Gemini API anahtarı ASLA koda, loga, repoya, GUI'ye gitmez. Okuma sırası: ortam değişkeni `GEMINI_API_KEY`, sonra `%LOCALAPPDATA%\Sentinel\gemini.key` dosyası (zaten var). Loglarda anahtar maskelenir.
- Ollama yerinde kalır; Gemini ÜSTÜNE eklenir ve SEÇİLEBİLİR olur. Varsayılan sağlayıcı `ollama` (mevcut davranış bozulmasın). Embedding (bge-m3) her zaman yerel Ollama'da kalır.
- Mevcut dış API sözleşmesine (`/api/*`, `/ws/*`) dokunma, yalnız yenilerini ekle.
- Yeni kullanıcıya dönük metinler Türkçe.
- Windows, UTF-8.

## ADIM A: Güvenlik yamaları (küçük, önce bunlar)
1. `core/power_control.py`: kapatma gecikmesi kodda en az 60 sn olsun (`delay = max(60, delay)`), üst sınır 3600. Modelin verdiği 0/1 sn işe yaramasın.
2. Mail içeriği güvenilmeyen veridir: mail metinlerini modele veren yerlerde (core/mail*, agent araçları) içerik açık bir sınırlayıcıyla sarılsın (`<<DIS_ICERIK ... DIS_ICERIK>>`) ve agent döngüsündeki mevcut "tainted" mantığı mail okununca devreye girsin (core/agent/loop.py dokümanındaki kural: dış içerik okunduysa sonraki her eylem onaya düşer). Mevcut kodda bu zaten varsa yalnız mail araçlarının dış içerik olarak işaretlendiğini doğrula/düzelt.
3. `core/telegram_bot.py`: `_owner_chat_id` ilk yazana atanıyor ve bellekte. Kalıcı yap: `%LOCALAPPDATA%\Sentinel\telegram_owner.json`; dosya varsa ona kilitle (başkası yazarsa reddet), yoksa ilk yazanı kaydet.
Rapor: her madde için ne değişti.

## ADIM B: `core/llm.py` – sağlayıcı soyutlaması
Hedef: kodun her yerindeki `ollama.Client(...).chat(...)` çağrıları aynı kalsın ama sağlayıcı seçilebilsin.
1. `core/llm.py`: `get_client(ollama_client)` benzeri bir sarmalayıcı sınıf `LLMRouter`. `chat(model=None, messages, format=None, options=None, stream=False, keep_alive=None, **kw)` ve `embed(...)`, `generate`, `list` çağrıları ollama.Client ile AYNI imzayı ve AYNI dönüş yapısını (`resp["message"]["content"]`, `resp.message.content` ikisi de çalışmalı; ollama'nın ChatResponse nesnesine benzeyen küçük bir sınıf/dict alt sınıfı) sunsun. `embed` her zaman gerçek Ollama'ya gider.
2. Gemini sağlayıcısı: `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` başlık `x-goog-api-key`. Ollama mesaj rolleri -> Gemini (`system` -> `systemInstruction`, `assistant` -> `model`). `images` (base64) -> `inlineData`. `format` (JSON şeması dict'i) -> `generationConfig.responseMimeType="application/json"` + `responseSchema` (Ollama JSON-schema -> Gemini şeması dönüşümü: desteklenmeyen anahtarları at; `{"type":"object"}` serbest nesne alanlarını (ör. `args`) Gemini'nin kabul edeceği şekle çevir; gerekirse `args`'ı JSON-string alanı yapıp dönüşte parse et — bu dönüşümü loop.py'nin beklediği çıktı değişmeden bırak). `options.temperature` -> `generationConfig.temperature`; `num_ctx` yok sayılır. Zaman aşımı 90 sn; 429/5xx için 2 kez üstel geri çekilmeyle yeniden dene; hata mesajları anahtarsız.
3. Varsayılan Gemini modeli `gemini-3.5-flash` (anahtarın modeller listesinde mevcut; alternatifler: `gemini-3.8-flash`, `gemini-2.5-flash`, `gemini-2.5-pro`). Model adları ayarlarda değiştirilebilir.
4. Ayar: `%LOCALAPPDATA%\Sentinel\llm_settings.json` `{"provider":"ollama"|"gemini","gemini_model":"..."}`; çalışırken değişince yeniden başlatma gerekmesin (her çağrıda sağlayıcıyı oku, 2 sn önbellek).
5. `main.py` ve `core/*` içinde `ollama.Client(...)` ile oluşturulup `.chat` çağıran yerlerin hepsini (`main.py:1166`, `core/browser_task.py:612`, `core/photoshop_design.py:236`, `core/whatsapp_plugin.py:1372`, `core/design_review.py:134` requests ile ollama'ya gidiyor, `core/web_agent.py`, `core/agent/loop.py`, `core/agent/memory.py`, `core/companion.py`) router üzerinden geçir. Gemini seçiliyken: MODEL_NAME/PLANNER_MODEL gibi yerel model adları Gemini modeliyle değiştirilir. Vision modeli çağrıları (web_agent VISION_MODEL) Gemini seçiliyken aynı Gemini modeline gider (çok kipli). `image_gen.py` (yerel görsel üretimi) ve embedding yerelde kalır.
6. Yeni uçlar (`core/web_server.py`): `GET /api/llm` -> `{provider, gemini_model, gemini_key_present: bool, models: [...]}` (anahtarın kendisini ASLA döndürme); `POST /api/llm` gövde `{provider, gemini_model?}` -> aynı yapı. Geçersiz sağlayıcıda 400; `gemini` seçilip anahtar yoksa 400 ve Türkçe hata.
7. Birim testi: `tests/test_llm_convert.py` (mesaj/şema dönüşümü, ağ yok, sahte yanıtla). Çalıştır, geçsin.
Gerçek bir Gemini çağrısını tek kez dene (`python -c` ile kısa "merhaba" + şemalı bir çağrı); anahtarı ekrana basma. Sonucu raporla.

## ADIM C: Ses köprüsü `/ws/voice`
Mimari: tarayıcı/Electron mikrofon PCM'ini sunucuya yollar; sunucu Gemini Live (`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=...` — anahtar yalnız sunucuda, sunucudan Gemini'ye giden WebSocket'te kullanılır; `websockets` paketiyle) ile konuşur, ses yanıtını istemciye geri akıtır.
1. `core/voice_bridge.py`: Live model `gemini-3.8-live` (ayarlanabilir; alternatifler `gemini-3.1-flash-live-preview`, `gemini-2.5-flash-native-audio-latest`). Kurulum mesajı: Türkçe konuşma, kısa sistem talimatı (Sentinel kişiliği), `responseModalities: ["AUDIO"]`, giriş+çıkış transkripsiyonu açık, kesme (barge-in) açık.
2. Karar yolu: Live yalnız ses katmanı. Tek bir fonksiyon aracı tanımla: `ask_sentinel(request: string)`. Kullanıcı bir iş/bilgi isterse Live bu aracı çağırır; köprü isteği mevcut `process_message` hattına (yazılı sohbetle aynı ajan, aynı araçlar, aynı onay kuralları) verir ve sonucu araç yanıtı olarak Live'a döner; Live bunu sesli söyler. Sohbet/şakalaşma gibi araç gerektirmeyen şeyleri Live kendi cevaplar.
3. Tehlikeli işler (bilgisayarı kapatma, mail gönderme, dosya gönderme, silme) sesle tetiklenince ajan döngüsünün mevcut onay mekanizması (`APPROVAL_FROM`) çalışır; köprü onay isteğini istemciye `{type:"confirm", id, text}` olarak yollar, kullanıcı ekrandaki Evet/Hayır ile `{type:"confirm_reply", id, ok}` döner. Sesle "evet" demek ONAY SAYILMAZ. Onay gelene kadar iş yapılmaz; 60 sn'de zaman aşımı = red.
4. İstemci ↔ sunucu protokolü (JSON metin çerçeveleri + ikili ses): ikili çerçeve = PCM16 mono 16 kHz (istemciden), PCM16 mono 24 kHz (sunucudan). Metin: sunucudan `{type:"state", state:"idle|listening|thinking|speaking"}`, `{type:"level", v:0..1}` (çıkış sesi RMS, numpy yok: `audioop`/`array` ya da elle hesap), `{type:"transcript", text, final, role:"user|assistant"}`, `{type:"confirm",...}`, `{type:"error", text}`; istemciden `{type:"start"}`, `{type:"stop"}`, `{type:"confirm_reply",...}`.
5. `core/web_server.py`'ye `/ws/voice` ekle (BasicAuth ara katmanı zaten var, bozma); aynı anda tek ses oturumu; anahtar yoksa `error` yolla ve kapat; oturum bitince Gemini bağlantısı kapanır; bağlantı kopmalarında sızıntı olmasın.
6. Gemini Live oturum süre sınırları için: oturum ~10 dk sınırını aşarsa sessiz yeniden bağlan (`sessionResumption`) ya da kullanıcıya `error` ile bildir.
7. Test: `tests/test_voice_protocol.py` — sahte Gemini sunucusuyla (yerelde websockets sunucusu) protokol akışı: start -> ses çerçevesi -> sahte araç çağrısı -> process_message sahtesi -> sahte yanıt sesi -> `state/level/transcript` çerçeveleri. Gerçek Gemini Live'a yalnız TEK kısa bağlantı denemesi yap (kurulum mesajı kabul ediliyor mu); mikrofon gerekmez, 1 sn sessizlik gönder. Sonucu raporla.

## ADIM D: Rapor
Değişen/eklenen dosyalar, çalıştırılan testler ve çıktıları, bilerek sapılan yerler, bilinen eksikler. Dürüst ol: test edilmeyeni "test edildi" deme.
