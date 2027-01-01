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
# «соединю вас с Евгенией» без «сейчас» — тоже обещание, если это не вопрос и не «если…» (22.12.2026 так и осталась на линии молча).
NAMED = re.compile(r"соедин(?:ю|яю)\s+(?:вас\s+)?со?\s+[а-яё]{3,}", re.I)
NOT_YET = re.compile(r"\bесли\b|\bкогда\b|\bпотом\b|\bпозже\b|\bне\s+соедин", re.I)
STAY = re.compile(r"\bнет\b|\bне\s+(?:надо|нужно|соединя)|подожди|постой|\bстоп\b", re.I)  # клиент передумал после обещания
WAITING = re.compile(r"\b(?:мин|сек)\S*|\b(?:ку|одну|ожидайте|пожалуйста|оставайтесь|на|линии|ага|угу|да|хорошо)\b", re.I)
# Живого человека тут не будет — кладём трубку. Обычное меню сюда не входит: за ним ждём человека.
VOICE_RMS = 600  # громкость кадра: тишина на линии ~10, речь 1 400–5 400 (записи 22.12.2026)
HELLO_AT = (3.0, 6.0, 10.0)  # «Алло?», «Алло?», отбой — пока клиент не заговорил
DEAD = re.compile(r"оставьте\s+(?:ваше\s+)?сообщение|после\s+(?:звукового\s+)?сигнала|абонент\S*\s+(?:\S+\s+)?(?:не\s+может|недоступ"
                  r"|занят|не\s+отвечает|не\s+бер[её]т)|попробуйте\s+перезвонить\s+позднее|помощник\s+абонента|\bя\s+(?:виртуальный|голосовой)\s+(?:голосовой\s+)?помощник\b|суть\s+вашего\s+сообщения|время\s+ожидания\s+ввода"
                  r"|продолжаю\s+вызов|пока\s+что\s+абонент\s+не\s+ответил|по\s+личному\s+или\s+по\s+деловому"
                  r"|передать\s+абоненту|мне\s+представить\s+вас"
                  r"|тот,?\s+кому\s+вы\s+звоните|ваш\s+звонок\s+срочный|как\s+только\s+абонент\s+верн[её]тся"
                  # 28–29.12.2026: «Я Мия, голосовой ассистент», «На ваш звонок сейчас не могут ответить», сервис FlashCall
                  r"|\bя\s+(?:(?-i:[А-ЯЁ])[а-яё]+,\s+)?(?:(?:виртуальный|голосовой)\s+)+ассистент\b|на\s+ваш\s+звонок\s+сейчас\s+не\s+могут\s+ответить"
                  r"|абонент\s+(?:сейчас\s+)?разговаривает|сообщить\s+абоненту|используется\s+для\s+оказания\s+услуг", re.I)

# Меню и очередь компании: после них трубку берёт человек — молчим и ждём (23.12.2026: на «оставайтесь на линии» она клала трубку).
MENU = re.compile(r"оставайтесь\s+на\s+линии|дождитесь\s+ответа|ожидайте|вы\s+позвонили\s+в|наберите\s+(?:внутренн|добавочн|номер)"
                  r"|нажмите|тональн|тонов\S*\s+режим|операторы?\s+занят|ваш\s+звонок\s+(?:очень\s+)?важен|разговор\S*\s+записыва|дозванива", re.I)
HUMAN = re.compile(r"алл?[оёе]|слуша|добрый\s+день|доброе\s+утро|здравствуйте|говорите|у\s+телефона|\bда\b", re.I)
MENU_WAIT = 60  # сколько ждём человека после меню
QUEUE = re.compile(r"оставайтесь\s+на\s+линии|дождитесь|ожидайте|операторы?\s+занят", re.I)  # очередь повторяет своё сама — за ней человек
LOOP_WORDS = 8  # столько слов дословно второй раз человек не говорит
SAME_ASKED = 3  # столько раз задала один и тот же вопрос — её не слышат

# Отказ. Одной инструкции мало (22 и 23.12.2026 она всё равно спрашивала дальше, и трубку клали) — подсказываем по ходу звонка.
NEED_ASKED = re.compile(r"закупк|тендер|потребност|произвести|планиру|приобрет|пригод|интересн|заказчик|производите|занимаетесь", re.I)
NO = re.compile(r"\bнет\b|не\s*нужн|не\s+надо|не\s+требу|не\s+планир|ничего\s+(?:не|такого|из)|пока\s+ничего|вряд\s+ли|хватает|достаточно", re.I)
NO_NEED = re.compile(r"вряд\s+ли|больше\s+(?:ничего\s+)?не\s+(?:планир|нужн|требу)|нет\s+(?:такой\s+)?потребност|нет\s+таких\s+заказ|ничего\s+не\s+(?:нужно|надо|требу)", re.I)  # отказ, о чём бы ни спросила
FIRM = re.compile(r"сам[аи]?\s+(?:вас\s+)?(?:обращ|свяж|найд|позвон|набер)|\b(?:обращусь|обратимся|свяжусь|свяжемся|перенаберу|перезвоню|наберём|наберем)\b"
                  r"|больше\s+(?:ничего\s+)?не\s+(?:планир|нужн|требу)|(?:не\s+нужно|не\s+надо|нет)[\s,.]+спасибо|\bне(?:[\s,-]+не){2}\b|не\s+интерес|не\s+рассматрива|я\s+же\s+(?:объясня|говор)", re.I)
