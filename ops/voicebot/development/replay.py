"""Бесплатная проверка: проигрывает Василисе записи настоящих звонков и смотрит, договорила ли она приветствие.

Ни голос, ни ИИ не вызываются: приветствие берётся из уже озвученного, ответ ИИ — заглушка.

    venv/bin/python development/replay.py /путь/к/calls/*.json
"""
import asyncio, json, struct, sys, uuid, wave
from pathlib import Path

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))
import bot  # noqa: E402


def no_paid(*_a, **_k):
    raise RuntimeError("платный вызов в бесплатной проверке")


bot.tts_stream = no_paid
bot.llm_turn = lambda *_a, **_k: {"say": bot.GOODBYE_SILENT, "end": True, "transfer": False, "to": ""}
bot.llm_facts = lambda *_a, **_k: {"kind": "unknown"}


class Out:
    """Куда Василиса «говорит»: считаем кадры."""
    frames = 0

    def write(self, data): self.frames += data[:1] == b"\x10"
    async def drain(self): pass
    def close(self): pass


async def one(path: Path):
    d = json.loads(path.read_text())
    greeting = next(x["text"] for x in d["dialog"] if x["who"] == "bot")
    role = next((x["role"] for x in d["dialog"] if x["who"] == "voice"), "")
    with wave.open(str(path.with_suffix(".wav"))) as f:
        pcm = f.readframes(f.getnframes())
    call_id = uuid.uuid4()
    (bot.TASKS / f"{call_id}.json").write_text(json.dumps({"task": {}, "texts": {"greeting": greeting, "roles": [role]}}))
    r = asyncio.StreamReader()
    r.feed_data(b"\x01" + struct.pack(">H", 16) + call_id.bytes)
    call = bot.Call(r, Out())

    async def feed():
        for i in range(0, len(pcm), 320):
            part = pcm[i:i + 320]
            r.feed_data(b"\x10" + struct.pack(">H", len(part)) + part)
            await asyncio.sleep(0.02)
        r.feed_eof()

    size = bot.tts_cache_file(greeting, role).stat().st_size
    feeder = asyncio.create_task(feed())
    await call.run()
    feeder.cancel()
    cut = next((x["t"] for x in call.log if x.get("event") == "перебили"), None)
    said = next(x["t"] for x in call.log if x["who"] == "bot")
    heard = next((x["text"] for x in call.log if x["who"] == "client"), "—")
    print(f"{path.stem[9:15]} поздоровалась на {said} с, приветствие {size / 16000:.1f} с,",
          f"оборвано на {cut} с" if cut and cut < said + size / 16000 else "договорила", "| клиент:", heard, flush=True)


async def main():
    for p in sys.argv[1:]:
        await one(Path(p))

asyncio.run(main())
