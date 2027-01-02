"""
Голосовой бот перезвона (пробник).

Asterisk отдаёт звук звонка по AudioSocket (TCP, 8 кГц, 16 бит, моно, кадры 20 мс).
Слух — GigaAM на сервере, голос — Яндекс SpeechKit (LiveTTS, голос «irina»),
разговор ведёт YandexGPT: отвечает на вопросы клиента и собирает, что ему нужно.
Клиент может перебить бота — бот замолкает и слушает.
Итог пишется в calls/<время>-<id>.json (+ .wav входящего звука).
"""
import asyncio, base64, hashlib, json, os, random, re, struct, threading, time, urllib.request, uuid as uuidlib, wave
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
TASKS = ROOT / "tasks"  # задачи от dispatch.py: <uuid>.json → .started → .result.json
TASKS.mkdir(exist_ok=True)
TTS_CACHE = ROOT / "tts-cache"
TTS_CACHE.mkdir(exist_ok=True)
SR = 8000
FRAME = 320  # 20 мс: 160 отсчётов по 2 байта
VAD_BYTES = 512  # VAD на 8 кГц ест по 256 отсчётов (32 мс)

YANDEX_MODEL = os.environ.get("BOT_TTS_MODEL", "livetts")
YANDEX_VOICE = os.environ.get("BOT_VOICE", "irina")
# Темп речи: 1.0 — обычный. Владелец просил +30 % (13.12.2026), у LiveTTS потолок 1.2.
# Манера голоса: neutral (обычная), sales, support, narrator, formal. Пусто — как отдаёт Яндекс по умолчанию.
YANDEX_ROLE = os.environ.get("BOT_ROLE", "")
ROLES = {"neutral", "sales", "support", "narrator", "formal"}
YANDEX_SPEED = float(os.environ.get("BOT_SPEED", "1.2"))
LLM_MODEL = os.environ.get("BOT_LLM", "yandexgpt-5.1/latest")  # 0,3–0,4 с на ответ (замер 13.12.2026)
MAX_TURNS = 10

# Пауза, после которой фраза клиента считается законченной, и порог перебивания.
END_SILENCE = float(os.environ.get("BOT_END_SILENCE", "0.6"))
# 15.12.2026: при 0.3 с любое «алло» или «угу» обрывало Василису на полуслове, и клиент её не слышал.
BARGE_IN = float(os.environ.get("BOT_BARGE_IN", "0.9"))
PICKUP_WAIT = 1.5  # снял трубку — даём сказать «алло», потом здороваемся; молчит — здороваемся сами

# Как начинают менеджеры в перезвонах: имя, ЗМК, «вы звонили, слушаю вас». Правки владельца 13.12.2026.
GREETING = ("Добрый день, компания ЗМК, меня зовут Василиса, вы звонили нам. "
            "Слушаю вас.")
NOT_HEARD = "Алло? Вас плохо слышно."
FALLBACK = "Ой, не расслышала, повторите, пожалуйста?"
GOODBYE_SILENT = "Совсем не слышно вас. Менеджер вам перезвонит, всего доброго!"
BUSY = "Менеджер сейчас занят, он вам обязательно перезвонит. До свидания!"
SPOOL = Path(os.environ.get("BOT_SPOOL", "/var/spool/voicebot"))  # общая папка с Asterisk (перевод на менеджера)

SYSTEM = """Ты Василиса, голосовой помощник завода ЗМК. Перезваниваешь человеку, который только что звонил на завод.
Звонишь ТЫ, тебе отвечают. Поэтому «Алло, компания такая-то», «Слушаю», «Здравствуйте, МегаСити» — это человек
взял трубку, а не реклама. Назови, что перезваниваешь: «Это завод ЗМК, с вашего номера был звонок, перезваниваю.
Подскажите, по какому вопросу?» — end=false.

Говори как живой человек по телефону: коротко, просто, тепло. Одна короткая фраза, максимум две.
Можно «ага», «поняла», «хорошо», «конечно». Нельзя канцелярит: никаких «информация», «уточнение деталей»,
«благодарю за обращение», «данный», «осуществить», «в рамках».

Завод делает шкафы для ЛВЖ и газовых баллонов, шкафы и ящики для аккумуляторов, муфельные печи,
сушильные шкафы, верстаки и промышленную мебель, консольные краны.

Задача одна — понять, кто звонил:
- Нужна наша продукция → не расспрашивай подробно, этим займётся менеджер.
  Скажи как менеджеры, например: «Ага, поняла. Сейчас соединю вас с менеджером, минутку.» — end=true, transfer=true.
- Человек САМ, своими словами, что-то продаёт или предлагает (реклама, услуги, сотрудничество, поставки, кредиты), опрос →
  вежливо, но сразу: «Поняла. Такие предложения мы смотрим только письменно — пришлите, пожалуйста,
  на почту, она есть у нас на сайте. Всего доброго!» — end=true.
- Не звонил или ошибся → «Ой, извините, значит, ошибка. Хорошего дня!» — end=true.

Ещё:
- Про цены, сроки, наличие: «Это вам менеджер точно скажет, он перезвонит».
- Просит живого человека → «Конечно, сейчас соединю с менеджером, минутку.», end=true, transfer=true.
- Спам, реклама, ошибся номером — transfer=false, с менеджером не соединяй.
- Спрашивают, робот ли ты, — честно: «Да, я голосовой помощник, менеджер вам перезвонит».
- Не помнит, что звонил, или спрашивает «вы кто?» — объясни и спроси ещё раз: «Это завод ЗМК, с вашего номера
  нам звонили. Может, вам что-то нужно было из нашей продукции?» — end=false. Не клади трубку, пока человек
  не сказал, что ничего не нужно.
- Название компании в ответе — не повод считать рекламой или ошибкой: реклама — только если человек сам предлагает.
- Не выдумывай, чего человек не говорил. Не повторяй за ним его слова целиком.

Отвечай строго JSON: {"say": "что сказать вслух", "end": false, "transfer": false}"""

FACTS_PROMPT = """Ниже разговор голосового помощника завода с человеком, который звонил на завод: помощник ему перезвонил.
Определи, кто это, и выпиши, что он сообщил. Ничего не додумывай: чего не было — пустая строка.
Человек взял трубку и назвал свою компанию («Алло, МегаСити») — это обычный ответ, не реклама.
kind: "client" — нужна продукция завода; "spam" — сам, своими словами, что-то нам предлагает, реклама, опрос;
"wrong" — сам сказал, что ошибся номером или не звонил; "unknown" — понять не удалось
(автоответчик, голосовое меню, «абонент занят», молчание — тоже "unknown").
Ответ строго JSON:
{"kind": "client", "product": "что интересует", "details": "подробности, если сказал",
 "callback": "когда перезвонить, если сказал", "name": "", "company": "",
 "summary": "суть для менеджера одной фразой"}"""


