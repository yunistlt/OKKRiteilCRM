"""Проверка trainer.py без OpenAI, ОКК и браузера: всё подставное, звонков и расходов нет.

    python development/trainer_stub.py
"""
import asyncio, audioop, base64, hashlib, hmac, json, math, os, struct, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TMP = Path(tempfile.mkdtemp())
(TMP / "worker.env").write_text("OKK_BASE=http://127.0.0.1:9557\nSTT_WORKER_TOKEN=test\n")
(TMP / "openai.key").write_text("stub")
os.environ.update(WORKER_ENV=str(TMP / "worker.env"), LIVE_URL="ws://127.0.0.1:9556", TRAINER_PORT="9558", TRAINER_ORIGINS="http://localhost")
sys.path.insert(0, str(ROOT))
import websockets  # noqa: E402
import trainer  # noqa: E402

trainer.ROOT = TMP
TONE = audioop.lin2alaw(b"".join(struct.pack("<h", int(6000 * math.sin(i / 4))) for i in range(4000)), 2)
results, claimed, heard = [], [], []


class Okk(BaseHTTPRequestHandler):
    def reply(self, code, body):
        self.send_response(code); self.end_headers(); self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        n = int(self.path.split("=")[1])
        if n in claimed:
            return self.reply(409, {})
        claimed.append(n)
        self.reply(200, {"prompt": "роль", "opening": "алло"})

    def do_POST(self):
        results.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.reply(200, {"ok": True})

    def log_message(self, *a):
        pass


async def model(ws):
    first = json.loads(await ws.recv())
    assert first["session"]["instructions"] == "роль"
    await ws.send(json.dumps({"type": "session.started"}))

    async def play():
        for who, text in [("bot", "Алло"), ("me", "Добрый день, завод ЗМК"), ("bot", "Слушаю"), ("me", "Что у вас в работе?"), ("bot", "Верстаки нужны. До свидания!")]:
            await asyncio.sleep(0.4)
            await ws.send(json.dumps({"type": f"session.{'output' if who == 'bot' else 'input'}_transcript.delta", "delta": text}))
            if who == "bot":
                await ws.send(json.dumps({"type": "session.output_audio.delta", "delta": base64.b64encode(TONE).decode()}))

    async def quiet():
        while True:
            await ws.send(json.dumps({"type": "session.usage.updated", "usage": {"seconds": 1}}))
            await asyncio.sleep(0.2)
    jobs = [asyncio.create_task(play()), asyncio.create_task(quiet())]
    async for raw in ws:
        e = json.loads(raw)
        if e["type"] == "session.input_audio.append":
            heard.append(audioop.rms(audioop.alaw2lin(base64.b64decode(e["audio"]), 2), 2))
        if e["type"] == "session.close":
            await ws.send(json.dumps({"type": "session.closed", "usage": {"seconds": 5}}))
            break
    for j in jobs:
        j.cancel()


def ticket(n, life=60, key="test"):
    body = f"{n}.{int(time.time()) + life}"
    return f"{body}.{hmac.new(key.encode(), body.encode(), hashlib.sha256).hexdigest()}"


async def browser(t, hang_at=None):
    loud, msgs = 0, []
    async with websockets.connect("ws://127.0.0.1:9558", origin="http://localhost") as ws:
        await ws.send(json.dumps({"ticket": t}))

        async def mic():
            voice = b"".join(struct.pack("<h", int(8000 * math.sin(i / 3))) for i in range(160))
            while True:
                await ws.send(voice)
                await asyncio.sleep(0.02)
        job, t0 = asyncio.create_task(mic()), time.monotonic()
        try:
            async for m in ws:
                if isinstance(m, bytes):
                    assert len(m) == 320
                    loud += audioop.rms(m, 2) > 120
                else:
                    msgs.append(json.loads(m)["type"])
                if hang_at and time.monotonic() - t0 > hang_at:
                    break
        except websockets.ConnectionClosed:
            pass
        job.cancel()
    return msgs, loud


async def main():
    srv = HTTPServer(("127.0.0.1", 9557), Okk)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    async with websockets.serve(model, "127.0.0.1", 9556):
        server = asyncio.create_task(trainer.main())
        await asyncio.sleep(0.3)

        msgs, loud = await browser(ticket(1))
        await asyncio.sleep(0.5)
        assert msgs == ["ready", "end"] and loud > 50, (msgs, loud)
        r = results.pop()
        assert r["outcome"] == "done" and [x["who"] for x in r["dialog"]] == ["client", "manager", "client", "manager", "client"], r
        assert max(heard) > 3000, "голос менеджера не дошёл до модели"
        print("OK  разговор до конца: клиент попрощался, роли верные, звук в обе стороны")

        man = trainer.Client("", "", "")
        for who, text in [("client", "Вы закупкой"), ("bot", "Да."), ("client", " занимаетесь?"), ("bot", "Я."), ("client", "Хорошо")]:
            man.add(who, text)
        assert [x["text"] for x in man.log] == ["Вы закупкой занимаетесь?", "Да.Я.", "Хорошо"], man.log
        print("OK  перебили на полуслове: фраза осталась целой")

        await browser(ticket(2), hang_at=1.2)
        await asyncio.sleep(1)
        assert results.pop()["outcome"] == "hung_up"
        print("OK  менеджер положил трубку")

        for name, t in {"чужая подпись": ticket(3, key="x"), "срок вышел": ticket(3, life=-5), "мусор": "abc", "использован": ticket(1)}.items():
            msgs, _ = await browser(t)
            assert msgs == ["error"] and not results, (name, msgs)
            print("OK  не пускает:", name)

        try:
            async with websockets.connect("ws://127.0.0.1:9558", origin="http://evil.example"):
                raise SystemExit("BAD чужой сайт пустили")
        except websockets.InvalidStatus:
            print("OK  не пускает: чужой сайт")
        server.cancel()


asyncio.run(main())
