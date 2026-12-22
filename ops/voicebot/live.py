"""Живой голос GPT-Live: одна модель слушает и говорит, без цепочки «распознал → придумал → зачитал».

Движок не знает ни про Asterisk, ни про ОКК: ему отдают звук клиента (8 кГц, 16 бит, кадры 20 мс), он отдаёт
звук Василисы. Когда она попрощалась или пообещала соединить, он говорит, чем закончился разговор.
Подробности протокола: developers.openai.com/api/docs/guides/voice-websockets
"""
from __future__ import annotations
import asyncio, audioop, base64, json, os, re, time

import websockets

URL = os.environ.get("LIVE_URL", "wss://api.openai.com/v1/live/sessions")
MODEL = os.environ.get("LIVE_MODEL", "gpt-live-1.1")
# Канал через сервер в Амстердаме (okk-gptlink.service): «127.0.0.1:9443». Шифрование — до самого OpenAI.
VIA = os.environ.get("LIVE_VIA", "")
VOICE = os.environ.get("LIVE_VOICE", "gleam")
FRAME = 320  # 20 мс: 160 отсчётов по 2 байта
SILENCE = b"\x00" * FRAME

# Она сама закончила разговор: прощание или обещание соединить. «Соединить вас?» — вопрос, не обещание.
BYE = re.compile(r"до\s+свидани|всего\s+(?:вам\s+)?(?:доброго|хорошего)|хорошего\s+(?:вам\s+)?дня", re.I)
CONNECT = re.compile(r"(?:сейчас|минутку|секунду)[^.?!]{0,25}соедин(?:ю|яю)|соедин(?:ю|яю)\s+(?:вас\s+)?с\s+менеджер", re.I)
# Живого человека тут не будет — кладём трубку. Обычное меню сюда не входит: за ним ждём человека.
VOICE_RMS = 600  # громкость кадра: тишина на линии ~10, речь 1 400–5 400 (записи 22.12.2026)
HELLO_AT = (3.0, 6.0, 10.0)  # «Алло?», «Алло?», отбой — пока клиент не заговорил
DEAD = re.compile(r"оставьте\s+(?:ваше\s+)?сообщение|после\s+(?:звукового\s+)?сигнала|абонент\S*\s+(?:\S+\s+)?(?:не\s+может|недоступ"
                  r"|занят|не\s+отвечает|не\s+бер[её]т)|попробуйте\s+перезвонить\s+позднее|голосов\S*\s+помощник\s+абонента|время\s+ожидания\s+ввода"
                  r"|продолжаю\s+вызов|оставайтесь\s+на\s+линии|пока\s+что\s+абонент\s+не\s+ответил|по\s+личному\s+или\s+по\s+деловому"
                  r"|передать\s+абоненту|мне\s+представить\s+вас"
                  r"|тот,?\s+кому\s+вы\s+звоните|ваш\s+звонок\s+срочный|как\s+только\s+абонент\s+верн[её]тся", re.I)


