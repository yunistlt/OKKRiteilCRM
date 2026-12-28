"""Просит человека — весь ход звонка в обоих голосах: без телефона, Телфина, ОКК и OpenAI (они подменены).
Запуск на сервере бота: BOT_PORT=0 venv/bin/python development/test_person_call.py [plain|live]
Без слова — обе половины; по отдельности их можно пустить одновременно."""
import asyncio, json, os, sys, tempfile, time, uuid
from pathlib import Path

os.environ.setdefault("BOT_PORT", "0")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import bot, live as live_mod  # noqa: E402
from inbound import build  # noqa: E402

TMP = Path(tempfile.mkdtemp())
bot.TASKS = bot.SPOOL = TMP
STAFF = [{"ext": "105", "name": "Елена", "surname": "Парфенова"}, {"ext": "117", "name": "Екатерина", "surname": "Симонова"}]
ROUTES = {"105": ["105"], "117": ["117"], "sales": ["105"], "shipping": ["117"], "complaint": ["118"]}
bot.free_extensions = lambda exts: exts
bot.llm_facts = lambda *a, **k: {"kind": "question", "summary": "проверка"}
bot.tts_stream = lambda *a, **k: iter([b"\x00\x00" * 160])
bot.knowledge = lambda t: ""
bot.inbound_finish = lambda *a: None
asked_ai = []


def ai(history, system=""):
    asked_ai.append(history[-1]["content"])
    return {"say": "Подскажите, по какому вопросу?", "end": False, "transfer": False, "to": ""}


bot.llm_turn = ai


class Writer:
    def write(self, b): pass
    async def drain(self): pass
    def close(self): pass


def task_file(cid, tried=None):
    task = {"id": 0, "inbound": True, "phone": "", "staff": STAFF, "transfer": ROUTES, "service": "shipping", "owner": {"ext": "105", "name": "Елена", "free": True}}
    texts = build(task)
    (TMP / f"{cid}.json").write_text(json.dumps({"task": task, "texts": texts}, ensure_ascii=False))
    if tried:
        bot.save_inbound_state(cid, {"tried": tried, "segments": 1})


async def plain(answers, tried=None):
    asked_ai.clear()
    c = bot.Call(asyncio.StreamReader(), Writer())
    c.id = str(uuid.uuid4())
    task_file(c.id, tried)
    left = list(answers)

    async def nothing(): await asyncio.sleep(0)

    async def speak(t):
        c.log.append({"who": "bot", "text": t, "t": 0})

    async def listen(**k):
        if left:
            return left.pop(0)
        c.closed = True
    c.pump, c.pickup, c.speak, c.listen, c.save = nothing, nothing, speak, listen, lambda o: {"outcome": o}
    await bot.Call.run(c)
    f = TMP / f"{c.id}.transfer"
    return [x["text"] for x in c.log if x.get("who") == "bot"], f.read_text() if f.exists() else "", len(asked_ai)


class FakeLive(live_mod.Live):
    """Вместо OpenAI: клиент говорит SAID, модель успевает переспросить, а на подсказку послушно обещает соединить."""
    SAID, hints = "", []

    async def start(self, hints=None):
        self.ready.set()
        self.log = [{"who": "bot", "text": "Подскажите, пожалуйста, по какому вопросу звоните?", "t": 0},
                    {"who": "client", "text": self.SAID, "t": 1}, {"who": "bot", "text": "Подскажите, по какому", "t": 2}]
        self.heard = self.t() + 0.01

    async def say_hidden(self, text):
        FakeLive.hints.append(text)
        if "просит живого человека" in text:
            self.log.append({"who": "bot", "text": " Сейчас соединю вас с " + ("Екатериной Симоновой" if "Симонова" in text else "вашим менеджером Еленой") + ", минутку.", "t": 3})

    async def tick(self):
        self.alive = self.t()
        await super().tick()

    async def feed(self, pcm): pass
    async def stop(self): pass


async def voice(said):
    FakeLive.SAID, FakeLive.hints = said, []
    cid = uuid.uuid4()
    task_file(str(cid))
    r = asyncio.StreamReader()
    r.feed_data(b"\x01\x00\x10" + cid.bytes)
    c = bot.LiveCall(r, Writer())

    async def pump(): await asyncio.sleep(0)
    c.pump, c.save = pump, lambda o: {"outcome": o}
    bot.live_for = lambda conf: FakeLive("", "", "")
    job = asyncio.create_task(c.run())
    await asyncio.wait([job], timeout=6)
    if not job.done():
        c.closed = True
        await job
    f = TMP / f"{cid}.transfer"
    return f.read_text() if f.exists() else "", sum("просит живого" in h for h in FakeLive.hints)

bad, T0 = 0, time.monotonic()


def check(name, got, want):
    global bad
    print(f"{time.monotonic() - T0:4.0f} с", "верно " if got == want else "НЕ ТАК", name, "" if got == want else f"→ {got}, нужно {want}", flush=True)
    bad += got != want


async def plain_checks():
    said, to, ai_n = await plain(["Симонова Екатерина."])
    check("запасной голос: просит Симонову — сразу к ней", (said[1:], to, ai_n), (["Сейчас соединю, минутку."], "Local/117@vb-mgr/n", 0))
    said, to, ai_n = await plain(["Срочно переключайте мне на людей"])
    check("запасной голос: злится — сразу к менеджеру", (to, ai_n), ("Local/105@vb-mgr/n", 0))
    said, to, ai_n = await plain(["Отгрузка."])
    check("запасной голос: назвал вопрос — решает модель", (to, ai_n), ("", 1))
    said, to, ai_n = await plain(["Симонова Екатерина."], tried=["117"])
    check("запасной голос: не ответила — не здоровается заново и не набирает её", (said[0].startswith("Сейчас не получилось"), to, ai_n), (True, "", 1))
    said, to, ai_n = await plain(["Симонова Екатерина."], tried=["shipping"])
    check("запасной голос: логиста уже набирали — это она же", (to, ai_n), ("", 1))


async def live_checks():
    check("живой голос: просит Симонову", await voice("Симонова Екатерина"), ("Local/117@vb-mgr/n", 1))
    check("живой голос: злится", await voice("Срочно переключайте мне на людей"), ("Local/105@vb-mgr/n", 1))
    check("живой голос: назвал вопрос — не вмешиваемся", await voice("Когда будет готов заказ"), ("", 0))


async def main():
    part = sys.argv[1] if len(sys.argv) > 1 else ""
    if part != "live":
        await plain_checks()
    if part != "plain":
        await live_checks()
    print("всё верно" if not bad else f"ошибок: {bad}", flush=True)

asyncio.run(main())
os._exit(bool(bad))
