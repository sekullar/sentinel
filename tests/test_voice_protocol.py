"""Protokol testleri: core/voice_bridge.py ve /ws/voice (yerel sahte Gemini Live sunucusuyla)."""
import array
import asyncio
import base64
import json
import math
import os
import threading
import unittest
from unittest import mock

import websockets

from core import voice_bridge
from core.agent.tools import DESTRUCTIVE, OUTBOUND, READ, REVERSIBLE, Tool, ToolRegistry, ToolResult
from core.voice_bridge import VoiceBridge, build_setup_message, pcm16_rms_level


def _make_sine_pcm16(sample_rate: int = 24000, duration_s: float = 0.05, amp: int = 12000) -> bytes:
    n = int(sample_rate * duration_s)
    arr = array.array("h", (int(amp * math.sin(2 * math.pi * 440.0 * i / sample_rate)) for i in range(n)))
    return arr.tobytes()


class _FakeClientWS:
    """FastAPI WebSocket arayüzünü taklit eden bellek içi kuyruk tabanlı istemci."""

    def __init__(self):
        self.incoming: asyncio.Queue = asyncio.Queue()
        self.sent_json: list = []
        self.sent_bytes: list = []
        self.closed = False

    async def receive(self) -> dict:
        return await self.incoming.get()

    async def send_json(self, payload: dict) -> None:
        self.sent_json.append(payload)

    async def send_bytes(self, data: bytes) -> None:
        self.sent_bytes.append(data)

    async def close(self, code: int = 1000) -> None:
        self.closed = True

    async def push_json(self, payload: dict) -> None:
        await self.incoming.put({"type": "websocket.receive", "text": json.dumps(payload, ensure_ascii=False)})

    async def push_bytes(self, data: bytes) -> None:
        await self.incoming.put({"type": "websocket.receive", "bytes": data})

    async def push_disconnect(self) -> None:
        await self.incoming.put({"type": "websocket.disconnect"})