# Трубку взял не человек: голосовое меню, автоответчик, «абонент занят», помощник оператора связи.
# Разговор тут не нужен — это «не дозвонилась», а не реклама и не ошибка номером (разбор 14.12.2026:
# 7 из 20 таких звонков ушли в «реклама» / «ошибся», клиентов отшили).
MACHINE = re.compile(
    r"в\s+тоновом\s+режиме|наберите|нажмите|оставайтесь\s+на\s+линии|операторы\s+заняты"
    r"|вас\s+приветствует|благодарим\s+за\s+(?:ваш\s+)?звонок|вы\s+позвонили\s+в"
    r"|абонент\S*\s+(?:сейчас\s+)?(?:не\s+может|недоступ|занят|не\s+отвечает)|его\s+телефон\s+занят"
    r"|виртуальн\S*\s+помощник|голосов\S*\s+помощник\s+абонента|после\s+(?:звукового\s+)?сигнала"
    r"|оставьте\s+(?:ваше\s+)?сообщение|передать\s+(?:ваше\s+)?сообщение|время\s+ожидания\s+ввода",
    re.I)
MACHINE_SUMMARY_LEN = 160


def is_machine(text: str) -> bool:
    return bool(MACHINE.search(text or ""))


def env(name: str) -> str:
    for line in (ROOT / "yandex.env").read_text().splitlines():
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip()
    raise RuntimeError(f"нет {name} в yandex.env")


def yandex_post(url: str, body: dict, timeout=20):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={
        "Authorization": f"Api-Key {env('YANDEX_API_KEY')}", "Content-Type": "application/json"})
    return urllib.request.urlopen(req, timeout=timeout)


# ---------- голос ----------

PAUSE = "[пауза]"  # так паузу пишет ИИ; голосу уходит разметкой, в запись разговора не попадает


def for_voice(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace(PAUSE, " sil<[500]> ")).strip()


def for_log(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace(PAUSE, " ")).strip()


def tts_stream(text: str, role: str = ""):
    """Яндекс SpeechKit v3 отдаёт звук кусками — отдаём их по мере прихода."""
    role = role or YANDEX_ROLE
    hints = [{"voice": YANDEX_VOICE}, {"speed": YANDEX_SPEED}] + ([{"role": role}] if role else [])
    with yandex_post("https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis", {
        "model": YANDEX_MODEL, "text": for_voice(text), "hints": hints,
        "outputAudioSpec": {"rawAudio": {"audioEncoding": "LINEAR16_PCM", "sampleRateHertz": SR}},
    }) as resp:
        for raw in resp:
            line = raw.strip()
            if not line:
                continue
            data = ((json.loads(line).get("result") or {}).get("audioChunk") or {}).get("data")
            if data:
                yield base64.b64decode(data)


def tts_cache_file(text: str, role: str = "") -> Path:
    role = role or YANDEX_ROLE
    key = f"{YANDEX_MODEL}|{YANDEX_VOICE}|{YANDEX_SPEED}|{role + '|' if role else ''}{text}"
    return TTS_CACHE / (hashlib.sha1(key.encode()).hexdigest() + ".pcm")


# ---------- слух ----------

print("загрузка моделей…", flush=True)
VAD, _ = torch.hub.load("snakers4/silero-vad", "silero_vad", trust_repo=True)
import gigaam  # noqa: E402
ASR = gigaam.load_model("v3_e2e_rnnt", device="cpu", fp16_encoder=False)
VAD_LOCK = threading.Lock()
print("готово", flush=True)


def vad_prob(piece: bytes) -> float:
    x = torch.from_numpy(np.frombuffer(piece, "<i2").astype(np.float32) / 32768)
    with VAD_LOCK:
        return VAD(x, SR).item()


def transcribe(pcm: bytes) -> str:
    wav = torch.from_numpy(np.frombuffer(pcm, "<i2").astype(np.float32) / 32768).unsqueeze(0)
    tmp = CALLS / f"_asr_{uuidlib.uuid4().hex}.wav"
    sf.write(str(tmp), torchaudio.functional.resample(wav, SR, 16000)[0].numpy(), 16000)
    try:
        return str(ASR.transcribe(str(tmp))).strip()
    finally:
        tmp.unlink(missing_ok=True)


# ---------- ИИ ----------

def llm_json(messages: list[dict], max_tokens=150) -> dict:
    with yandex_post("https://llm.api.cloud.yandex.net/v1/chat/completions", {
        "model": f"gpt://{env('YANDEX_FOLDER_ID')}/{LLM_MODEL}",
        "temperature": 0.3, "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
        "messages": messages,
    }, timeout=15) as resp:
        content = json.loads(resp.read())["choices"][0]["message"]["content"]
    m = re.search(r"\{.*\}", content, re.S)
    return json.loads(m.group(0) if m else content)


def llm_turn(history: list[dict], system: str = SYSTEM) -> dict:
    data = llm_json([{"role": "system", "content": system}] + history)
    return {"say": str(data.get("say") or "").strip(), "end": bool(data.get("end")), "transfer": bool(data.get("transfer")),
            "to": str(data.get("to") or "").strip()}


# ---------- кто свободен (ОКК спрашивает Телфин) ----------

def okk_env() -> dict:
    """Адрес и ключ ОКК — тот же файл, что у диспетчера и воркера расшифровки."""
    out = {}
    try:
        for line in Path(os.environ.get("WORKER_ENV", "/root/stt/worker.env")).read_text().splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


SIM_EXTS = ("sim", "busy")  # симуляция (sim.py): робот-менеджер в Asterisk вместо Телфина


