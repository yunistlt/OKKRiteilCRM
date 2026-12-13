"""Проверка бота без телефона: изображает Asterisk и клиента по AudioSocket."""
import asyncio, struct, time, uuid, os
import numpy as np, torch

torch.set_num_threads(2)
TTS, _ = torch.hub.load("snakers4/silero-models", "silero_tts", language="ru", speaker="v4_ru", trust_repo=True)
ANSWERS = [
    "Да, здравствуйте. Нам нужен шкаф для хранения легковоспламеняющихся жидкостей.",
    "Два шкафа, на склад лакокрасочных материалов, объём примерно по двести литров.",
    "Лучше завтра после обеда.",
]


def pcm(text):
    a = TTS.apply_tts(text=text, speaker="eugene", sample_rate=8000)
    return (a.clamp(-1, 1).numpy() * 32767).astype("<i2").tobytes()


async def main():
    r, w = await asyncio.open_connection("127.0.0.1", int(os.environ.get("BOT_PORT", "9092")))
    w.write(b"\x01" + struct.pack(">H", 16) + uuid.uuid4().bytes)
    silence = b"\x00" * 320
    got = 0

    async def send(data):
        for i in range(0, len(data), 320):
            w.write(b"\x10" + struct.pack(">H", 320) + data[i:i + 320].ljust(320, b"\x00"))
            await w.drain()
            await asyncio.sleep(0.02)

    async def wait_bot():
        """Шлёт тишину, пока бот говорит; возвращает, когда бот замолчал на 0,5 с."""
        last = time.monotonic(); spoke = False
        while True:
            try:
                head = await asyncio.wait_for(r.readexactly(3), timeout=0.02)
                size = struct.unpack(">H", head[1:])[0]
                body = await r.readexactly(size) if size else b""
                if head[0] == 0x00:
                    return False
                spoke = True; last = time.monotonic()
            except asyncio.TimeoutError:
                w.write(b"\x10" + struct.pack(">H", 320) + silence); await w.drain()
                if spoke and time.monotonic() - last > 0.5:
                    return True
            except asyncio.IncompleteReadError:
                return False

    for ans in ANSWERS:
        t = time.monotonic()
        if not await wait_bot():
            break
        await asyncio.sleep(0.3)
        await send(pcm(ans) + silence * 60)
        print("клиент сказал:", ans, flush=True)
    await wait_bot()
    w.close()


asyncio.run(main())
