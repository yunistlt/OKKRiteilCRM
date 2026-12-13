"""
Голосовой бот перезвона (пробник).

Asterisk отдаёт звук звонка по AudioSocket (TCP, 8 кГц, 16 бит, моно, кадры 20 мс).
Голос — Яндекс SpeechKit (LiveTTS, Ирина), слух — GigaAM на сервере.
Бот: говорит фразу → слушает ответ до паузы → распознаёт GigaAM → следующая фраза.
Сценарий фиксированный, без ИИ в разговоре. Итог пишется в calls/<uuid>.json.
"""
import asyncio, json, os, struct, time, uuid as uuidlib, wave
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
import torchaudio

torch.set_num_threads(int(os.environ.get("BOT_THREADS", "2")))

HOST, PORT = "127.0.0.1", int(os.environ.get("BOT_PORT", "9092"))
ROOT = Path(__file__).parent
CALLS = ROOT / "calls"
CALLS.mkdir(exist_ok=True)
SR = 8000
FRAME = 320  # 20 мс, 160 отсчётов по 2 байта
# Голос — Яндекс SpeechKit, «живой» синтез (LiveTTS), голос Ирина.
YANDEX_MODEL = os.environ.get("BOT_TTS_MODEL", "livetts")
YANDEX_VOICE = os.environ.get("BOT_VOICE", "irina")
TTS_CACHE = ROOT / "tts-cache"
TTS_CACHE.mkdir(exist_ok=True)

SCRIPT = [
    ("greet", "Здравствуйте! Это голосовой помощник завода ЗМК. Вы нам звонили, а мы не успели ответить. "
              "Подскажите, пожалуйста, что вы хотели заказать?"),
    ("details", "Поняла. Уточните, пожалуйста, количество, размеры или для какого объекта это нужно?"),
    ("when", "Спасибо. Когда вам удобно, чтобы менеджер перезвонил?"),
]
BYE = "Спасибо! Всё передам менеджеру, он с вами свяжется. Всего доброго!"
SORRY = "Извините за беспокойство. Всего доброго!"
REPEAT = "Извините, вас не слышно. Повторите, пожалуйста."
STOP_WORDS = ("не звонил", "ошиблись", "не надо", "не нужно", "не интересно", "не беспокойте")

print("загрузка моделей…", flush=True)
VAD, _ = torch.hub.load("snakers4/silero-vad", "silero_vad", trust_repo=True)
import gigaam  # noqa: E402
ASR = gigaam.load_model("v3_e2e_rnnt", device="cpu", fp16_encoder=False)
print("готово", flush=True)

_tts_cache: dict[str, bytes] = {}


def yandex_key() -> str:
    for line in (ROOT / "yandex.env").read_text().splitlines():
        if line.startswith("YANDEX_API_KEY="):
            return line.split("=", 1)[1].strip()
    raise RuntimeError("нет YANDEX_API_KEY в yandex.env")


def synth(text: str) -> bytes:
    """Яндекс SpeechKit v3: 8 кГц, 16 бит, моно — как в телефоне."""
    import base64, urllib.request
    body = json.dumps({
        "model": YANDEX_MODEL,
        "text": text,
        "hints": [{"voice": YANDEX_VOICE}],
        "outputAudioSpec": {"rawAudio": {"audioEncoding": "LINEAR16_PCM", "sampleRateHertz": SR}},
    }).encode()
    req = urllib.request.Request(
        "https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis", data=body,
        headers={"Authorization": f"Api-Key {yandex_key()}", "Content-Type": "application/json"})
    pcm = bytearray()
    with urllib.request.urlopen(req, timeout=20) as resp:
        for line in resp.read().decode().splitlines():
            if line.strip():
                chunk = ((json.loads(line).get("result") or {}).get("audioChunk") or {}).get("data")
                if chunk:
                    pcm += base64.b64decode(chunk)
    return bytes(pcm)


def say_pcm(text: str) -> bytes:
    """Фразы сценария синтезируются один раз и лежат на диске — платим за них однократно."""
    if text not in _tts_cache:
        import hashlib
        f = TTS_CACHE / (hashlib.sha1(f"{YANDEX_MODEL}|{YANDEX_VOICE}|{text}".encode()).hexdigest() + ".pcm")
        if not f.exists():
            f.write_bytes(synth(text))
        _tts_cache[text] = f.read_bytes() + b"\x00" * FRAME * 10  # 200 мс тишины в конце
    return _tts_cache[text]


def transcribe(pcm: bytes) -> str:
    wav = torch.from_numpy(np.frombuffer(pcm, "<i2").astype(np.float32) / 32768).unsqueeze(0)
    tmp = CALLS / f"_asr_{uuidlib.uuid4().hex}.wav"
    sf.write(str(tmp), torchaudio.functional.resample(wav, SR, 16000)[0].numpy(), 16000)
    try:
        return str(ASR.transcribe(str(tmp))).strip()
    finally:
        tmp.unlink(missing_ok=True)


