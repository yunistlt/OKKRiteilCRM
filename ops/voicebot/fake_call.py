"""Проверка бота без телефона: изображает Asterisk и клиента по AudioSocket.

Клиент отвечает фразами из ANSWERS; на одной из них перебивает бота (BARGE_AT).
Голос «клиента» — Silero, только для проверки.
"""
import asyncio, os, struct, time, uuid
import torch

torch.set_num_threads(2)
TTS, _ = torch.hub.load("snakers4/silero-models", "silero_tts", language="ru", speaker="v4_ru", trust_repo=True)
SCENARIOS = {
    "client": [
        "Да, здравствуйте. Нам нужен шкаф для хранения легковоспламеняющихся жидкостей.",
        "А сколько такой шкаф стоит?",
        "Хорошо, жду звонка.",
    ],
    "spam": [
        "Добрый день! Я представляю рекламное агентство, хотим предложить вам продвижение сайта.",
        "Может, всё-таки соедините с директором?",
        "Ладно, понял.",
    ],
}
ANSWERS = SCENARIOS[os.environ.get("SCENARIO", "client")]
BARGE_AT = int(os.environ.get("BARGE_AT", "-1"))  # на этом ответе клиент перебивает бота через секунду


def pcm(text):
    a = TTS.apply_tts(text=text, speaker="eugene", sample_rate=8000)
    return (a.clamp(-1, 1).numpy() * 32767).astype("<i2").tobytes()


async def main():
    r, w = await asyncio.open_connection("127.0.0.1", int(os.environ.get("BOT_PORT", "9092")))
    w.write(b"\x01" + struct.pack(">H", 16) + uuid.uuid4().bytes)
    silence = b"\x00" * 320
    state = {"last": time.monotonic(), "spoke": False, "bye": False}

    async def reader():
        try:
            while True:
                head = await r.readexactly(3)
                size = struct.unpack(">H", head[1:])[0]
                if size:
                    await r.readexactly(size)
                if head[0] == 0x00:
                    state["bye"] = True
                    return
                state["spoke"] = True
                state["last"] = time.monotonic()
        except asyncio.IncompleteReadError:
            state["bye"] = True

    async def send(data):
        for i in range(0, len(data), 320):
            w.write(b"\x10" + struct.pack(">H", 320) + data[i:i + 320].ljust(320, b"\x00"))
            await w.drain()
            await asyncio.sleep(0.02)

    async def wait_bot(barge_after=None):
        """Шлёт тишину, пока бот говорит. barge_after — перебить через N секунд после начала речи бота."""
        state["spoke"] = False
        started = None
        while not state["bye"]:
            await send(silence)
            if state["spoke"] and started is None:
                started = time.monotonic()
            if barge_after and started and time.monotonic() - started > barge_after:
                return True
            if state["spoke"] and time.monotonic() - state["last"] > 0.5:
                return True
        return False

    rd = asyncio.create_task(reader())
    for i, ans in enumerate(ANSWERS):
        t = time.monotonic()
        if not await wait_bot(1.0 if i == BARGE_AT else None):
            break
        audio = pcm(ans)
        print(("клиент перебил: " if i == BARGE_AT else "клиент: ") + ans, flush=True)
        await send(audio + silence * 5)
        t_end = time.monotonic()
        state["spoke"] = False
        while not state["spoke"] and not state["bye"]:
            await send(silence)
        t_reply = time.monotonic() - t_end
        print(f"   бот заговорил через {t_reply:.1f} с", flush=True)
    await wait_bot()
    rd.cancel()
    w.close()


asyncio.run(main())