class Live:
    USUAL = {"session.output_audio.delta", "session.output_transcript.delta", "session.input_transcript.delta", "session.usage.updated"}

    # Тренажёр (trainer.py) говорит за клиента — эти подсказки у него свои.
    NO_DATA = "Других сведений нет. Ответь сама по правилам; чего не знаешь — скажет менеджер."
    RESTART = ("Связь на пару секунд прервалась, разговор уже идёт. Не здоровайся заново. Свою последнюю фразу клиент мог не дослушать: "
               "коротко повтори её и слушай.")

    def __init__(self, key: str, prompt: str, opening: str, voice: str = "", start_after: float = 1.8, first: bool = False,
                 eagerness: str = ""):
        self.key, self.prompt, self.opening, self.voice = key, prompt, opening, voice or VOICE
        self.model = MODEL
        self.start_after, self.first = start_after, first
        # Как скоро отвечать, когда человек замолчал: low | medium (по умолчанию у OpenAI) | high. Только при начале сессии.
        self.eagerness = eagerness if eagerness in ("low", "medium", "high") else ""
        self.out = bytearray()        # звук Василисы, который ещё не прозвучал
        self.log: list[dict] = []     # {"who": "bot"|"client", "text", "t"}
        self.outcome = ""             # done | silent | no_answer | too_long | failed
        self.transfer = False
        self.cut = 0                  # реплики до этого места в расчёт конца разговора уже не идут
        self.usage: dict = {}
        self.spent = 0.0              # секунды прежних сессий: после обрыва связи счётчик OpenAI начинается заново
        self.ready = asyncio.Event()
        self.voiced = 0.0             # когда на линии впервые прозвучал голос клиента
        self.hellos = 0               # сколько раз сказала «Алло?» в тишину
        self.t0 = time.monotonic()
        self.heard = self.spoke = 0.0  # когда последний раз говорил клиент и когда звучала она
        self.nudged = 0.0  # когда подсказывали продолжить
        self.alive = self.gap = 0.0
        self.kinds: dict = {}
        self.events: list = []        # необычные события — для разбора сбоев
        self.restarts, self.repair = 0, None
        self.refused = ""             # OpenAI не начал разговор: почему
        self.ws = self.reader = None

    def t(self) -> float:
        return round(time.monotonic() - self.t0, 2)

    def billed(self) -> float:
        """Секунды GPT за весь звонок — по ним OpenAI берёт деньги."""
        return round(self.spent + float(self.usage.get("seconds") or 0), 2)

    def add(self, who: str, text: str):
        if self.log and self.log[-1]["who"] == who:
            self.log[-1]["text"] += text
        else:
            self.log.append({"who": who, "text": text, "t": self.t()})

    async def say_hidden(self, text: str):
        """Подсказка модели по ходу звонка — клиент её не слышит."""
        try:
            await self.ws.send(json.dumps({"type": "session.instructions.append", "delegation_id": None, "content": text}))
        except websockets.ConnectionClosed:
            pass  # tick увидит, что связи нет, и подключится заново

    async def connect(self):
        """Только канал связи. Разговора с GPT ещё нет: деньги OpenAI берёт за время сессии, а её начинает start."""
        via = dict(zip(("host", "port"), VIA.rsplit(":", 1))) if VIA else {}
        self.ws = await websockets.connect(URL, **via, additional_headers={"Authorization": f"Bearer {self.key}"},
                                           max_size=None, open_timeout=10)

    async def start(self, hints: list[dict] | None = None):
        session = {"model": MODEL, "instructions": self.prompt,
                   "audio": {"format": {"type": "audio/pcma", "rate": 8000}, "output": {"voice": self.voice}},
                   "delegation": {"type": "client"}}
        if self.eagerness:
            session["speech_eagerness"] = self.eagerness
        hints = hints or ([{"role": "developer", "text": self.opening}] if self.opening else [])
        if hints:
            session["input"] = [{"type": "message", "role": h["role"], "content": [
                {"type": "output_text" if h["role"] == "assistant" else "input_text", "text": h["text"]}]} for h in hints]
        begin = json.dumps({"type": "session.start", "session": session})
        if self.ws is None:
            await self.connect()
        try:
            await self.ws.send(begin)
        except websockets.ConnectionClosed:  # канал открыли заранее, и он успел закрыться
            await self.connect()
            await self.ws.send(begin)
        self.refused = ""
        self.reader = asyncio.create_task(self.read(self.ws))
        await asyncio.wait_for(self.ready.wait(), 10)
        if self.refused:  # OpenAI отказал (22.12.2026 кончились деньги) — сразу говорит обычный голос, без 10 с тишины
            raise RuntimeError(self.refused)
        if not self.restarts:
            self.t0 = time.monotonic()
        self.alive = self.t()

    async def restart(self):
        """Связь встала посреди разговора (было 15.12.2026): новая сессия, разговор продолжаем с того же места."""
        self.restarts += 1
        self.spent, self.usage = self.billed(), {}
        self.ready.clear()
        if self.reader:
            self.reader.cancel()
        old, self.ws = self.ws, None
        said = [{"role": "assistant" if x["who"] == "bot" else "user", "text": x["text"].strip()}
                for x in self.log if x["who"] in ("bot", "client") and x["text"].strip()]
        hint = self.RESTART if said else self.opening
        try:
            await asyncio.wait_for(self.start(said + [{"role": "developer", "text": hint}]), 6)
            if said:
                await self.say_hidden("Продолжи разговор сейчас.")
        except Exception as e:  # noqa: BLE001
            print("GPT-Live не вернулся:", type(e).__name__, e, flush=True)
            self.outcome = self.outcome or "failed"
        asyncio.create_task(old.close())

    async def read(self, ws):
        try:
            async for raw in ws:
                e = json.loads(raw)
                kind = e.get("type", "")
                now = self.t()
                self.gap = max(self.gap, now - self.alive) if self.ready.is_set() else 0.0
                self.alive = now  # модель шлёт что-то постоянно; замолчала совсем — связь встала
                self.kinds[kind] = self.kinds.get(kind, 0) + 1
                if kind not in self.USUAL:
                    self.events.append((now, kind, raw[:300] if isinstance(raw, str) else ""))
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
                        "content": self.NO_DATA}))
                elif kind in ("session.usage.updated", "session.closed"):
                    self.usage = e.get("usage") or self.usage
                    if kind == "session.closed":
                        self.closed_reason = e.get("reason")
                        break
                elif kind == "error":
                    print("GPT-Live:", json.dumps(e.get("error"), ensure_ascii=False)[:400], flush=True)
                    if not self.ready.is_set():
                        self.refused = str((e.get("error") or {}).get("code") or "отказ")
                        self.ready.set()
        except websockets.ConnectionClosed:
            pass
        self.alive = -99.0  # разговор не закончен, а соединения нет — tick подключится заново

    async def feed(self, pcm: bytes):
        """Кадр клиента. Тишину тоже отдаём: по ней модель понимает, что человек молчит."""
        if self.first and audioop.rms(pcm, 2) > VOICE_RMS:
            self.voiced = self.t()  # голос клиента на линии: текст распознаётся с опозданием в 1–2 с, звук — сразу
        if not self.ready.is_set() or self.ws is None:
            return
        try:
            await self.ws.send(json.dumps({"type": "session.input_audio.append",
                                           "audio": base64.b64encode(audioop.lin2alaw(pcm, 2)).decode()}))
        except websockets.ConnectionClosed:
            pass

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
        if self.outcome or (self.repair and not self.repair.done()):
            return
        if now - self.alive > 2.0:
            if self.restarts >= 2:
                self.outcome = "failed"
            else:
                self.repair = asyncio.create_task(self.restart())
            return
        if self.first:
            # Как человек: ждём голос клиента. Молчат — «Алло?» на 3-й и 6-й секунде, дальше тишина — отбой.
            if self.voiced or any(x["who"] == "client" and x["text"].strip() for x in self.log):
                self.first = False
            elif now > HELLO_AT[min(self.hellos, len(HELLO_AT) - 1)]:
                if self.hellos >= len(HELLO_AT) - 1:
                    self.outcome = "no_answer"
                    return
                self.hellos += 1
                await self.say_hidden("Клиент ещё молчит. Скажи сейчас только одно слово: «Алло?» — и жди. Больше ничего не говори.")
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
        if self.reader is None:  # трубку не сняли: был только канал
            if self.ws:
                await self.ws.close()
            return
        try:
            await self.ws.send(json.dumps({"type": "session.close"}))
            await asyncio.wait_for(asyncio.shield(self.reader), 5)
        except Exception:  # noqa: BLE001
            pass
        self.reader.cancel()
        await self.ws.close()