HURRY = re.compile(r"некогда|надо\s+бежать|за\s+рул[её]м|не\s*удобно\s+говорить|на\s+совещани", re.I)
STOP = re.compile(r"не\s+звон|не\s+беспоко|удалите|больше\s+не\s+(?:звон|надо\s+звон)|чтобы\s+не\s+звонили", re.I)
OFFERED = re.compile(r"каталог|кто-то\s+ещ[её]|кто\s+ещ[её]", re.I)


def promise(log: list[dict]) -> str:
    """Её обещание соединить вместе с тем, что она сказала после него; нет обещания — пусто.
    Клиент вставил «угу» или имя — фраза в журнале порвана на части, поэтому склеиваем до трёх последних."""
    text, parts = "", 0
    for x in reversed(log):
        if x["who"] == "note" or parts == 3:
            break
        if x["who"] == "client":
            if STAY.search(x["text"]):
                break
            if text and len(x["text"].split()) > 3:
                break
        elif x["who"] == "bot":
            text, parts = x["text"].strip() + " " + text, parts + 1
            if CONNECT.search(text):
                return text
            if m := NAMED.search(text):
                head, tail = re.split(r"[.?!]", text[:m.start()])[-1], re.search(r"[.?!]", text[m.end():])
                if not NOT_YET.search(head + m.group(0)) and not (tail and tail.group(0) == "?"):
                    # целиком ли фраза: «Сейчас» могло остаться в прошлой части — на выбор человека не влияет
                    return text
    return ""


def goes_on(text: str) -> bool:
    """Пообещала соединить — и говорит дальше о другом: «минутку» не в счёт."""
    m = CONNECT.search(text) or NAMED.search(text)
    rest = re.split(r"[.!?]\s", text[m.end():], maxsplit=1) if m else []
    return len(rest) > 1 and len(re.findall(r"[а-яё]+", WAITING.sub(" ", rest[1]), re.I)) >= 2


def in_menu(client: str) -> bool:
    """Последним говорил автомат компании, живой человек после него ещё не отозвался."""
    last = None
    for last in MENU.finditer(client):
        pass
    return bool(last) and not HUMAN.search(client[last.end():])


def looped(log: list[dict]) -> str:
    """Разговора нет, хотя слова идут: запись или ассистент повторяет своё дословно либо Василиса в третий раз задаёт один вопрос.
    Новых роботов по фразам не угадать: 28.12.2026 с ассистентом «Мией» она проговорила 5 минут."""
    client = " ".join(x["text"] for x in log if x["who"] == "client")
    if not QUEUE.search(client):
        seen = set()
        for part in re.split(r"[.!?]+", client):
            words = tuple(re.findall(r"[а-яёa-z0-9]+", part.lower()))
            if len(words) >= LOOP_WORDS:
                if words in seen:
                    return "запись повторяется"
                seen.add(words)
    said = " ".join(x["text"].strip() for x in log if x["who"] == "bot")
    asked: dict = {}
    for q in re.findall(r"[^.!?]+\?", said):
        words = tuple(re.findall(r"[а-яё]+", q.lower()))[-5:]  # начало вопроса она меняет: «Ольга, подскажите…», «Ольга, что…»
        if len(words) == 5:
            asked[words] = asked.get(words, 0) + 1
            if asked[words] >= SAME_ASKED:
                return "один вопрос три раза"
    return ""


def refusal(log: list[dict]) -> str:
    """«hurry» — некогда, «no» — твёрдый отказ или второе «нет» на вопросы о потребностях, «» — отказа нет или просит не звонить."""
    client = " ".join(x["text"] for x in log if x["who"] == "client")
    said = "".join(x["text"] for x in log if x["who"] == "bot")
    if STOP.search(client) or OFFERED.search(said) or not re.search(r"это\s+Василиса", said):
        return ""
    # Ответ клиента — всё, что он сказал между двумя её вопросами: «ага» и «поняла» речь не рвут.
    asked, answer, nos, firm = "", "", 0, False
    for x in [*log, {"who": "bot", "text": "?"}]:
        if x["who"] == "client":
            answer += " " + x["text"].strip()
        elif x["who"] == "bot":
            if "?" in x["text"] and answer:
                if NEED_ASKED.search(asked) or NO_NEED.search(answer):
                    if HURRY.search(answer):
                        return "hurry"
                    nos += bool(NO.search(answer))
                    firm = firm or bool(FIRM.search(answer))
                asked, answer = "", ""
            asked += x["text"]
    return "no" if firm or nos >= 2 else ""