def free_extensions(exts: list[str]) -> list[str]:
    """Кто из добавочных сейчас без разговора. ОКК не ответил — звоним всем."""
    if not exts or all(e in SIM_EXTS for e in exts):
        return exts
    env = okk_env()
    try:
        req = urllib.request.Request(env["OKK_BASE"].rstrip("/") + "/api/telphin/voicebot/free",
                                     data=json.dumps({"extensions": exts}).encode(),
                                     headers={"x-worker-token": env["STT_WORKER_TOKEN"], "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=4) as resp:
            return [str(x) for x in json.loads(resp.read()).get("free", exts)]
    except Exception as e:  # noqa: BLE001
        print("ОКК не сказал, кто свободен:", e, flush=True)
        return exts


def person_in(text: str, staff: list[dict]) -> str:
    """Добавочный сотрудника, которого назвала Василиса («соединю с Екатериной»); никого или двоих — пусто."""
    words = re.findall(r"[а-яё]+", text.lower())
    def has(name: str) -> bool:
        stem = name.lower()
        stem = stem[:-1] if stem[-1:] in "аяйь" else stem
        return len(stem) > 2 and any(w.startswith(stem) and len(w) <= len(stem) + 3 for w in words)
    found = [m for m in staff if has(str(m.get("name") or ""))]
    if len(found) > 1:
        found = [m for m in found if has(str(m.get("surname") or ""))]
    return str(found[0]["ext"]) if len(found) == 1 else ""


def promised(say: str, staff: list[dict]) -> str:
    """С кем Василиса пообещала соединить: имя ищем только после слова «соединю»."""
    m = re.search(r"соедин\S*\s+(.*)", say, re.I | re.S)
    return person_in(m.group(1), staff) if m else ""


def dial_string(exts: list[str]) -> str:
    """Строка набора для Asterisk: звоним всем свободным сразу, берёт первый.
    Каждый — своим звеном vb-mgr: оно пишет, кто взял трубку (<uuid>.peer)."""
    return "&".join(f"Local/{e}@vb-mgr/n" for e in exts if re.fullmatch(r"\d{2,6}|sim|busy", e))


def llm_facts(dialog: list[dict], prompt: str = FACTS_PROMPT) -> dict:
    """Заявка для менеджера — один раз после звонка, на задержку разговора не влияет."""
    text = "\n".join(f"{'Помощник' if d['who'] == 'bot' else 'Клиент'}: {d['text']}"
                     for d in dialog if d.get("who") in ("bot", "client") and d.get("text"))
    if "Клиент:" not in text:
        return {}
    return llm_json([{"role": "system", "content": prompt}, {"role": "user", "content": text}], 300)


# ---------- звонок ----------

class Call:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.r, self.w = reader, writer
        self.id = "?"
        self.transfer = False       # ИИ решил соединить с менеджером
        self.end_silence = END_SILENCE
        self.lead = "Клиент с пропущенного звонка"  # с чего начинается подсказка менеджеру
        self.role = ""              # манера голоса — одна на весь разговор
        self.route = "sales"        # куда: sales / complaint / shipping
        self.transferring = False   # файлы для Asterisk готовы
        self.missed = ""            # обещала соединить, а не вышло: почему
        self.task_info: dict = {}
        self.facts_prompt = FACTS_PROMPT  # у развития клиентов свой разбор итога
        self.facts: dict = {}
        self.inbox: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.log: list[dict] = []
        self.rec_in = bytearray()
        self.rec_bot: list[tuple[int, bytes]] = []  # (место в записи клиента, кадр) — чтобы слышать обоих
        self.started = time.time()
        self.closed = False
        self.facts: dict = {}

    def t(self) -> float:
        return round(time.time() - self.started, 1)

    async def pump(self):
        """Читает AudioSocket: 0x01 — id звонка, 0x10 — звук, 0x00 — отбой."""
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

    async def speak(self, text: str) -> bytes | None:
        """Говорит фразу. Если клиент перебил — замолкает и отдаёт начало его речи."""
        self.log.append({"who": "bot", "text": for_log(text), "t": self.t()})
        role = self.role
        loop = asyncio.get_running_loop()
        audio: asyncio.Queue[bytes | None] = asyncio.Queue()
        cache = tts_cache_file(text, role)

        if cache.exists():
            audio.put_nowait(cache.read_bytes())
            audio.put_nowait(None)
        else:
            def produce():
                got = bytearray()
                try:
                    for chunk in tts_stream(text, role):
                        got += chunk
                        loop.call_soon_threadsafe(audio.put_nowait, chunk)
                    cache.write_bytes(bytes(got))
                except Exception as e:  # noqa: BLE001
                    print("голос не синтезировался:", e, flush=True)
                loop.call_soon_threadsafe(audio.put_nowait, None)
            threading.Thread(target=produce, daemon=True).start()

        with VAD_LOCK:
            VAD.reset_states()
        pending, heard, speech = bytearray(), bytearray(), 0.0
        out = bytearray()
        done_audio = False
        t0 = time.monotonic()
        sent = 0
        tail_frames = 10  # 200 мс тишины в конце фразы
        while not self.closed:
            while not done_audio and len(out) < FRAME:
                try:
                    chunk = audio.get_nowait() if out else await asyncio.wait_for(audio.get(), 5)
                except (asyncio.QueueEmpty, asyncio.TimeoutError):
                    break
                if chunk is None:
                    done_audio = True
                else:
                    out += chunk
            if not out and done_audio:
                if tail_frames == 0:
                    break
                tail_frames -= 1
                out += b"\x00" * FRAME
            if out:
                frame, out = bytes(out[:FRAME]).ljust(FRAME, b"\x00"), out[FRAME:]
                self.w.write(b"\x10" + struct.pack(">H", FRAME) + frame)
                at = max(len(self.rec_in), self.rec_bot[-1][0] + FRAME if self.rec_bot else 0)
                self.rec_bot.append((at, frame))
                await self.w.drain()
                sent += 1
                await asyncio.sleep(max(0, t0 + sent * 0.02 - time.monotonic()))
            # слушаем клиента, пока говорим: вдруг перебивает
            while not self.inbox.empty():
                chunk = self.inbox.get_nowait()
                if chunk is None:
                    self.closed = True
                    break
                pending += chunk
                while len(pending) >= VAD_BYTES:
                    piece, pending = bytes(pending[:VAD_BYTES]), pending[VAD_BYTES:]
                    heard = (heard + piece)[-SR:]  # последние полсекунды
                    if vad_prob(piece) > 0.7:
                        speech += 256 / SR
                        if speech >= BARGE_IN:
                            self.log.append({"who": "bot", "event": "перебили", "t": self.t()})
                            return bytes(heard)
                    else:  # пауза между слогами — не конец речи, а короткое «угу» быстро забывается
                        speech = max(0.0, speech - 256 / SR)
        # Договорила, а клиент как раз заговорил — его начало не теряем.
        return bytes(heard) if speech >= 0.2 else None

    async def pickup(self):
        """Ждёт «алло» и его конец, чтобы не здороваться поверх клиента."""
        with VAD_LOCK:
            VAD.reset_states()
        pending, spoke, silence, waited = bytearray(), False, 0.0, 0.0
        while waited < (3.0 if spoke else PICKUP_WAIT):
            try:
                chunk = await asyncio.wait_for(self.inbox.get(), timeout=0.5)
            except asyncio.TimeoutError:
                waited += 0.5
                continue
            if chunk is None:
                await self.inbox.put(None)
                return
            pending += chunk
            while len(pending) >= VAD_BYTES:
                piece, pending = bytes(pending[:VAD_BYTES]), pending[VAD_BYTES:]
                waited += 256 / SR
                p = vad_prob(piece)
                if p > 0.6:
                    spoke, silence = True, 0.0
                elif spoke:
                    silence += 256 / SR
                    if silence >= 0.35:
                        return

    async def listen(self, prefix: bytes | None = None, max_wait=7.0, max_len=25.0) -> str | None:
        """Ждёт фразу клиента: начало по VAD, конец — пауза END_SILENCE."""
        with VAD_LOCK:
            VAD.reset_states()
        speaking = bool(prefix)
        buf, pending = bytearray(prefix or b""), bytearray()
        silence = waited = heard = 0.0
        before = bytearray()  # полсекунды до начала речи: иначе теряется первый звук («снаб» → «ап»)
        while True:
            try:
                chunk = await asyncio.wait_for(self.inbox.get(), timeout=1.0)
            except asyncio.TimeoutError:
                chunk = b""
                if not speaking:
                    waited += 1.0
                    if waited >= max_wait:
                        return None
                continue
            if chunk is None:
                break
            pending += chunk
            while len(pending) >= VAD_BYTES:
                piece, pending = bytes(pending[:VAD_BYTES]), pending[VAD_BYTES:]
                p = vad_prob(piece)
                dt = 256 / SR
                if speaking:
                    buf += piece
                    heard += dt
                    silence = silence + dt if p < 0.35 else 0.0
                    if silence >= self.end_silence or heard >= max_len:
                        t = time.monotonic()
                        text = await asyncio.to_thread(transcribe, bytes(buf))
                        self.log.append({"who": "asr_ms", "v": int((time.monotonic() - t) * 1000)})
                        return text
                elif p > 0.6:
                    speaking, buf = True, before + piece
                else:
                    before = (before + piece)[-SR:]
                    waited += dt
                    if waited >= max_wait:
                        return None
        return await asyncio.to_thread(transcribe, bytes(buf)) if speaking and buf else None

    def task(self) -> dict:
        """Задача от диспетчера (dispatch.py): тексты из настроек ОКК. Нет — встроенные."""
        f = TASKS / f"{self.id}.json"
        try:
            return json.loads(f.read_text()) if f.exists() else {}
        except Exception:  # noqa: BLE001
            return {}

    async def run(self):
        pump = asyncio.create_task(self.pump())
        await asyncio.sleep(0.3)
        task = self.task()
        self.task_info = task.get("task") or {}
        texts = task.get("texts") or {}
        greeting = (texts.get("greeting") or "").strip() or GREETING
        self.system = (texts.get("prompt") or "").strip() or SYSTEM
        # ОКК дописывает, куда соединять по этой задаче (рекламация, сроки, продажа).
        routing = (texts.get("routing") or "").strip()
        if routing:
            self.system = self.system + "\n\n" + routing
        self.facts_prompt = (texts.get("facts") or "").strip() or FACTS_PROMPT
        tried = (inbound_state(self.id).get("tried") or []) if self.task_info.get("inbound") else []
        if tried:  # вернулся после неудачного соединения: заново не здороваемся и «по какому вопросу» не спрашиваем
            greeting = "Сейчас не получилось соединить, извините. Что передать? Вам перезвонят."
            self.system += ("\nСОЕДИНИТЬ НЕ ВЫШЛО: человек не ответил, с ним больше не соединяй. Узнай, что передать, и как обращаться. Потом: "
                            "«Записала, передам, вам перезвонят. Всего доброго!» — end=true, transfer=false. Не хочет объяснять — не выспрашивай, сразу эта фраза.")
        if task:
            (TASKS / f"{self.id}.started").write_text(str(time.time()))
        self.end_silence = float(texts.get("pause") or END_SILENCE)
        follow = (texts.get("next") or "").strip()  # что сказать, если на приветствие промолчали
        self.lead = (texts.get("lead") or "").strip() or self.lead
        roles = [r for r in texts.get("roles") or [] if r in ROLES]
        if roles:
            self.role = random.choice(roles)
            self.log.append({"who": "voice", "role": self.role})
        # Длинный вопрос второй раз не зачитываем: {вопрос: короткая замена}.
        short = {q: s for q, s in (texts.get("short") or {}).items() if q and s}
        asked: set[str] = set()
        outcome = "done"
        history: list[dict] = [{"role": "assistant", "content": json.dumps({"say": greeting, "end": False}, ensure_ascii=False)}]
        try:
            await self.pickup()
            barge = await self.speak(greeting)
            silent = 0
            for _ in range(MAX_TURNS):
                if self.closed:
                    outcome = "hung_up"
                    break
                answer = await self.listen(prefix=barge, max_wait=2.5 if follow else 7.0)
                barge = None
                if self.closed and not answer:
                    outcome = "hung_up"
                    break
                if not answer and follow:
                    history.append({"role": "assistant", "content": json.dumps({"say": follow, "end": False}, ensure_ascii=False)})
                    barge, follow = await self.speak(follow), ""
                    continue
                follow = ""
                if not answer:
                    silent += 1
                    if silent >= 2:
                        await self.speak((texts.get("silent") or "").strip() or GOODBYE_SILENT)
                        outcome = "silent"
                        break
                    barge = await self.speak(NOT_HEARD)
                    continue
                silent = 0
                self.log.append({"who": "client", "text": answer, "t": self.t()})
                if is_machine(answer):
                    # Молча кладём трубку: с автоответчиком не разговариваем и не соединяем.
                    self.facts = {"kind": "unknown", "summary": "ответил автоответчик: " + answer[:MACHINE_SUMMARY_LEN]}
                    outcome = "no_answer"
                    break
                history.append({"role": "user", "content": answer})
                t = time.monotonic()
                try:
                    route = self.person_wanted(
                        answer, next((x["text"] for x in reversed(self.log) if x.get("who") == "bot" and x.get("text")), ""))
                    turn = {"say": "Сейчас соединю, минутку.", "end": True, "transfer": True, "to": route} if route else \
                        await asyncio.to_thread(llm_turn, history, self.system)
                except Exception as e:  # noqa: BLE001
                    print("ИИ не ответил:", e, flush=True)
                    turn = {"say": FALLBACK, "end": False}
                self.log.append({"who": "llm_ms", "v": int((time.monotonic() - t) * 1000)})
                say = turn["say"] or FALLBACK
                for q in asked:
                    say = say.replace(q, short[q])
                for a in texts.get("alone") or []:
                    if say.startswith(a) and len(say) > len(a):  # поздоровалась — замолчи и послушай
                        say = a
                        turn["end"] = turn["transfer"] = False
                turn["say"] = say
                history.append({"role": "assistant", "content": json.dumps(turn, ensure_ascii=False)})
                barge = await self.speak(say)
                if barge is None:  # перебили — клиент мог не дослушать, вопрос можно повторить целиком
                    asked |= {q for q in short if q in say}
                # Решила закончить — заканчивает, даже если её перебили: иначе повторяет
                # прощание по кругу (разбор 14.12.2026: «Ой, извините…» трижды).
                if turn["end"]:
                    outcome = "done"
                    self.transfer = bool(turn.get("transfer"))
                    # пообещала человека — соединяем с ним, даже если в ответе осталось общее направление
                    self.route = promised(say, self.task_info.get("staff") or []) or turn.get("to") or "sales"
                    if not self.person() and [self.route] == (self.task_info.get("transfer") or {}).get("complaint"):
                        self.route = "complaint"  # назвала добавочный специалиста — подсказка ему та же, что по рекламации
                    break
            else:
                outcome = "too_long"
        finally:
            if self.transfer and not self.closed and self.transfer_exts():
                await self.prepare_transfer()
            if not self.closed:
                try:
                    self.w.write(b"\x00\x00\x00")
                    await self.w.drain()
                except ConnectionError:
                    pass
            self.w.close()
            pump.cancel()
            await self.finish_facts()
            data = self.save(outcome)
            if self.task_info.get("inbound"):  # входящий обычным голосом: GPT не подключился
                state = inbound_state(self.id)
                state["log"] = (state.get("log") or []) + [x for x in self.log if x.get("who") in ("bot", "client") and x.get("text")]
                state["seconds"] = float(state.get("seconds") or 0) + self.t()
                if self.transfer:
                    state["wanted"] = self.route  # кого просил — тому ОКК и передаст, если не поговорили
                if self.transferring:
                    state["tried"] = (state.get("tried") or []) + [self.route]
                save_inbound_state(self.id, state)
                threading.Thread(target=inbound_finish, args=(self.id, self.task_info, int(state.get("segments") or 1) - 1,
                                                              self.transferring, data), daemon=True).start()

    def transfer_exts(self) -> list[str]:
        """Добавочные по маршруту, который выбрал ИИ; нет такого — продажи; старая задача — один добавочный."""
        routes = self.task_info.get("transfer") or {}
        exts = routes.get(self.route) or routes.get("sales") or []
        if not exts and self.task_info.get("extension"):
            exts = [str(self.task_info["extension"])]
        return [str(e) for e in exts if str(e).strip()]

    def tried_now(self) -> list:
        """С кем в этом звонке уже не вышло соединить."""
        return (inbound_state(self.id).get("tried") or []) + ([self.wanted] if self.wanted else [])

    def person_wanted(self, said: str, question: str, tried=None, by_name: bool = False) -> str:
        """Входящий: просит человека или злится — с кем соединить сразу (person.py)."""
        if not self.task_info.get("inbound"):
            return ""
        from person import wanted
        tried = inbound_state(self.id).get("tried") or [] if tried is None else tried
        if len(tried) >= INBOUND_TRIES:
            return ""
        blocked = self.away_routes() | set(tried)
        # логиста и рекламации набирали видом вопроса, а просят по имени — это один и тот же человек
        blocked |= {str(e) for t in tried for e in (self.task_info.get("transfer") or {}).get(t) or [] if t != "sales"}
        return wanted(said, question, self.task_info, blocked, by_name)

    def away_routes(self) -> set:
        """Специалисты не на линии: вид и добавочный (по имени Василиса соединяет добавочным)."""
        gone = {k: v for k, v in (self.task_info.get("specialists") or {}).items() if v.get("available") is False}
        return set(gone) | {str(v["ext"]) for v in gone.values() if v.get("ext")}

    def person(self) -> str:
        """Имя, если соединяем с конкретным человеком: route — его добавочный."""
        return next((str(m.get("name") or "") for m in self.task_info.get("staff") or [] if str(m.get("ext")) == self.route), "")

    def spare_exts(self) -> list[str]:
        """Просили человека, а он занят или не ответил — свободные менеджеры продаж.
        Входящий — никого: не взял трубку, клиент возвращается к Василисе."""
        if not self.person() or self.task_info.get("inbound"):
            return []
        sales = (self.task_info.get("transfer") or {}).get("sales") or []
        return [str(e) for e in sales if str(e).strip() and str(e) != self.route]

    async def finish_facts(self):
        """Итог разговора. Соединить не вышло — помечаем: клиенту обещали звонок, ОКК скажет об этом менеджеру."""
        if not self.facts:
            try:
                self.facts = await asyncio.to_thread(llm_facts, self.log, self.facts_prompt)
            except Exception as e:  # noqa: BLE001
                print("заявка не собралась:", e, flush=True)
        if self.missed:
            self.facts = {**(self.facts or {}), "transfer": self.missed}

    async def prepare_transfer(self):
        """Перед переводом: кто свободен, заявка для подсказки, файл со строкой набора для Asterisk."""
        person, spare = self.person(), self.spare_exts()
        free = await asyncio.to_thread(free_extensions, self.transfer_exts() + spare)
        spare = [e for e in free if e in spare]
        free = [e for e in free if e not in spare]
        if person and not free and spare:  # человек разговаривает — не обещаем его, соединяем с менеджером
            if not self.closed:
                await self.speak(f"{person} сейчас разговаривает. Соединяю вас с менеджером, минутку.")
            free, spare = spare, []
        if not free:
            self.missed = "все заняты"
            if not self.closed:
                await self.speak(BUSY)
            return
        try:
            self.facts = await asyncio.to_thread(llm_facts, self.log, self.facts_prompt)
        except Exception as e:  # noqa: BLE001
            print("заявка не собралась:", e, flush=True)
        what = (self.facts or {}).get("summary") or (self.facts or {}).get("product") or "клиент хочет поговорить"
        order = self.task_info.get("orderNumber")
        head = {"complaint": f"Звонок по рекламации{f' заказа {order}' if order else ''}",
                "shipping": f"Вопрос по сроку и отгрузке{f' заказа {order}' if order else ''}"}.get(self.route, self.lead)
        whisper = f"{head}. {what}. Соединяю."
        try:
            # spare: человек не возьмёт трубку — Asterisk скажет об этом и позвонит менеджерам
            phrases = [whisper] + ([f"{person} не отвечает. Соединяю вас с менеджером, минутку."] if spare else [])
            pcm = await asyncio.gather(*(asyncio.to_thread(lambda x=x: b"".join(tts_stream(x))) for x in phrases))
            (SPOOL / f"{self.id}.whisper.sln").write_bytes(pcm[0])
            if spare:
                (SPOOL / f"{self.id}.next.sln").write_bytes(pcm[1])
                (SPOOL / f"{self.id}.transfer2").write_text(dial_string(spare))
            (SPOOL / f"{self.id}.transfer").write_text(dial_string(free))
            self.transferring = True
        except Exception as e:  # noqa: BLE001
            print("перевод не подготовлен:", e, flush=True)

    def save_both(self, path: Path):
        """Запись разговора целиком: клиент и Василиса в одном файле."""
        size = max(len(self.rec_in), self.rec_bot[-1][0] + FRAME if self.rec_bot else 0) // 2
        mix = np.zeros(size, dtype=np.int32)
        mix[:len(self.rec_in) // 2] += np.frombuffer(bytes(self.rec_in[:len(self.rec_in) // 2 * 2]), "<i2")
        for at, frame in self.rec_bot:
            mix[at // 2:at // 2 + FRAME // 2] += np.frombuffer(frame, "<i2")
        with wave.open(str(path), "wb") as f:
            f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR)
            f.writeframes(np.clip(mix, -32768, 32767).astype("<i2").tobytes())

    def save(self, outcome: str):
        name = time.strftime("%Y%m%d-%H%M%S") + "-" + self.id[:8]
        with wave.open(str(CALLS / f"{name}.wav"), "wb") as f:
            f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR); f.writeframes(bytes(self.rec_in))
        self.save_both(CALLS / f"{name}-оба.wav")
        data = {"call": self.id, "outcome": outcome, "seconds": self.t(), "facts": self.facts,
                "dialog": self.log, "meta": json.loads(os.environ.get("BOT_META", "{}")),
                "transfer": self.transferring, "route": self.route}
        (CALLS / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False, indent=1))
        if (TASKS / f"{self.id}.json").exists():  # итог для диспетчера — он отправит в ОКК
            (TASKS / f"{self.id}.result.json").write_text(json.dumps(data, ensure_ascii=False))
        print("звонок", name, outcome, flush=True)
        return data


WARM: dict[str, dict] = {}  # id звонка → канал связи с GPT, открытый заранее
WARM_FOR = 75    # гудки длятся до 45 с; не сняли трубку — закрываем
WARM_FRESH = 20  # простаивающий канал могут закрыть с той стороны — держим свежий


def live_for(conf: dict):
    from live import Live
    return Live((ROOT / "openai.key").read_text().strip(), conf["prompt"], conf["opening"], conf.get("voice") or "",
                start_after=float(conf.get("start_after") or 1.8), first=True,
                eagerness=conf.get("eagerness") or "")


async def warmer():
    """Пока телефон клиента звонит, открывает канал до GPT — и только: сессия (и оплата) начинается, когда сняли трубку."""
    async def connect(conf):
        live = live_for(conf)
        await live.connect()
        return live

    async def drop(job):
        try:
            await (await job).stop()
        except Exception:  # noqa: BLE001
            pass

    seen = {f.stem for f in TASKS.glob("*.json")}
    while True:
        await asyncio.sleep(0.3)
        try:
            for f in TASKS.glob("*.json"):
                if f.stem in seen or f.name.endswith(".result.json"):
                    continue
                conf = (json.loads(f.read_text()).get("texts") or {}).get("live")
                seen.add(f.stem)
                if conf and (ROOT / "openai.key").exists():
                    now = time.monotonic()
                    WARM[f.stem] = {"from": now, "at": now, "conf": conf, "job": asyncio.create_task(connect(conf))}
        except (OSError, ValueError):
            pass  # файл ещё дописывается — прочитаем в следующий раз
        now = time.monotonic()
        for cid, w in list(WARM.items()):
            if now - w["from"] > WARM_FOR:
                asyncio.create_task(drop(WARM.pop(cid)["job"]))
            elif "next" in w:
                if w["next"].done():  # новая готова — старую закрываем
                    asyncio.create_task(drop(w["job"]))
                    w["job"] = w.pop("next")
            elif now - w["at"] > WARM_FRESH:
                w["at"], w["next"] = now, asyncio.create_task(connect(w["conf"]))


# ---------- входящие (владелец 21.12.2026): все звонки первой берёт Василиса ----------
# Один звонок — несколько подключений Asterisk: после неудачного перевода он возвращает клиента боту
# ([voicebot-in] в extensions.conf). Что было до этого, лежит в tasks/<uuid>.state.json.
TALK_MIN = 5  # с: меньше — не разговор, клиент бросил трубку
INBOUND_TRIES = 2  # сколько раз за звонок Василиса соединяет; дальше помогает сама
DIAL_STATUS = {"NOANSWER": "не ответил", "BUSY": "занят", "CHANUNAVAIL": "сейчас недоступен", "CONGESTION": "сейчас недоступен"}


def inbound_state(call_id: str) -> dict:
    f = TASKS / f"{call_id}.state.json"
    try:
        return json.loads(f.read_text()) if f.exists() else {}
    except Exception:  # noqa: BLE001
        return {}


def save_inbound_state(call_id: str, state: dict):
    tmp = TASKS / f"{call_id}.state.json.tmp"
    tmp.write_text(json.dumps(state, ensure_ascii=False))
    tmp.rename(TASKS / f"{call_id}.state.json")


def okk_post(path: str, body: dict) -> dict:
    env = okk_env()
    req = urllib.request.Request(env["OKK_BASE"].rstrip("/") + path, data=json.dumps(body, ensure_ascii=False).encode(),
                                 headers={"x-worker-token": env["STT_WORKER_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read())


def knowledge(text: str) -> str:
    """Как наши менеджеры отвечали в похожих случаях — из базы приёмов ОКК (расшифровки звонков)."""
    try:
        hits = okk_post("/api/telphin/voicebot/knowledge", {"q": text[-600:], "count": 3}).get("hits") or []
    except Exception as e:  # noqa: BLE001
        print("база знаний не ответила:", e, flush=True)
        return ""
    if not hits:
        return ""
    return ("Подсказка: так наши менеджеры отвечали в похожих случаях. Используй своими словами, цены и сроки не называй.\n" +
            "\n".join(f"- Клиент: {h['situation']} → Менеджер: {h['response']}" for h in hits))


def inbound_finish(call_id: str, task: dict, segment: int, transferring: bool, data: dict):
    """Итог входящего в ОКК. Соединяла — ждём, взяли ли трубку; не взяли — клиент вернётся к Василисе, итог отправит она."""
    outcome, answered = data["outcome"], ""
    if transferring:
        dial = SPOOL / f"{call_id}.dial"
        for _ in range(70):  # набор 25 с + запас
            if dial.exists() and dial.read_text().strip():
                break
            time.sleep(1)
        status = dial.read_text().strip() if dial.exists() else ""
        end = SPOOL / f"{call_id}.end"
        if status == "ANSWER":  # подсказка дозвучала; положил трубку раньше или в первые секунды — разговора не было
            for _ in range(TALK_MIN + 1):
                if end.exists() and end.read_text().strip():
                    break
                time.sleep(1)
        ended = end.read_text().strip() if end.exists() else ""
        if status == "ANSWER" and not (ended.isdigit() and int(ended) - dial.stat().st_mtime < TALK_MIN):
            outcome = "transferred"
            peer = SPOOL / f"{call_id}.peer"
            answered = peer.read_text().strip() if peer.exists() else ""
        else:
            for _ in range(12):  # клиент вернулся к Василисе — итог отправит следующий разговор
                time.sleep(1)
                if int(inbound_state(call_id).get("segments") or 0) > segment + 1:  # свой разговор уже посчитан
                    return
            outcome = "hung_up"
            data["facts"] = {**(data.get("facts") or {}), "transfer": "клиент положил трубку, поговорить не успели"
                             if status == "ANSWER" else "не взяли трубку, клиент положил трубку"}
    state = inbound_state(call_id)
    if task.get("id"):
        body = {"taskId": int(task["id"]), "outcome": outcome, "seconds": float(state.get("seconds") or data.get("seconds") or 0),
                "facts": {k: str(v)[:900] for k, v in (data.get("facts") or {}).items() if v},
                "dialog": [d for d in state.get("log") or [] if d.get("who") in ("bot", "client") and d.get("text")][:200]}
        asked = next((x for x in reversed(state.get("tried") or []) if x in ("shipping", "complaint")), "")
        if asked:  # соединяли с логистом / рекламациями — им ОКК и напишет, если разговор не состоялся
            body["service"] = asked
        if re.fullmatch(r"\d{2,6}", str(state.get("wanted") or "")):  # последним просил человека по имени — передать ему, а не логисту
            body["asked"] = str(state["wanted"])
        if state.get("gpt"):
            body["gpt"] = {"model": state.get("model") or "gpt-live-1.1", "seconds": float(state["gpt"])}
        if re.fullmatch(r"[0-9a-z]{1,10}", answered or ""):
            body["answeredBy"] = answered
        for attempt in range(5):
            try:
                print("итог входящего", task["id"], outcome, okk_post("/api/telphin/voicebot/result", body), flush=True)
                break
            except Exception as e:  # noqa: BLE001
                print("итог входящего не ушёл, повтор:", e, flush=True)
                time.sleep(10 * (attempt + 1))
    for f in list(TASKS.glob(f"{call_id}.*")) + list(SPOOL.glob(f"{call_id}.*")):
        f.unlink(missing_ok=True)


async def inbound_watcher():
    """Asterisk положил <uuid>.in — входящий звонит: готовим задачу (inbound.py) и кладём <uuid>.ready."""
    import inbound
    while True:
        await asyncio.sleep(0.1)
        for f in SPOOL.glob("*.in"):
            call_id = f.stem
            try:
                caller = f.read_text().strip()
                f.rename(SPOOL / f"{call_id}.in.taken")
            except OSError:
                continue

            async def ready(call_id=call_id, caller=caller):
                try:
                    await asyncio.to_thread(inbound.prepare, call_id, caller)
                except Exception as e:  # noqa: BLE001
                    print("входящий не подготовлен:", e, flush=True)
                (SPOOL / f"{call_id}.ready").write_text("1")
            asyncio.create_task(ready())


NAME_WAIT = 2.0  # сказал только «соедините» — столько секунд ждём, с кем


class LiveCall(Call):
    """Звонок живым голосом GPT-Live (live.py). Запись, итоги и перевод на менеджера — те же, что у обычного."""

    def live_route(self, live) -> str:
        """Куда соединять: человек, которого Василиса назвала, иначе рекламации, иначе продажи."""
        last = next((x["text"] for x in reversed(live.log) if x["who"] == "bot"), "")
        client = " ".join(x["text"] for x in live.log if x["who"] == "client")
        if self.task_info.get("inbound"):  # входящий: куда она сама сказала
            from live import promise
            last = promise(live.log[live.cut:]) or last
            owner = self.task_info.get("owner") or {}
            if re.search(r"рекламац", last, re.I):
                return "complaint"
            if re.search(r"логист", last, re.I):
                return "shipping"
            own = str(owner["ext"]) if owner.get("ext") and re.search(r"ваш\S*\s+менеджер", last, re.I) else ""
            route = own or promised(last, self.task_info.get("staff") or []) or "sales"
            if route in ("sales", str(owner.get("ext") or "")):
                # клиент назвал другого человека — идём к нему, что бы она ни сказала (28.12.2026 вместо Симоновой ушёл к Ирине)
                from person import last_said
                return self.person_wanted(*last_said(live.log, live.cut), self.tried_now(), by_name=True) or route
            return route
        ext = promised(last, self.task_info.get("staff") or [])
        if ext:
            return ext
        return "complaint" if re.search(r"рекламац|брак|слома|жалоб|претензи|плох\S* качеств", client, re.I) else "sales"

    def ask_heard(self, live, start: int, pushed: int, tried: list) -> str | None:
        """Клиент просит человека — куда соединять. None — просьбы нет или ещё не договорил; пусто — имя уже учтено, клиент торопит."""
        from live import promise
        from person import last_said, only_connect
        said, question = last_said(live.log, max(start, live.cut))
        if not said or promise(live.log[live.cut:]):
            return None
        # «Соедините, пожалуйста…» — имя ещё может прийти следом: расшифровка отстаёт от голоса
        if only_connect(said) and live.t() - live.heard < NAME_WAIT:
            return None
        route = self.person_wanted(said, question, tried)
        if route and pushed and not self.person_wanted(said, question, tried, by_name=True) \
                and self.person_wanted(*last_said(live.log, live.cut), tried, by_name=True):
            return ""
        return route or None

    async def run(self):
        head = await self.r.readexactly(3)  # первым кадром Asterisk присылает id звонка
        self.id = str(uuidlib.UUID(bytes=await self.r.readexactly(struct.unpack(">H", head[1:])[0])))
        task = self.task()
        texts = task.get("texts") or {}
        conf = texts.get("live")
        if not conf:
            return await super().run()
        self.task_info = task.get("task") or {}
        self.wanted = ""
        inbound = bool(self.task_info.get("inbound"))
        from live import promise
        from person import hint as person_hint
        state = inbound_state(self.id) if inbound else {}
        segment = int(state.get("segments") or 0)
        if inbound:
            state["segments"] = segment + 1
            save_inbound_state(self.id, state)
        warm = WARM.pop(self.id, None)
        try:
            live = None
            if segment:  # клиент вернулся после перевода, который не удался
                from live import Live
                tried = (state.get("tried") or [""])[-1]
                st = SPOOL / f"{self.id}.dial"
                why = DIAL_STATUS.get(st.read_text().strip() if st.exists() else "", "не ответил")
                said = [{"role": "assistant" if x["who"] == "bot" else "user", "text": x["text"]}
                        for x in state.get("log") or [] if x.get("who") in ("bot", "client") and x.get("text")]
                hint = (f"Ты соединяла клиента ({tried or 'с менеджером'}), но там {why}. Клиент снова на линии с тобой. Скажи коротко, "
                        "что сейчас не получилось соединить, и спроси, чем можешь помочь сама. С тем, кто не ответил, больше не соединяй.")
                if tried in ("shipping", "complaint"):
                    hint = (f"Ты соединяла клиента {'с логистом' if tried == 'shipping' else 'со специалистом по рекламациям'}, но там {why}. "
                            "Клиент снова на линии с тобой. Скажи коротко, что сейчас не получилось соединить, и сразу спроси, какой у него вопрос: "
                            "ты передашь, и ему перезвонят. Потом узнай, как обращаться и на этот ли номер перезвонить. "
                            "С тем, кто не ответил, больше не соединяй.")
                if len(state.get("tried") or []) >= INBOUND_TRIES:
                    hint += " Больше ни с кем не соединяй: выясни, что нужно, скажи, что передашь менеджеру, и попрощайся."
                live = Live((ROOT / "openai.key").read_text().strip(), conf["prompt"], "", conf.get("voice") or "")
                await live.start(said[-30:] + [{"role": "developer", "text": hint}])
                await live.say_hidden("Скажи это сейчас.")
            if warm and not live:
                try:
                    live = await warm["job"]
                except Exception as e:  # noqa: BLE001
                    print("заранее не подключился:", type(e).__name__, flush=True)
                if "next" in warm:
                    warm["next"].add_done_callback(lambda j: None if j.cancelled() or j.exception() else asyncio.ensure_future(j.result().stop()))
            if not segment:  # канал мог открыться заранее, но сам разговор начинаем здесь — всегда
                live = live or live_for(conf)
                await live.start()  # трубку уже сняли: Asterisk отдаёт звонок боту только после ответа
                if inbound:  # позвонили нам: отвечает сразу, «алло» не ждёт
                    live.first = False
                    await live.say_hidden("Скажи первую фразу сейчас.")
        except Exception as e:  # noqa: BLE001
            print("GPT-Live не подключился, говорит обычный голос:", type(e).__name__, e, flush=True)
            return await super().run()
        self.facts_prompt = (texts.get("facts") or "").strip() or FACTS_PROMPT
        self.lead = (texts.get("lead") or "").strip() or self.lead
        (TASKS / f"{self.id}.started").write_text(str(time.time()))
        pump = asyncio.create_task(self.pump())
        t0, n, warned = time.monotonic(), 0, False
        hinted, hints_sent = 0, []
        heard_to, pushed = 0, 0  # до какого места журнала просьба о человеке уже учтена; сколько раз подсказали соединить
        try:
            while not self.closed:
                while not self.inbox.empty():
                    chunk = self.inbox.get_nowait()
                    if chunk is None:
                        self.closed = True
                        break
                    await live.feed(chunk)
                frame = live.frame()
                self.w.write(b"\x10" + struct.pack(">H", FRAME) + frame)
                self.rec_bot.append((max(len(self.rec_in), self.rec_bot[-1][0] + FRAME if self.rec_bot else 0), frame))
                await self.w.drain()
                await live.tick()
                if live.outcome:
                    self.route = self.live_route(live)
                    if live.transfer and inbound and (self.route in self.away_routes() or self.route in (state.get("tried") or []) or len(state.get("tried") or []) >= INBOUND_TRIES
                                                      or not await asyncio.to_thread(free_extensions, self.transfer_exts())):
                        # входящий: соединить нельзя — не прощается, а помогает сама
                        live.log.append({"who": "note", "text": "соединить не вышло", "t": live.t()})
                        live.back()
                        self.wanted = self.route  # кого просил — тому ОКК и передаст
                        who = self.person() or {"shipping": "логист", "complaint": "специалист по рекламациям"}.get(self.route, "менеджер")
                        why = "уже не ответил на этот звонок" if self.route in (state.get("tried") or []) else \
                              "сейчас не на линии" if self.route in self.away_routes() else "сейчас разговаривает по другой линии"
                        await live.say_hidden(f"Соединить сейчас не получится: {who} — {why}. Сразу скажи это коротко, извинись и предложи передать, "
                                              "чтобы этот человек перезвонил. Узнай по одному вопросу, что передать, как обращаться и на этот ли номер "
                                              "перезвонить. Слово «соединю» больше не говори.")
                        continue
                    if live.transfer and not warned and not await asyncio.to_thread(free_extensions, self.transfer_exts() + self.spare_exts()):
                        warned = True
                        await live.no_managers()
                        continue
                    break
                if inbound and pushed < 3 and live.heard and live.t() - live.heard > 0.5:
                    route = self.ask_heard(live, heard_to, pushed, (state.get("tried") or []) + ([self.wanted] if self.wanted else []))
                    if route is not None:
                        if route == "":
                            heard_to = len(live.log)
                        if route:
                            pushed, heard_to = pushed + 1, len(live.log)
                            print("просит человека, соединяем:", route, flush=True)
                            await live.say_hidden(person_hint(route, self.task_info))
                if inbound and len(live.log) > hinted and live.log[-1]["who"] == "bot" and live.log[-2:-1] and live.log[-2]["who"] == "client" \
                        and len(hints_sent) < 3:
                    # клиент договорил, она отвечает — подтягиваем приёмы менеджеров к его словам (на ход разговора не влияет)
                    hinted = len(live.log)
                    said = live.log[-2]["text"].strip()
                    if len(said) > 12:
                        hints_sent.append(asyncio.create_task(self.send_knowledge(live, said)))
                n += 1
                await asyncio.sleep(max(0, t0 + n * 0.02 - time.monotonic()))
        except ConnectionError:
            self.closed = True
        outcome = live.outcome or "hung_up"
        said_now = [{**x, "text": x["text"].strip()} for x in live.log]
        # входящий: разговор целиком, со всеми возвратами — для подсказки менеджеру, итога и следующего возврата
        self.log = [{"who": "voice", "role": "gpt-live"}] + (state.get("log") or []) + said_now
        self.transfer = live.transfer and not self.closed
        self.route = self.live_route(live)
        closing = asyncio.create_task(live.stop())
        try:
            if self.transfer and self.transfer_exts():
                await self.prepare_transfer()
            if inbound:  # до того как отпустить линию: Asterisk может вернуть клиента через секунду
                state = inbound_state(self.id)
                state["log"] = (state.get("log") or []) + [x for x in said_now if x.get("who") in ("bot", "client") and x.get("text")]
                state["seconds"] = float(state.get("seconds") or 0) + self.t()
                if self.wanted:
                    state["wanted"] = self.wanted
                if self.transferring:
                    state["wanted"] = self.route
                    state["tried"] = (state.get("tried") or []) + [self.route]
                save_inbound_state(self.id, state)
            if not self.closed:
                self.w.write(b"\x00\x00\x00")
                await self.w.drain()
        except ConnectionError:
            pass
        self.w.close()
        pump.cancel()
        if live.busy:
            self.missed = self.missed or "все заняты"
        await self.finish_facts()
        await closing
        if inbound:
            state = inbound_state(self.id)
            state["gpt"] = float(state.get("gpt") or 0) + live.billed()
            state["model"] = live.model
            save_inbound_state(self.id, state)
        self.log.append({"who": "usage", "model": live.model, "v": {"seconds": live.billed()}})
        data = self.save(outcome)
        if inbound:
            threading.Thread(target=inbound_finish, args=(self.id, self.task_info, segment, self.transferring, data), daemon=True).start()

    async def send_knowledge(self, live, said: str):
        text = await asyncio.to_thread(knowledge, said)
        if text and not live.outcome:
            await live.say_hidden(text)


async def handle(reader, writer):
    await LiveCall(reader, writer).run()


async def main():
    for phrase in (GREETING, NOT_HEARD, FALLBACK, GOODBYE_SILENT, BUSY):  # постоянные фразы — заранее
        if not tts_cache_file(phrase).exists():
            tts_cache_file(phrase).write_bytes(b"".join(tts_stream(phrase)))
    SPOOL.mkdir(parents=True, exist_ok=True)
    (SPOOL / "busy.sln").write_bytes(tts_cache_file(BUSY).read_bytes())  # «менеджер занят» для Asterisk
    warm = asyncio.create_task(warmer())  # noqa: F841 — держим ссылку, чтобы задачу не убрал сборщик мусора
    watch = asyncio.create_task(inbound_watcher())  # noqa: F841
    server = await asyncio.start_server(handle, HOST, PORT)
    print(f"слушаю {HOST}:{PORT}", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
