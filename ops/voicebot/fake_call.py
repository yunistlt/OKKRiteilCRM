"""Тестовый разговор без телефона: изображает Asterisk и клиента по AudioSocket.

Бот работает как в настоящем звонке. «Клиента» озвучивает Яндекс (голос filipp).
Весь разговор — обе стороны по времени — пишется в demo/разговор-<сценарий>.wav.

    SCENARIO=client python fake_call.py             # сценарии — SCENARIOS ниже
    BARGE_AT=1 SCENARIO=price python fake_call.py   # на 2-й реплике клиент перебивает
"""
import asyncio, base64, json, os, struct, time, urllib.request, uuid, wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).parent
SR = 8000
FRAME = 320

SCENARIOS = {
    "client": [
        "Да, здравствуйте. Нам нужен шкаф для хранения легковоспламеняющихся жидкостей.",
        "Хорошо, жду звонка.",
    ],
    "price": [
        "Алло, да. Я по поводу сушильного шкафа звонил.",
        "А сколько он у вас стоит примерно?",
        "Ладно, пусть перезвонят.",
    ],
    "spam": [
        "Добрый день! Я представляю рекламное агентство, хотим предложить вам продвижение сайта.",
        "Может, всё-таки соедините с директором?",
        "Понял, спасибо.",
    ],
    "wrong": [
        "Я вам не звонил, вы ошиблись.",
    ],
    # Разбор 14.12.2026: трубку берут с названием компании — это ответ, а не реклама.
    "company": [
        "Алло, компания МегаСити, слушаю.",
        "Да, звонили. Нам нужен шкаф для газовых баллонов.",
        "Хорошо, жду.",
    ],
    # Голосовое меню — «не дозвонилась», молча кладёт трубку.
    "machine": [
        "Здравствуйте. Вы позвонили в компанию Ромашка. Если вы знаете внутренний номер сотрудника, наберите его в тоновом режиме.",
        "Время ожидания ввода.",
    ],
    # Звонок своему клиенту (15.12.2026): тексты — из dev-texts.json.
    "dev_need": [
        "Алло, компания Вектор, слушаю.",
        "Да, нам как раз нужен шкаф для газовых баллонов.",
    ],
    "dev_no": [
        "Здравствуйте. Нет, сейчас ничего не нужно.",
    ],
    "dev_stop": [
        "Не звоните нам больше, пожалуйста.",
    ],
}
SCENARIO = os.environ.get("SCENARIO", "client")
ANSWERS = SCENARIOS[SCENARIO]
BARGE_AT = int(os.environ.get("BARGE_AT", "-1"))


def env(name):
    for line in (ROOT / "yandex.env").read_text().splitlines():
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip()


def client_voice(text: str) -> bytes:
    req = urllib.request.Request(
        "https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis",
        data=json.dumps({"text": text, "hints": [{"voice": os.environ.get("CLIENT_VOICE", "filipp")}],
                         "outputAudioSpec": {"rawAudio": {"audioEncoding": "LINEAR16_PCM", "sampleRateHertz": SR}}}).encode(),
        headers={"Authorization": f"Api-Key {env('YANDEX_API_KEY')}", "Content-Type": "application/json"})
    pcm = bytearray()
    for line in urllib.request.urlopen(req, timeout=30).read().decode().splitlines():
        if line.strip():
            d = ((json.loads(line).get("result") or {}).get("audioChunk") or {}).get("data")
            if d:
                pcm += base64.b64decode(d)
    return bytes(pcm)


async def main():
    voices = [client_voice(a) for a in ANSWERS]  # заранее, чтобы не тормозить разговор
    r, w = await asyncio.open_connection("127.0.0.1", int(os.environ.get("BOT_PORT", "9092")))
    call_id = uuid.uuid4()
    if os.environ.get("EXT"):  # проверка перевода: задача с добавочным менеджера, как от dispatch.py
        (ROOT / "tasks" / f"{call_id}.json").write_text(json.dumps({
            "task": {"extension": os.environ["EXT"]},
            **({"texts": json.loads((ROOT / "dev-texts.json").read_text())} if SCENARIO.startswith("dev_") else {}),
        }, ensure_ascii=False))
    w.write(b"\x01" + struct.pack(">H", 16) + call_id.bytes)
    t0 = time.monotonic()
    track: list[tuple[float, bytes]] = []  # (время, кадр) — обе стороны
    state = {"last": t0, "spoke": False, "bye": False}
    silence = b"\x00" * FRAME

    async def reader():
        try:
            while True:
                head = await r.readexactly(3)
                size = struct.unpack(">H", head[1:])[0]
                body = await r.readexactly(size) if size else b""
                if head[0] == 0x00:
                    break
                # Кадры бота идут сплошным потоком: кладём встык, а не по времени прихода —
                # иначе при неровном приходе они ложатся внахлёст и запись хрипит.
                at = max(time.monotonic() - t0, state.get("bot_end", 0.0))
                track.append((at, body))
                state["bot_end"] = at + len(body) / 2 / SR
                state["spoke"] = True
                state["last"] = time.monotonic()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        state["bye"] = True

    async def send(data: bytes):
        start = time.monotonic()
        for n, i in enumerate(range(0, len(data), FRAME)):
            if state["bye"]:
                return
            frame = data[i:i + FRAME].ljust(FRAME, b"\x00")
            w.write(b"\x10" + struct.pack(">H", FRAME) + frame)
            await w.drain()
            if frame != silence:
                track.append((time.monotonic() - t0, frame))
            await asyncio.sleep(max(0, start + (n + 1) * 0.02 - time.monotonic()))

    async def wait_bot(barge_after=None):
        state["spoke"] = False
        started = None
        while not state["bye"]:
            await send(silence)
            if state["spoke"] and started is None:
                started = time.monotonic()
            if barge_after and started and time.monotonic() - started > barge_after:
                return True
            if state["spoke"] and time.monotonic() - state["last"] > 0.6:
                return True
        return False

    rd = asyncio.create_task(reader())
    for i, voice in enumerate(voices):
        if not await wait_bot(1.5 if i == BARGE_AT else None):
            break
        await asyncio.sleep(0.3)
        await send(voice + silence * 5)
    while not state["bye"]:
        await send(silence)
    rd.cancel()
    w.close()

    total = int((max(t for t, _ in track) + 1) * SR) if track else SR
    mix = np.zeros(total, dtype=np.int32)
    for t, frame in track:
        a = np.frombuffer(frame, "<i2").astype(np.int32)
        p = int(t * SR)
        mix[p:p + len(a)] += a[: max(0, total - p)]
    out = ROOT / "demo" / f"разговор-{SCENARIO}.wav"
    out.parent.mkdir(exist_ok=True)
    with wave.open(str(out), "wb") as f:
        f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR)
        f.writeframes(np.clip(mix, -32768, 32767).astype("<i2").tobytes())
    print("записано", out.name, round(total / SR, 1), "с", flush=True)


asyncio.run(main())
