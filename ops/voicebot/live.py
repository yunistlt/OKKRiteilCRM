"""Живой голос GPT-Live: одна модель слушает и говорит, без цепочки «распознал → придумал → зачитал».

Движок не знает ни про Asterisk, ни про ОКК: ему отдают звук клиента (8 кГц, 16 бит, кадры 20 мс), он отдаёт
звук Василисы. Когда она попрощалась или пообещала соединить, он говорит, чем закончился разговор.
Подробности протокола: developers.openai.com/api/docs/guides/voice-websockets
"""
import asyncio, audioop, base64, json, os, re, time

import websockets

URL = os.environ.get("LIVE_URL", "wss://api.openai.com/v1/live/sessions")
MODEL = os.environ.get("LIVE_MODEL", "gpt-live-1.1")
VOICE = os.environ.get("LIVE_VOICE", "gleam")
FRAME = 320  # 20 мс: 160 отсчётов по 2 байта
SILENCE = b"\x00" * FRAME

# Она сама закончила разговор: прощание или обещание соединить. «Соединить вас?» — вопрос, не обещание.
BYE = re.compile(r"до\s+свидани|всего\s+(?:вам\s+)?(?:доброго|хорошего)|хорошего\s+(?:вам\s+)?дня", re.I)
CONNECT = re.compile(r"(?:сейчас|минутку|секунду)[^.?!]{0,25}соедин(?:ю|яю)|соедин(?:ю|яю)\s+(?:вас\s+)?с\s+менеджер", re.I)
# Живого человека тут не будет — кладём трубку. Обычное меню сюда не входит: за ним ждём человека.
DEAD = re.compile(r"оставьте\s+(?:ваше\s+)?сообщение|после\s+(?:звукового\s+)?сигнала|абонент\S*\s+(?:\S+\s+)?(?:не\s+может|недоступ"
                  r"|занят|не\s+отвечает)|голосов\S*\s+помощник\s+абонента|время\s+ожидания\s+ввода", re.I)


