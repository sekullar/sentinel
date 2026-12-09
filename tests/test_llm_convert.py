"""Birim testleri: core/llm.py mesaj/şema dönüşümü, LLMRouter yönlendirmesi (ağ yok)."""
import json
import os
import tempfile
import unittest
from unittest import mock

from core import llm
from core.agent.loop import STEP_SCHEMA, parse_step
from core.agent.memory import ENRICH_SCHEMA


class _FakeHTTPResponse:
    def __init__(self, status_code: int, payload=None, text: str = ""):
        self.status_code = status_code
        self._payload = payload
        self.text = text or (json.dumps(payload, ensure_ascii=False) if payload is not None else "")

    def json(self):
        return self._payload


class _FakeOllama:
    def __init__(self):
        self.chat_calls = []
        self.embed_calls = []
        self.generate_calls = []

    def chat(self, **kwargs):
        self.chat_calls.append(kwargs)
        return llm.ChatResponse(content="ollama-yanit", model=kwargs.get("model", "local"))

    def embed(self, **kwargs):
        self.embed_calls.append(kwargs)
        return {"embeddings": [[0.1, 0.2, 0.3]]}

    def generate(self, **kwargs):
        self.generate_calls.append(kwargs)
        return llm.GenerateResponse(response="gen-ok", model=kwargs.get("model", "local"))

    def list(self):
        return llm.ListResponse(["qwen3-coder:30b"])


