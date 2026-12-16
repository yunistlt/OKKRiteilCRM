"""Проверка связки «звонок ↔ живой голос» без OpenAI и без людей: подставная модель говорит по списку.

На отдельной копии бота, запущенной с LIVE_URL=ws://127.0.0.1:9555: venv/bin/python development/live_stub.py
"""
import asyncio, audioop, base64, glob, json, math, os, struct, time, uuid
from pathlib import Path

import websockets

ROOT = Path(__file__).resolve().parent.parent
TONE = audioop.lin2alaw(b"".join(struct.pack("<h", int(6000 * math.sin(i / 4))) for i in range(8000)), 2)
CASES = {  # кто говорит и что; чем должен кончиться звонок
    "need": ([("client", "Алло"), ("bot", "Алло, добрый день!"), ("client", "Нужны шкафы"), ("bot", "Сейчас соединю вас с менеджером, минутку.")], ("done", True)),
    "bye": ([("client", "Не надо, спасибо"), ("bot", "Поняла. Всего доброго!")], ("done", False)),
    "ask": ([("client", "Сколько стоит?"), ("bot", "Соединить вас?"), ("client", "Нет"), ("bot", "Хорошо. До свидания!")], ("done", False)),
    "dead": ([("client", "Абонент не может ответить, оставьте сообщение")], ("no_answer", False)),
    "drop": ([("bot", "Алло")], ("hung_up", False)),
}
script: list = []
started = [0]  # сколько сессий GPT начато: за них и платим


async def model(ws):
    try:
        first = json.loads(await ws.recv())
    except websockets.ConnectionClosed:
        return  # канал открыли и закрыли, разговора не было
    assert first["type"] == "session.start"
    started[0] += 1
    await ws.send(json.dumps({"type": "session.started"}))

    talk = asyncio.Event()  # трубку сняли — пошёл звук

    async def play():
        await talk.wait()
        for who, text in script:
            await asyncio.sleep(0.6)
            await ws.send(json.dumps({"type": f"session.{'output' if who == 'bot' else 'input'}_transcript.delta", "delta": text}))
            if who == "bot":
                await ws.send(json.dumps({"type": "session.output_audio.delta", "delta": base64.b64encode(TONE).decode()}))
                await asyncio.sleep(1)
    async def quiet():  # настоящая модель шлёт звук непрерывно, и тишину тоже
        while True:
            await ws.send(json.dumps({"type": "session.output_audio.delta", "delta": base64.b64encode(b"\xd5" * 800).decode()}))
            await asyncio.sleep(0.1)
    job, hum = asyncio.create_task(play()), asyncio.create_task(quiet())
    async for raw in ws:
        talk.set()
        if json.loads(raw)["type"] == "session.close":
            await ws.send(json.dumps({"type": "session.closed", "reason": "close_requested", "usage": {"seconds": 1}}))
            break
    job.cancel()
    hum.cancel()


async def call(drop: bool) -> dict:
    cid = uuid.uuid4()
    (ROOT / "tasks" / f"{cid}.json").write_text(json.dumps({"task": {"transfer": {"sales": ["sim"]}},
                                                            "texts": {"live": {"prompt": "x", "opening": "y"}}}))
    await asyncio.sleep(float(os.environ.get("RING", "0")))  # гудки: бот подключается заранее
    assert started[0] == 0, "сессия началась во время гудков"
    r, w = await asyncio.open_connection("127.0.0.1", int(os.environ.get("BOT_PORT", "9093")))
    w.write(b"\x01" + struct.pack(">H", 16) + cid.bytes)
    t0 = time.monotonic()
    while time.monotonic() - t0 < 40:
        if drop and time.monotonic() - t0 > 3:
            break
        w.write(b"\x10" + struct.pack(">H", 320) + b"\x00" * 320)
        try:
            await w.drain()
        except ConnectionError:
            break
        await asyncio.sleep(0.02)
        if r.at_eof() or w.is_closing():
            break
        try:
            while await asyncio.wait_for(r.read(4096), 0.001):
                pass
            break
        except asyncio.TimeoutError:
            pass
    w.close()
    for _ in range(40):
        f = ROOT / "tasks" / f"{cid}.result.json"
        if f.exists():
            return json.loads(f.read_text())
        await asyncio.sleep(0.5)
    return {}


async def main():
    async with websockets.serve(model, "127.0.0.1", 9555):
        for name, (lines, want) in CASES.items():
            script[:], started[0] = lines, 0
            d = await call(name == "drop")
            got = (d.get("outcome"), d.get("transfer"))
            print("OK " if got == want else "BAD", name, got, d.get("seconds"), [x["who"] for x in d.get("dialog", [])], "сессий:", started[0])
        started[0] = 0  # трубку не сняли вовсе
        cid = uuid.uuid4()
        (ROOT / "tasks" / f"{cid}.json").write_text(json.dumps({"task": {}, "texts": {"live": {"prompt": "x", "opening": "y"}}}))
        await asyncio.sleep(float(os.environ.get("NO_PICKUP", "80")))
        print("OK " if started[0] == 0 else "BAD", "трубку не сняли, сессий:", started[0])
    script[:] = []


asyncio.run(main())