class Live:
    def __init__(self, key: str, prompt: str, opening: str, voice: str = "", start_after: float = 1.8, first: bool = False):
        self.key, self.prompt, self.opening, self.voice = key, prompt, opening, voice or VOICE
        self.start_after, self.first = start_after, first
        self.out = bytearray()        # звук Василисы, который ещё не прозвучал
        self.log: list[dict] = []     # {"who": "bot"|"client", "text", "t"}
        self.outcome = ""             # done | silent | no_answer | too_long | failed
        self.transfer = False
        self.cut = 0                  # реплики до этого места в расчёт конца разговора уже не идут
        self.usage: dict = {}
        self.ready = asyncio.Event()
        self.t0 = time.monotonic()
        self.heard = self.spoke = 0.0  # когда последний раз говорил клиент и когда звучала она
        self.nudged = 0.0  # когда подсказывали продолжить
        self.ws = None

    def t(self) -> float:
        return round(time.monotonic() - self.t0, 2)

    def add(self, who: str, text: str):
        if self.log and self.log[-1]["who"] == who:
            self.log[-1]["text"] += text
        else:
            self.log.append({"who": who, "text": text, "t": self.t()})

    async def say_hidden(self, text: str):
        """Подсказка модели по ходу звонка — клиент её не слышит."""
        await self.ws.send(json.dumps({"type": "session.instructions.append", "delegation_id": None, "content": text}))

    async def start(self):
        self.ws = await websockets.connect(URL, additional_headers={"Authorization": f"Bearer {self.key}"},
                                           max_size=None, open_timeout=10)
        session = {"model": MODEL, "instructions": self.prompt,
                   "audio": {"format": {"type": "audio/pcma", "rate": 8000}, "output": {"voice": self.voice}},
                   "delegation": {"type": "client"}}
        if self.opening:
            session["input"] = [{"type": "message", "role": "developer", "content": [{"type": "input_text", "text": self.opening}]}]
        await self.ws.send(json.dumps({"type": "session.start", "session": session}))
        self.reader = asyncio.create_task(self.read())
        await asyncio.wait_for(self.ready.wait(), 10)
        self.t0 = time.monotonic()

    async def read(self):
        try:
            async for raw in self.ws:
                e = json.loads(raw)
                kind = e.get("type", "")
                if kind == "session.output_audio.delta":
                    self.out += audioop.alaw2lin(base64.b64decode(e["delta"]), 2)
                elif kind == "session.output_transcript.delta":
                    self.add("bot", e.get("delta") or "")
                elif kind == "session.input_transcript.delta":
                    self.add("client", e.get("delta") or "")
                    self.heard = self.t()
                elif kind == "session.started":
                    self.ready.set()
                elif kind == "session.delegation.created":
                    # Помощника за спиной нет: всё, что можно говорить, уже в карточке.
                    await self.ws.send(json.dumps({
                        "type": "session.thinking.append", "delegation_id": (e.get("delegation") or {}).get("id"),
                        "content": "Других сведений нет. Ответь сама по правилам; чего не знаешь — скажет менеджер."}))
                elif kind in ("session.usage.updated", "session.closed"):
                    self.usage = e.get("usage") or self.usage
                    if kind == "session.closed":
                        self.closed_reason = e.get("reason")
                        break
                elif kind == "error":
                    print("GPT-Live:", json.dumps(e.get("error"), ensure_ascii=False)[:400], flush=True)
        except websockets.ConnectionClosed:
            pass
        if not self.outcome:
            self.outcome = "failed"
        self.ready.set()

    async def feed(self, pcm: bytes):
        """Кадр клиента. Тишину тоже отдаём: по ней модель понимает, что человек молчит."""
        try:
            await self.ws.send(json.dumps({"type": "session.input_audio.append",
                                           "audio": base64.b64encode(audioop.lin2alaw(pcm, 2)).decode()}))
        except websockets.ConnectionClosed:
            self.outcome = self.outcome or "failed"

    async def no_managers(self):
        """Обещала соединить, а свободных нет: говорит об этом сама и прощается."""
        self.log.append({"who": "note", "text": "все менеджеры заняты", "t": self.t()})
        self.cut, self.transfer, self.outcome = len(self.log), False, ""
        await self.say_hidden("Все менеджеры сейчас заняты, соединить не вышло. Скажи сейчас, что менеджер сам перезвонит, и попрощайся.")

    def frame(self) -> bytes:
        """Следующие 20 мс голоса Василисы; нечего сказать — тишина."""
        if not self.out:
            return SILENCE
        f = bytes(self.out[:FRAME]).ljust(FRAME, b"\x00")
        if audioop.rms(f, 2) > 120:  # модель шлёт и тишину — голосом считаем только громкое
            self.spoke = self.t()
        del self.out[:FRAME]
        return f

    async def tick(self):
        """Раз в кадр: не пора ли начать первой, закончить разговор или положить трубку."""
        now = self.t()
        if self.outcome:
            return
        if self.first and not self.log and now > self.start_after:
            self.first = False  # сняли трубку и молчат — начинаем сами
            await self.say_hidden("Трубку сняли и молчат. Начни разговор сейчас первой фразой.")
        client = " ".join(x["text"] for x in self.log if x["who"] == "client")
        if DEAD.search(client):
            self.outcome = "no_answer"
            return
        last = next((x["text"] for x in reversed(self.log[self.cut:]) if x["who"] == "bot"), "")
        quiet = now - max(self.spoke, self.heard)
        if CONNECT.search(last) or BYE.search(last):
            connect = bool(CONNECT.search(last))
            # после прощания даём человеку ответить «до свидания» или остановить: «подождите»
            if quiet > (0.7 if connect else 1.6):
                self.transfer, self.outcome = connect, "done"
        elif quiet > 5 and self.heard > self.spoke and self.nudged < self.heard:
            self.nudged = now  # человек ответил, а она задумалась — линия не должна молчать
            await self.say_hidden("Человек ответил и ждёт. Продолжи разговор сейчас. Если он просил подождать — молчи.")
        elif quiet > 25:
            self.outcome = "silent"
        elif now > 5 * 60:
            self.outcome = "too_long"

    async def stop(self):
        try:
            await self.ws.send(json.dumps({"type": "session.close"}))
            await asyncio.wait_for(asyncio.shield(self.reader), 5)
        except Exception:  # noqa: BLE001
            pass
        self.reader.cancel()
        await self.ws.close()