AFTER_NO = {
    "no": ("Человеку самому ничего не нужно. Больше не спрашивай о его потребностях, планах и занятиях и не рассказывай про ассортимент. Дай ему "
           "договорить и один раз спроси про коллег: «Поняла вас. А может, у вас закупками занимается кто-то ещё — в другом отделе или на "
           "производстве?» Назовёт — спроси имя и телефон и повтори для проверки. Никого нет или не знает — не настаивай: одной фразой спроси, "
           "можно ли прислать каталог на почту, поблагодари и попрощайся. Дату созвона не "
           "спрашивай; только если его заинтересовало конкретное изделие, спроси, когда набрать. Сам назвал, что ему нужно, — соединяй с менеджером."),
    "hurry": ("Человеку некогда. Ничего больше не расспрашивай и не рассказывай. Если в разговоре его заинтересовало конкретное изделие — извинись и "
              "спроси только, когда удобно набрать. Если нет — одной короткой фразой спроси, можно ли прислать каталог на почту; дату созвона не "
              "спрашивай. Не говори «пришлём», пока он не согласился. Потом спасибо и до свидания."),
}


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
        self.outgoing = first         # звоним сами: правила про отказ и меню — только здесь, не для входящих
        self.no_told = self.menu_told = False
        self.busy = False             # обещала соединить, а свободных не было
        # Как скоро отвечать, когда человек замолчал: low | medium (по умолчанию у OpenAI) | high. Только при начале сессии.
        self.eagerness = eagerness if eagerness in ("low", "medium", "high") else ""
        self.out = bytearray()        # звук Василисы, который ещё не прозвучал
        self.log: list[dict] = []     # {"who": "bot"|"client", "text", "t"}
        self.outcome = ""             # done | silent | no_answer | too_long | failed
        self.transfer = False
        self.cut = 0                  # реплики до этого места в расчёт конца разговора уже не идут
        self.hold = False             # пообещала соединить и заговорила дальше: договариваем только то, что уже пришло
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
                if self.hold and kind in ("session.output_audio.delta", "session.output_transcript.delta"):
                    continue
                if kind == "session.output_audio.delta":
                    self.out += audioop.alaw2lin(base64.b64decode(e["delta"]), 2)
                elif kind == "session.output_transcript.delta":
                    self.add("bot", e.get("delta") or "")
                    self.hold = goes_on(promise(self.log[self.cut:]))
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

    def back(self):
        """Соединить не вышло — разговор продолжается, прежнее обещание больше не в счёт."""
        self.cut, self.transfer, self.outcome, self.hold = len(self.log), False, "", False

    async def no_managers(self):
        """Обещала соединить, а свободных нет: говорит об этом сама и прощается."""
        self.log.append({"who": "note", "text": "все менеджеры заняты", "t": self.t()})
        self.back()
        self.busy = True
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
        if self.outgoing and (why := looped(self.log)):
            print("не человек:", why, flush=True)
            self.outcome = "no_answer"
            return
        last = next((x["text"] for x in reversed(self.log[self.cut:]) if x["who"] == "bot"), "")
        quiet = now - max(self.spoke, self.heard)
        going = promise(self.log[self.cut:])
        menu = self.outgoing and in_menu(client)
        if menu and not self.menu_told:
            self.menu_told = True
            await self.say_hidden("Это автомат компании, а не человек. Молчи полностью и жди. Живой человек отзовётся — начни с первой фразы.")
        if self.outgoing and not self.no_told and not menu and not going and not BYE.search(last) \
                and (why := refusal(self.log)):
            self.no_told = True
            print("отказ клиента:", why, flush=True)  # в разговор не пишем: заметка разрежет её фразу, и «соединю» не узнаем
            await self.say_hidden(AFTER_NO[why])
        if going or BYE.search(last):
            connect = bool(going)
            # после прощания даём человеку ответить «до свидания» или остановить: «подождите»
            # обещала — соединяем, даже если клиент говорит с кем-то рядом (23.12.2026 так прождал минуту)
            if (self.hold and not self.out) or quiet > (0.7 if connect else 1.6) or (connect and not self.out and now - self.spoke > 4):
                self.transfer, self.outcome = connect, "done"
        elif menu:
            if quiet > MENU_WAIT:
                self.outcome = "no_answer"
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
