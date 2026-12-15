"""Настоящий GPT через всю программу звонка, без телефона: «клиент» говорит «Алло» и молчит.

Меряет, через сколько после «Алло» Василиса заговорила. На отдельной копии бота, платно (меньше цента):
    RING=35 BOT_PORT=9093 venv/bin/python development/live_call.py файл_с_алло.wav
"""
import asyncio, audioop, json, os, struct, sys, time, uuid, wave
from pathlib import Path

from texts import build, build_live
from live_card import CARD

ROOT = Path(__file__).resolve().parent.parent


async def main():
    with wave.open(sys.argv[1]) as f:
        hello = f.readframes(f.getnframes())
    cid = uuid.uuid4()
    (ROOT / "tasks" / f"{cid}.json").write_text(json.dumps({"task": {"transfer": {}}, "texts": {**build(CARD), "live": build_live(CARD)}}, ensure_ascii=False))
    await asyncio.sleep(float(os.environ.get("RING", "8")))
    r, w = await asyncio.open_connection("127.0.0.1", int(os.environ["BOT_PORT"]))
    w.write(b"\x01" + struct.pack(">H", 16) + cid.bytes)
    t0, n, said, ended = time.monotonic(), 0, None, 0.3 + len(hello) / 16000
    audio = b"\x00" * 4800 + hello

    async def listen():
        nonlocal said
        while True:
            head = await r.readexactly(3)
            body = await r.readexactly(struct.unpack(">H", head[1:])[0])
            if said is None and head[0] == 0x10 and audioop.rms(body, 2) > 200:
                said = time.monotonic() - t0
    job = asyncio.create_task(listen())
    while time.monotonic() - t0 < 8:
        w.write(b"\x10" + struct.pack(">H", 320) + audio[n * 320:(n + 1) * 320].ljust(320, b"\x00"))
        await w.drain()
        n += 1
        await asyncio.sleep(max(0, t0 + n * 0.02 - time.monotonic()))
    job.cancel()
    w.close()
    print(f"гудки {os.environ.get('RING', '8')} с: «Алло» закончилось на {ended:.1f} с, Василиса заговорила на", said and round(said, 1))


asyncio.run(main())