class Call:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.r, self.w = reader, writer
        self.id = "?"
        self.inbox: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.log: list[dict] = []
        self.rec_in = bytearray()
        self.started = time.time()
        self.closed = False

    async def pump(self):
        """Читает сообщения AudioSocket: 0x01 — id звонка, 0x10 — звук, 0x00 — отбой."""
        try:
            while True:
                head = await self.r.readexactly(3)
                kind, size = head[0], struct.unpack(">H", head[1:])[0]
                body = await self.r.readexactly(size) if size else b""
                if kind == 0x01:
                    self.id = str(uuidlib.UUID(bytes=body))
                elif kind == 0x10:
                    self.rec_in += body
                    await self.inbox.put(body)
                elif kind in (0x00, 0xFF):
                    break
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        self.closed = True
        await self.inbox.put(None)

    async def speak(self, text: str):
        self.log.append({"who": "bot", "text": text, "t": round(time.time() - self.started, 1)})
        pcm = say_pcm(text)
        t0 = time.monotonic()
        for i in range(0, len(pcm), FRAME):
            if self.closed:
                return
            chunk = pcm[i:i + FRAME].ljust(FRAME, b"\x00")
            self.w.write(b"\x10" + struct.pack(">H", FRAME) + chunk)
            await self.w.drain()
            # держим темп 20 мс на кадр
            await asyncio.sleep(max(0, t0 + (i // FRAME + 1) * 0.02 - time.monotonic()))
        while not self.inbox.empty():  # то, что пришло, пока бот говорил, не слушаем
            self.inbox.get_nowait()

    async def listen(self, max_wait=8.0, max_len=20.0, tail=0.8) -> str | None:
        """Ждёт фразу: начало речи по VAD, конец — пауза tail секунд."""
        VAD.reset_states()
        buf, pending = bytearray(), bytearray()
        speaking, silence, waited, heard = False, 0.0, 0.0, 0.0
        while True:
            try:
                chunk = await asyncio.wait_for(self.inbox.get(), timeout=1.0)
            except asyncio.TimeoutError:
                chunk = b""
            if chunk is None:
                break
            pending += chunk
            while len(pending) >= 512:  # VAD на 8 кГц ест по 256 отсчётов
                piece, pending = bytes(pending[:512]), pending[512:]
                x = torch.from_numpy(np.frombuffer(piece, "<i2").astype(np.float32) / 32768)
                p = VAD(x, SR).item()
                dt = 256 / SR
                if speaking:
                    buf += piece
                    heard += dt
                    silence = silence + dt if p < 0.35 else 0.0
                    if silence >= tail or heard >= max_len:
                        return await asyncio.to_thread(transcribe, bytes(buf))
                elif p > 0.6:
                    speaking, buf = True, bytearray(piece)
                else:
                    waited += dt
                    if waited >= max_wait:
                        return None
            if not chunk:
                waited += 1.0
                if not speaking and waited >= max_wait:
                    return None
        return await asyncio.to_thread(transcribe, bytes(buf)) if speaking and buf else None

    async def run(self):
        pump = asyncio.create_task(self.pump())
        await asyncio.sleep(0.3)
        outcome = "done"
        try:
            for step, phrase in SCRIPT:
                answer = None
                for attempt in range(2):
                    await self.speak(phrase if attempt == 0 else REPEAT)
                    answer = await self.listen()
                    if answer or self.closed:
                        break
                if self.closed:
                    outcome = "hung_up"
                    break
                self.log.append({"who": "client", "step": step, "text": answer or "", "t": round(time.time() - self.started, 1)})
                if answer and any(w in answer.lower() for w in STOP_WORDS):
                    await self.speak(SORRY)
                    outcome = "refused"
                    break
                if not answer:
                    outcome = "silent"
                    break
            else:
                await self.speak(BYE)
        finally:
            if not self.closed:
                try:
                    self.w.write(b"\x00\x00\x00")
                    await self.w.drain()
                except ConnectionError:
                    pass
            self.w.close()
            pump.cancel()
            self.save(outcome)

    def save(self, outcome: str):
        name = time.strftime("%Y%m%d-%H%M%S") + "-" + self.id[:8]
        with wave.open(str(CALLS / f"{name}.wav"), "wb") as f:
            f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR); f.writeframes(bytes(self.rec_in))
        data = {"call": self.id, "outcome": outcome, "seconds": round(time.time() - self.started, 1),
                "dialog": self.log, "meta": json.loads(os.environ.get("BOT_META", "{}"))}
        (CALLS / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False, indent=1))
        print("звонок", name, outcome, flush=True)


async def handle(reader, writer):
    await Call(reader, writer).run()


async def main():
    for _, phrase in SCRIPT:  # прогрев голоса
        say_pcm(phrase)
    for phrase in (BYE, SORRY, REPEAT):
        say_pcm(phrase)
    server = await asyncio.start_server(handle, HOST, PORT)
    print(f"слушаю {HOST}:{PORT}", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