async def _wait_until(predicate, timeout: float = 3.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() >= deadline:
            raise AssertionError("Beklenen durum zaman aşımına uğradı.")
        await asyncio.sleep(0.01)


class TestVoiceProtocol(unittest.IsolatedAsyncioTestCase):
    async def test_pcm16_rms_level(self):
        self.assertEqual(pcm16_rms_level(b""), 0.0)
        self.assertEqual(pcm16_rms_level(b"\x00\x00" * 160), 0.0)
        loud = _make_sine_pcm16(amp=16384)
        lvl = pcm16_rms_level(loud)
        self.assertGreater(lvl, 0.3)
        self.assertLessEqual(lvl, 1.0)

    async def test_full_voice_tool_and_audio_flow(self):
        received_setups = []
        received_audio_chunks = []
        received_tool_responses = []
        server_closed = asyncio.Event()
        response_pcm = _make_sine_pcm16(24000, 0.05, amp=10000)

        async def fake_gemini_handler(ws):
            try:
                setup = json.loads(await ws.recv())
                received_setups.append(setup)
                await ws.send(json.dumps({"setupComplete": {}}))

                # İstemciden gelen ilk ses çerçevesini bekle
                audio_msg = json.loads(await ws.recv())
                received_audio_chunks.append(audio_msg)

                # Kullanıcı transkripsiyonu + ask_sentinel araç çağrısı yolla
                await ws.send(json.dumps({
                    "serverContent": {
                        "inputTranscription": {"text": "Pil durumum nedir?", "finished": True}
                    }
                }))
                await ws.send(json.dumps({
                    "toolCall": {
                        "functionCalls": [
                            {
                                "id": "call-1",
                                "name": "ask_sentinel",
                                "args": {"request": "Pil durumum nedir?"},
                            }
                        ]
                    }
                }))

                # Köprüden toolResponse bekle
                tr = json.loads(await ws.recv())
                received_tool_responses.append(tr)

                # Yanıt transkripsiyonu + 24kHz PCM16 ses + turnComplete yolla
                await ws.send(json.dumps({
                    "serverContent": {
                        "outputTranscription": {"text": "Pilin yüzde 82.", "finished": True},
                        "modelTurn": {
                            "parts": [
                                {
                                    "inlineData": {
                                        "mimeType": "audio/pcm;rate=24000",
                                        "data": base64.b64encode(response_pcm).decode("ascii"),
                                    }
                                }
                            ]
                        },
                        "turnComplete": True,
                    }
                }))

                # İstemci stop deyince bağlantının kapanmasını bekle
                async for _ in ws:
                    pass
            finally:
                server_closed.set()

        agent_calls = []

        def fake_process_message(text, reply_fn):
            agent_calls.append(text)
            reply_fn("Pil seviyesi %82, şarjda.")

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            ws_url = f"ws://127.0.0.1:{port}"
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=fake_process_message,
                api_key="dummy-test-key",
                ws_url=ws_url,
                confirm_timeout=5.0,
            )

            run_task = asyncio.create_task(bridge.run())
            await _wait_until(lambda: any(m.get("type") == "state" and m.get("state") == "idle" for m in client_ws.sent_json))

            await client_ws.push_json({"type": "start"})
            await _wait_until(lambda: any(m.get("type") == "state" and m.get("state") == "listening" for m in client_ws.sent_json))

            # 16 kHz PCM16 sahte mikrofon çerçevesi yolla
            mic_pcm = _make_sine_pcm16(16000, 0.02, amp=3000)
            await client_ws.push_bytes(mic_pcm)

            # Yanıt sesinin ve turnComplete sonrası listening durumunun gelmesini bekle
            await _wait_until(lambda: len(client_ws.sent_bytes) >= 1 and any(
                m.get("type") == "transcript" and m.get("role") == "assistant" for m in client_ws.sent_json
            ))

            # Stop ve bağlantının temiz kapanışı
            await client_ws.push_json({"type": "stop"})
            await asyncio.wait_for(server_closed.wait(), timeout=3.0)
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        # Kurulum mesajı doğrulaması
        self.assertEqual(len(received_setups), 1)
        setup_body = received_setups[0]["setup"]
        self.assertEqual(setup_body["generationConfig"]["responseModalities"], ["AUDIO"])
        self.assertIn("inputAudioTranscription", setup_body)
        self.assertIn("outputAudioTranscription", setup_body)
        self.assertEqual(setup_body["tools"][0]["functionDeclarations"][0]["name"], "ask_sentinel")

        # İstemci sesi Gemini'ye ulaştı mı
        self.assertEqual(len(received_audio_chunks), 1)
        self.assertEqual(received_audio_chunks[0]["realtimeInput"]["audio"]["mimeType"], "audio/pcm;rate=16000")

        # process_message çağrıldı ve sonucu toolResponse ile Gemini'ye döndü mü
        self.assertEqual(agent_calls, ["Pil durumum nedir?"])
        self.assertEqual(len(received_tool_responses), 1)
        fn_resp = received_tool_responses[0]["toolResponse"]["functionResponses"][0]
        self.assertEqual(fn_resp["id"], "call-1")
        self.assertIn("%82", fn_resp["response"]["result"])

        # İstemciye giden çerçeveler: state, level, transcript, ikili PCM
        states = [m["state"] for m in client_ws.sent_json if m.get("type") == "state"]
        self.assertIn("idle", states)
        self.assertIn("listening", states)
        self.assertIn("thinking", states)
        self.assertIn("speaking", states)

        levels = [m["v"] for m in client_ws.sent_json if m.get("type") == "level"]
        self.assertTrue(any(v > 0.1 for v in levels))
        self.assertEqual(client_ws.sent_bytes[0], response_pcm)

        transcripts = [m for m in client_ws.sent_json if m.get("type") == "transcript"]
        self.assertTrue(any(t["role"] == "user" and "Pil" in t["text"] for t in transcripts))
        self.assertTrue(any(t["role"] == "assistant" and "82" in t["text"] for t in transcripts))

    async def test_dangerous_action_requires_ui_confirm_and_blocks_voice_onay(self):
        tool_responses = []

        async def fake_gemini_handler(ws):
            await ws.recv()  # setup
            await ws.send(json.dumps({"setupComplete": {}}))

            # 1) Model sesle "/onay abc123" göndermeye kalkışırsa kod engellemeli
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-voice-bypass", "name": "ask_sentinel", "args": {"request": "/onay abc123"}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))

            # 2) Tehlikeli işlem (bilgisayarı kapatma) -> onay akışı
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-shutdown", "name": "ask_sentinel", "args": {"request": "bilgisayarı kapat"}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))

            async for _ in ws:
                pass

        agent_inputs = []

        def fake_process_message(text, reply_fn):
            agent_inputs.append(text)
            if text == "bilgisayarı kapat":
                reply_fn(
                    "🔐 ONAY GEREKİYOR [abc123]\n"
                    "Araç: request_shutdown (yıkıcı)\n"
                    "Onay: /onay abc123    Red: /red abc123"
                )
            elif text == "/onay abc123":
                reply_fn("Bilgisayar 120 saniye içinde kapanacak şekilde zamanlandı.")

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=fake_process_message,
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
                confirm_timeout=5.0,
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})

            # Confirm çerçevesinin istemciye gelmesini bekle
            await _wait_until(lambda: any(m.get("type") == "confirm" for m in client_ws.sent_json))
            confirm_msg = next(m for m in client_ws.sent_json if m.get("type") == "confirm")
            self.assertEqual(confirm_msg["id"], "abc123")
            # Henüz /onay çalışmamış olmalı
            self.assertEqual(agent_inputs, ["bilgisayarı kapat"])

            # Ekrandan Evet düğmesi -> confirm_reply
            await client_ws.push_json({"type": "confirm_reply", "id": "abc123", "ok": True})
            await _wait_until(lambda: len(tool_responses) >= 2)

            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        # İlk çağrı (sesli /onay) ajana hiç ulaşmadan engellenmiş olmalı
        first_res = tool_responses[0]["toolResponse"]["functionResponses"][0]["response"]["result"]
        self.assertIn("Sesli komutla onay", first_res)
        # İkinci çağrı UI onayından sonra tamamlanmış olmalı
        self.assertEqual(agent_inputs, ["bilgisayarı kapat", "/onay abc123"])
        second_res = tool_responses[1]["toolResponse"]["functionResponses"][0]["response"]["result"]
        self.assertIn("120 saniye", second_res)

    async def test_confirm_timeout_defaults_to_reject(self):
        tool_responses = []

        async def fake_gemini_handler(ws):
            await ws.recv()
            await ws.send(json.dumps({"setupComplete": {}}))
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-to", "name": "ask_sentinel", "args": {"request": "mail gönder"}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))
            async for _ in ws:
                pass

        agent_inputs = []

        def fake_process_message(text, reply_fn):
            agent_inputs.append(text)
            if text == "mail gönder":
                reply_fn("🔐 ONAY GEREKİYOR [def456]\nOnay: /onay def456    Red: /red def456")

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=fake_process_message,
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
                confirm_timeout=0.15,
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})
            await _wait_until(lambda: len(tool_responses) >= 1)
            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        self.assertEqual(agent_inputs, ["mail gönder", "/red def456"])
        res = tool_responses[0]["toolResponse"]["functionResponses"][0]["response"]["result"]
        self.assertIn("iptal edildi", res)

    async def test_session_resumption_on_go_away(self):
        seen_handles = []

        async def fake_gemini_handler(ws):
            setup = json.loads(await ws.recv())
            handle = (setup.get("setup", {}).get("sessionResumption") or {}).get("handle")
            seen_handles.append(handle)
            await ws.send(json.dumps({"setupComplete": {}}))
            if handle is None:
                await ws.send(json.dumps({
                    "sessionResumptionUpdate": {"newHandle": "resume-tok-42", "resumable": True}
                }))
                await ws.send(json.dumps({"goAway": {"timeLeft": "5s"}}))
            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=lambda t, r: r("ok"),
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})
            await _wait_until(lambda: len(seen_handles) >= 2)
            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        self.assertEqual(seen_handles[:2], [None, "resume-tok-42"])

    async def test_delta_transcript_merging_and_closing(self):
        """Sahte Gemini 3'erli delta parça yollar; sunucu delta:true ve kapanış çerçevelerini üretir."""
        async def fake_gemini_handler(ws):
            await ws.recv()  # setup
            await ws.send(json.dumps({"setupComplete": {}}))

            # 1) Kullanıcı 3 parça (finished yok; boşluklar olduğu gibi korunmalı)
            await ws.send(json.dumps({"serverContent": {"inputTranscription": {"text": "Mer"}}}))
            await ws.send(json.dumps({"serverContent": {"inputTranscription": {"text": "haba "}}}))
            await ws.send(json.dumps({"serverContent": {"inputTranscription": {"text": "Sentinel"}}}))

            # 2) Asistan 3 parça -> rol değişimi kullanıcı satırını kapatmalı, turnComplete asistanı kapatmalı
            await ws.send(json.dumps({"serverContent": {"outputTranscription": {"text": "Selam"}}}))
            await ws.send(json.dumps({"serverContent": {"outputTranscription": {"text": ", na"}}}))
            await ws.send(json.dumps({"serverContent": {"outputTranscription": {"text": "sılsın?"}}}))
            await ws.send(json.dumps({"serverContent": {"turnComplete": True}}))

            # 3) Asistan yarıda kesilirse (interrupted) satır kapanmalı
            await ws.send(json.dumps({"serverContent": {"outputTranscription": {"text": "Bir şey "}}}))
            await ws.send(json.dumps({"serverContent": {"interrupted": True}}))

            # 4) finished:true bayrağı ile açık satır kapanmalı
            await ws.send(json.dumps({"serverContent": {"inputTranscription": {"text": "Tamam"}}}))
            await ws.send(json.dumps({"serverContent": {"inputTranscription": {"text": "", "finished": True}}}))

            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=lambda t, r: r("ok"),
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})
            await _wait_until(
                lambda: len([m for m in client_ws.sent_json if m.get("type") == "transcript"]) >= 12
            )
            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        transcripts = [m for m in client_ws.sent_json if m.get("type") == "transcript"]
        expected = [
            # Kullanıcı 3 parça + rol değişimi kapanışı
            {"type": "transcript", "text": "Mer", "final": False, "role": "user", "delta": True},
            {"type": "transcript", "text": "haba ", "final": False, "role": "user", "delta": True},
            {"type": "transcript", "text": "Sentinel", "final": False, "role": "user", "delta": True},
            {"type": "transcript", "text": "", "final": True, "role": "user", "delta": True},
            # Asistan 3 parça + turnComplete kapanışı
            {"type": "transcript", "text": "Selam", "final": False, "role": "assistant", "delta": True},
            {"type": "transcript", "text": ", na", "final": False, "role": "assistant", "delta": True},
            {"type": "transcript", "text": "sılsın?", "final": False, "role": "assistant", "delta": True},
            {"type": "transcript", "text": "", "final": True, "role": "assistant", "delta": True},
            # interrupted kapanışı
            {"type": "transcript", "text": "Bir şey ", "final": False, "role": "assistant", "delta": True},
            {"type": "transcript", "text": "", "final": True, "role": "assistant", "delta": True},
            # finished:true kapanışı
            {"type": "transcript", "text": "Tamam", "final": False, "role": "user", "delta": True},
            {"type": "transcript", "text": "", "final": True, "role": "user", "delta": True},
        ]
        self.assertEqual(transcripts, expected)

    async def test_setup_includes_direct_tool_declarations_from_registry(self):
        """(a) Sahte kayıtla kurulum mesajında doğrudan eklenti araç bildirimleri üretilir."""
        reg = ToolRegistry()
        reg.add(Tool(
            "battery_status",
            "Pil yüzdesini okur",
            {},
            lambda a: ToolResult(True, data="%85"),
            READ,
        ))
        reg.add(Tool(
            "calendar_create",
            "Takvime etkinlik ekler",
            {"title": "başlık", "start": "YYYY-MM-DDTHH:MM"},
            lambda a: ToolResult(True, data="eklendi"),
            REVERSIBLE,
        ))

        received_setups = []

        async def fake_gemini_handler(ws):
            received_setups.append(json.loads(await ws.recv()))
            await ws.send(json.dumps({"setupComplete": {}}))
            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=lambda t, r: r("ok"),
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
                registry_fn=lambda: reg,
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})
            await _wait_until(lambda: len(received_setups) >= 1)
            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        setup_body = received_setups[0]["setup"]
        decls = setup_body["tools"][0]["functionDeclarations"]
        by_name = {d["name"]: d for d in decls}
        self.assertIn("battery_status", by_name)
        self.assertIn("calendar_create", by_name)
        self.assertIn("ask_sentinel", by_name)

        cal_params = by_name["calendar_create"]["parameters"]
        self.assertEqual(cal_params["type"], "OBJECT")
        self.assertEqual(cal_params["properties"]["title"]["type"], "STRING")
        self.assertEqual(cal_params["properties"]["title"]["description"], "başlık")
        self.assertEqual(cal_params["properties"]["start"]["type"], "STRING")

        sys_text = setup_body["systemInstruction"]["parts"][0]["text"]
        self.assertIn("battery_status", sys_text)
        self.assertIn("calendar_create", sys_text)

    async def test_direct_read_tool_runs_without_confirm_and_emits_tool_frames(self):
        """(b) READ aracı onaysız doğrudan çalışır, verify dahil, tool start/ok çerçeveleri gider."""
        executed = []
        reg = ToolRegistry()
        reg.add(Tool(
            "battery_status",
            "Pil yüzdesini okur",
            {},
            lambda a: (executed.append(a), ToolResult(True, data="%77, prizde"))[1],
            READ,
            verify=lambda a, r: ToolResult(True, data="pil okundu"),
        ))

        tool_responses = []

        async def fake_gemini_handler(ws):
            await ws.recv()  # setup
            await ws.send(json.dumps({"setupComplete": {}}))
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-bat", "name": "battery_status", "args": {}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))
            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=lambda t, r: r("should-not-run"),
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
                registry_fn=lambda: reg,
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})
            await _wait_until(lambda: len(tool_responses) >= 1)
            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        self.assertEqual(len(executed), 1)
        self.assertFalse(any(m.get("type") == "confirm" for m in client_ws.sent_json))
        res_text = tool_responses[0]["toolResponse"]["functionResponses"][0]["response"]["result"]
        self.assertIn("%77", res_text)
        self.assertIn("doğrulandı", res_text)
        tool_events = [m for m in client_ws.sent_json if m.get("type") == "tool"]
        self.assertEqual(tool_events, [
            {"type": "tool", "name": "battery_status", "status": "start"},
            {"type": "tool", "name": "battery_status", "status": "ok"},
        ])

    async def test_direct_outbound_tool_requires_confirm_and_rejects_on_false(self):
        """(c) OUTBOUND aracı confirm olmadan ÇALIŞMAZ; ok:false ile reddedilir ve Live'a red döner."""
        sent_mails = []
        reg = ToolRegistry()
        reg.add(Tool(
            "send_mail",
            "Mail gönderir",
            {"to": "alıcı", "subject": "konu", "body": "içerik"},
            lambda a: (sent_mails.append(a), ToolResult(True, data="gönderildi"))[1],
            OUTBOUND,
            approval_detail=lambda a: f"Hedef: {a.get('to')}",
        ))

        tool_responses = []

        async def fake_gemini_handler(ws):
            await ws.recv()  # setup
            await ws.send(json.dumps({"setupComplete": {}}))
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {
                            "id": "c-mail-1",
                            "name": "send_mail",
                            "args": {"to": "ali@example.com", "subject": "Selam", "body": "Merhaba"},
                        }
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))
            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=lambda t, r: r("unused"),
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
                confirm_timeout=5.0,
                registry_fn=lambda: reg,
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})

            await _wait_until(lambda: any(m.get("type") == "confirm" for m in client_ws.sent_json))
            confirm_msg = next(m for m in client_ws.sent_json if m.get("type") == "confirm")
            # Araç henüz çalışmamış olmalı ve onay metni araç adı + argüman + approval_detail içermeli
            self.assertEqual(sent_mails, [])
            self.assertIn("send_mail", confirm_msg["text"])
            self.assertIn("ali@example.com", confirm_msg["text"])
            self.assertIn("Hedef: ali@example.com", confirm_msg["text"])

            # Ekrandan reddet (ok: false)
            await client_ws.push_json({"type": "confirm_reply", "id": confirm_msg["id"], "ok": False})
            await _wait_until(lambda: len(tool_responses) >= 1)

            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        self.assertEqual(sent_mails, [])
        res_text = tool_responses[0]["toolResponse"]["functionResponses"][0]["response"]["result"]
        self.assertIn("reddetti", res_text)
        tool_events = [m for m in client_ws.sent_json if m.get("type") == "tool"]
        self.assertEqual(tool_events, [
            {"type": "tool", "name": "send_mail", "status": "start"},
            {"type": "tool", "name": "send_mail", "status": "error"},
        ])

    async def test_tainted_session_forces_confirm_on_reversible_tool(self):
        """(d) untrusted_output=True araç çalıştıktan sonra REVERSIBLE araç ekran onayına düşer."""
        played = []
        reg = ToolRegistry()
        reg.add(Tool(
            "check_mail",
            "Son mailleri okur",
            {"account": "gmail"},
            lambda a: ToolResult(True, data="Konu: Merhaba (içerik)"),
            READ,
            untrusted_output=True,
        ))
        reg.add(Tool(
            "spotify_play",
            "Spotify'da şarkı çalar",
            {"query": "şarkı"},
            lambda a: (played.append(a.get("query")), ToolResult(True, data=f"çalıyor: {a.get('query')}"))[1],
            REVERSIBLE,
        ))

        tool_responses = []

        async def fake_gemini_handler(ws):
            await ws.recv()  # setup
            await ws.send(json.dumps({"setupComplete": {}}))

            # 1) Tainted olmadan önce REVERSIBLE -> onaysız çalışır
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-play-1", "name": "spotify_play", "args": {"query": "track one"}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))

            # 2) untrusted_output=True okuma -> oturum tainted olur
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-mail-read", "name": "check_mail", "args": {"account": "gmail"}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))

            # 3) Tainted olduktan sonra REVERSIBLE -> artık ekran onayına düşmeli!
            await ws.send(json.dumps({
                "toolCall": {
                    "functionCalls": [
                        {"id": "c-play-2", "name": "spotify_play", "args": {"query": "track two"}}
                    ]
                }
            }))
            tool_responses.append(json.loads(await ws.recv()))

            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            client_ws = _FakeClientWS()
            bridge = VoiceBridge(
                client_ws=client_ws,
                run_agent_fn=lambda t, r: r("unused"),
                api_key="dummy",
                ws_url=f"ws://127.0.0.1:{port}",
                confirm_timeout=5.0,
                registry_fn=lambda: reg,
            )
            run_task = asyncio.create_task(bridge.run())
            await client_ws.push_json({"type": "start"})

            # İlk iki çağrı onaysız bitmeli, üçüncüsü confirm istemeli
            await _wait_until(lambda: any(m.get("type") == "confirm" for m in client_ws.sent_json))
            self.assertEqual(played, ["track one"])
            confirm_msg = next(m for m in client_ws.sent_json if m.get("type") == "confirm")
            self.assertIn("spotify_play", confirm_msg["text"])
            self.assertIn("dış içerik", confirm_msg["text"])

            # Onayla -> şimdi çalışmalı
            await client_ws.push_json({"type": "confirm_reply", "id": confirm_msg["id"], "ok": True})
            await _wait_until(lambda: len(tool_responses) >= 3)

            await client_ws.push_json({"type": "stop"})
            await client_ws.push_disconnect()
            await asyncio.wait_for(run_task, timeout=3.0)

        self.assertEqual(played, ["track one", "track two"])
        self.assertIn("DIS_ICERIK", tool_responses[1]["toolResponse"]["functionResponses"][0]["response"]["result"])
        self.assertIn("track two", tool_responses[2]["toolResponse"]["functionResponses"][0]["response"]["result"])

    async def test_start_language_propagates_to_setup_and_invalid_falls_back_to_auto(self):
        """ADIM 2C: start çerçevesindeki language ayarı kuruluma yansır; geçersiz değer auto olur."""
        received_setups = []

        async def fake_gemini_handler(ws):
            received_setups.append(json.loads(await ws.recv()))
            await ws.send(json.dumps({"setupComplete": {}}))
            async for _ in ws:
                pass

        async with websockets.serve(fake_gemini_handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            ws_url = f"ws://127.0.0.1:{port}"

            # 1) Sabit dil: de -> speechConfig.languageCode == de-DE + "Her zaman Deutsch cevap ver"
            c1 = _FakeClientWS()
            b1 = VoiceBridge(client_ws=c1, run_agent_fn=lambda t, r: r("ok"), api_key="dummy", ws_url=ws_url)
            t1 = asyncio.create_task(b1.run())
            await c1.push_json({"type": "start", "language": "de"})
            await _wait_until(lambda: len(received_setups) >= 1)
            await c1.push_json({"type": "stop"})
            await c1.push_disconnect()
            await asyncio.wait_for(t1, timeout=3.0)

            # 2) Geçersiz dil: "klingon" -> auto (speechConfig yok + otomatik dil kuralı)
            c2 = _FakeClientWS()
            b2 = VoiceBridge(client_ws=c2, run_agent_fn=lambda t, r: r("ok"), api_key="dummy", ws_url=ws_url)
            t2 = asyncio.create_task(b2.run())
            await c2.push_json({"type": "start", "language": "klingon"})
            await _wait_until(lambda: len(received_setups) >= 2)
            await c2.push_json({"type": "stop"})
            await c2.push_disconnect()
            await asyncio.wait_for(t2, timeout=3.0)

            # 3) Sabit dil: ar -> speechConfig.languageCode == ar-XA
            c3 = _FakeClientWS()
            b3 = VoiceBridge(client_ws=c3, run_agent_fn=lambda t, r: r("ok"), api_key="dummy", ws_url=ws_url)
            t3 = asyncio.create_task(b3.run())
            await c3.push_json({"type": "start", "language": "ar"})
            await _wait_until(lambda: len(received_setups) >= 3)
            await c3.push_json({"type": "stop"})
            await c3.push_disconnect()
            await asyncio.wait_for(t3, timeout=3.0)

        de_setup = received_setups[0]["setup"]
        self.assertEqual(de_setup["generationConfig"]["speechConfig"]["languageCode"], "de-DE")
        de_sys = de_setup["systemInstruction"]["parts"][0]["text"]
        self.assertIn("Her zaman Deutsch cevap ver", de_sys)

        auto_setup = received_setups[1]["setup"]
        self.assertNotIn("speechConfig", auto_setup["generationConfig"])
        auto_sys = auto_setup["systemInstruction"]["parts"][0]["text"]
        self.assertIn("hangi dilde konuşursa", auto_sys)
        self.assertNotIn("SADECE Türkçe", auto_sys)

        ar_setup = received_setups[2]["setup"]
        self.assertEqual(ar_setup["generationConfig"]["speechConfig"]["languageCode"], "ar-XA")


if __name__ == "__main__":
    unittest.main()


class ClosePanelToolTest(unittest.TestCase):
    def test_declaration_present_and_not_duplicated(self):
        from core import voice_bridge as vb
        names = [d["name"] for d in vb.build_function_declarations(None)]
        self.assertIn("close_voice_panel", names)
        self.assertEqual(names.count("close_voice_panel"), 1)
        self.assertIn("close_voice_panel", vb.VOICE_SYSTEM_INSTRUCTION)


class CloseRequestPhraseTest(unittest.TestCase):
    def test_phrases(self):
        from core.voice_bridge import is_close_request as c
        for ok in ["kapan", "tamam kapanabilirsin", "Görüşürüz", "sağ ol, hoşça kal", "ekranı kapat", "Kapan artık", "görüşmek üzere", "iyi günler"]:
            self.assertTrue(c(ok), ok)
        for no in ["bilgisayarı kapat", "yarın kapanış saati kaçta", "", "şimdi bana uzun bir hikaye anlat ve sonunda görüşürüz de bana ve herkese"]:
            self.assertFalse(c(no), no)