class TestLLMConvert(unittest.TestCase):
    def test_messages_system_assistant_and_images(self):
        png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        jpg_b64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=="
        msgs = [
            {"role": "system", "content": "Kural 1"},
            {"role": "system", "content": "Kural 2"},
            {"role": "user", "content": "Merhaba", "images": [png_b64]},
            {"role": "assistant", "content": "Selam!"},
            {"role": "user", "content": "Bu ne?", "images": [f"data:image/jpeg;base64,{jpg_b64}"]},
            {"role": "user", "content": "Ek soru"},
        ]
        sys_inst, contents = llm.ollama_messages_to_gemini(msgs)
        self.assertEqual(sys_inst, {"parts": [{"text": "Kural 1\n\nKural 2"}]})
        # Son iki user mesajı birleşmiş olmalı
        self.assertEqual(len(contents), 3)
        self.assertEqual(contents[0]["role"], "user")
        self.assertEqual(contents[0]["parts"][0], {"text": "Merhaba"})
        self.assertEqual(
            contents[0]["parts"][1],
            {"inlineData": {"mimeType": "image/png", "data": png_b64}},
        )
        self.assertEqual(contents[1]["role"], "model")
        self.assertEqual(contents[1]["parts"], [{"text": "Selam!"}])
        self.assertEqual(contents[2]["role"], "user")
        self.assertEqual(len(contents[2]["parts"]), 3)
        self.assertEqual(contents[2]["parts"][1]["inlineData"]["mimeType"], "image/jpeg")
        self.assertEqual(contents[2]["parts"][2], {"text": "Ek soru"})

    def test_step_schema_conversion_and_restore(self):
        g_schema, free_paths = llm.convert_schema_for_gemini(STEP_SCHEMA)
        self.assertEqual(g_schema["type"], "OBJECT")
        self.assertEqual(g_schema["properties"]["args"]["type"], "STRING")
        self.assertEqual(free_paths, [("args",)])
        self.assertEqual(set(g_schema["required"]), {"thought", "say", "tool", "args", "final"})

        # Gemini args'ı JSON string olarak döndüğünde restore + parse_step çalışmalı
        gemini_raw = json.dumps({
            "thought": "mail kontrol edeyim",
            "say": "Maillerine bakıyorum.",
            "tool": "check_mail",
            "args": '{"account": "gmail"}',
            "final": "",
        }, ensure_ascii=False)
        restored = llm.restore_free_object_fields(gemini_raw, free_paths)
        step = parse_step(restored)
        self.assertIsNotNone(step)
        self.assertEqual(step.tool, "check_mail")
        self.assertEqual(step.args, {"account": "gmail"})
        self.assertEqual(step.say, "Maillerine bakıyorum.")

    def test_unsupported_schema_keys_dropped(self):
        noisy = {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "title": "Test",
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "topic": {
                    "type": "string",
                    "enum": ["A", "B"],
                    "default": "A",
                    "minLength": 1,
                },
                "items": {
                    "type": "array",
                    "items": {"type": "integer", "examples": [1, 2]},
                },
            },
            "required": ["topic", "nonexistent"],
        }
        g_schema, free_paths = llm.convert_schema_for_gemini(noisy)
        self.assertEqual(free_paths, [])
        self.assertNotIn("$schema", g_schema)
        self.assertNotIn("title", g_schema)
        self.assertNotIn("additionalProperties", g_schema)
        self.assertNotIn("default", g_schema["properties"]["topic"])
        self.assertNotIn("minLength", g_schema["properties"]["topic"])
        self.assertEqual(g_schema["required"], ["topic"])
        self.assertEqual(g_schema["properties"]["items"]["items"], {"type": "INTEGER"})

    def test_enrich_schema_conversion(self):
        g_schema, free_paths = llm.convert_schema_for_gemini(ENRICH_SCHEMA)
        self.assertEqual(free_paths, [])
        self.assertEqual(g_schema["properties"]["topic"]["type"], "STRING")
        self.assertEqual(g_schema["properties"]["keywords"]["type"], "ARRAY")
        self.assertEqual(g_schema["properties"]["keywords"]["items"]["type"], "STRING")

    def test_options_mapping_ignores_num_ctx(self):
        payload, _ = llm.build_gemini_request(
            messages=[{"role": "user", "content": "selam"}],
            format="json",
            options={"temperature": 0.3, "num_ctx": 16384},
        )
        cfg = payload["generationConfig"]
        self.assertAlmostEqual(cfg["temperature"], 0.3)
        self.assertEqual(cfg["responseMimeType"], "application/json")
        self.assertNotIn("num_ctx", cfg)

    def test_chat_response_dict_and_attr_access(self):
        r = llm.ChatResponse(content="merhaba", model="gemini-3.5-flash")
        self.assertEqual(r["message"]["content"], "merhaba")
        self.assertEqual(r.message.content, "merhaba")
        self.assertEqual(r["model"], "gemini-3.5-flash")
        self.assertEqual(r.model, "gemini-3.5-flash")

    def test_router_ollama_vs_gemini_and_embed_always_ollama(self):
        fake_ollama = _FakeOllama()
        router = llm.get_client(fake_ollama)

        with tempfile.TemporaryDirectory() as td:
            settings_path = os.path.join(td, "llm_settings.json")
            key_path = os.path.join(td, "gemini.key")
            with open(key_path, "w", encoding="utf-8") as f:
                f.write("AIzaFakeKeyForUnitTest1234567890")

            with mock.patch.object(llm, "LLM_SETTINGS_PATH", settings_path), \
                 mock.patch.object(llm, "GEMINI_KEY_PATH", key_path), \
                 mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("GEMINI_API_KEY", None)
                llm.invalidate_settings_cache()

                # Varsayılan: ollama
                r1 = router.chat(model="qwen3-coder:30b", messages=[{"role": "user", "content": "hi"}])
                self.assertEqual(r1["message"]["content"], "ollama-yanit")
                self.assertEqual(len(fake_ollama.chat_calls), 1)

                # Gemini'ye geç
                llm.save_settings("gemini", "gemini-3.5-flash")
                captured = {}

                def fake_post(url, headers=None, json=None, timeout=None):
                    captured["url"] = url
                    captured["headers"] = headers
                    captured["json"] = json
                    captured["timeout"] = timeout
                    return _FakeHTTPResponse(
                        200,
                        {
                            "candidates": [
                                {
                                    "content": {
                                        "parts": [
                                            {"thought": True, "text": "iç düşünce"},
                                            {"text": '{"thought":"t","say":"","tool":"check_mail","args":"{\\"account\\":\\"gmail\\"}","final":""}'},
                                        ]
                                    }
                                }
                            ]
                        },
                    )

                with mock.patch.object(llm.requests, "post", side_effect=fake_post):
                    r2 = router.chat(
                        model="qwen3-coder:30b",
                        messages=[{"role": "user", "content": "maillerime bak"}],
                        format=STEP_SCHEMA,
                        options={"temperature": 0.4, "num_ctx": 16384},
                    )

                self.assertIn("models/gemini-3.5-flash:generateContent", captured["url"])
                self.assertEqual(captured["headers"]["x-goog-api-key"], "AIzaFakeKeyForUnitTest1234567890")
                self.assertEqual(captured["timeout"], 90)
                self.assertEqual(r2.message.content, r2["message"]["content"])
                parsed = json.loads(r2.message.content)
                self.assertEqual(parsed["args"], {"account": "gmail"})

                # embed her zaman Ollama'ya gider
                emb = router.embed(model="bge-m3", input=["test"])
                self.assertEqual(emb, {"embeddings": [[0.1, 0.2, 0.3]]})
                self.assertEqual(len(fake_ollama.embed_calls), 1)

    def test_retry_on_429_and_mask_key_on_error(self):
        fake_key = "AIzaSecretUnitTestKey999999999"
        calls = {"n": 0}

        def flaky_post(url, headers=None, json=None, timeout=None):
            calls["n"] += 1
            if calls["n"] < 3:
                return _FakeHTTPResponse(429, text=f"quota exceeded for {fake_key}")
            return _FakeHTTPResponse(
                200,
                {"candidates": [{"content": {"parts": [{"text": "basarili"}]}}]},
            )

        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": fake_key}), \
             mock.patch.object(llm.requests, "post", side_effect=flaky_post), \
             mock.patch.object(llm.time, "sleep") as sleep_mock:
            r = llm._call_gemini_rest("gemini-3.5-flash", [{"role": "user", "content": "test"}])
            self.assertEqual(r.message.content, "basarili")
            self.assertEqual(calls["n"], 3)
            self.assertEqual(sleep_mock.call_count, 2)

        def fail_post(url, headers=None, json=None, timeout=None):
            return _FakeHTTPResponse(400, text=f"bad key {fake_key}")

        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": fake_key}), \
             mock.patch.object(llm.requests, "post", side_effect=fail_post):
            with self.assertRaises(RuntimeError) as ctx:
                llm._call_gemini_rest("gemini-3.5-flash", [{"role": "user", "content": "test"}])
            self.assertNotIn(fake_key, str(ctx.exception))
            self.assertIn("[GIZLI_ANAHTAR]", str(ctx.exception))

    def test_settings_validation_and_no_key_leak(self):
        with tempfile.TemporaryDirectory() as td:
            settings_path = os.path.join(td, "llm_settings.json")
            missing_key = os.path.join(td, "missing.key")
            with mock.patch.object(llm, "LLM_SETTINGS_PATH", settings_path), \
                 mock.patch.object(llm, "GEMINI_KEY_PATH", missing_key), \
                 mock.patch.dict(os.environ, {"GEMINI_API_KEY": ""}):
                llm.invalidate_settings_cache()
                with self.assertRaises(ValueError):
                    llm.save_settings("bilinmeyen")
                with self.assertRaises(ValueError) as ctx:
                    llm.save_settings("gemini")
                self.assertIn("anahtarı", str(ctx.exception).lower())

                status = llm.get_llm_status()
                self.assertEqual(status["provider"], "ollama")
                self.assertFalse(status["gemini_key_present"])
                self.assertNotIn("api_key", status)


if __name__ == "__main__":
    unittest.main()
