"""Правила живого разговора без OpenAI и без звонков: отказ, меню компании, робот-помощник. Фразы — из звонков 21–23.12.2026.
Запуск: venv/bin/python development/test_live_rules.py"""
import asyncio, base64, json, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from live import DEAD, Live, goes_on, in_menu, looped, promise, refusal  # noqa: E402

HI = ("bot", "Сергей, это Василиса. Мы с вами как-то работали, помните?")
ASK = ("bot", "Подскажите, что можем для вас произвести? Будет закупка в новом году?")
WHAT = ("bot", "А чем вы сами занимаетесь, что производите?")


def log(*xs):
    return [{"who": w, "text": t, "t": 0} for w, t in xs]


REFUSAL = [
    ("первое мягкое «нет» — ещё один вопрос можно", log(HI, ("client", "Да"), ASK, ("client", "Нет, пока всего хватает")), ""),
    ("второе «нет»", log(HI, ("client", "Да"), ASK, ("client", "Нет, всего хватает"), WHAT, ("client", "Стройматериалами, больше ничего не нужно")), "no"),
    ("«ничего, занимаемся продажей» — это не отказ", log(HI, ("client", "Да"), ASK, ("client", "Нет, хватает"), WHAT, ("client", "Ничего, занимаемся продажей")), ""),
    ("сам обратится", log(HI, ("client", "Да"), ASK, ("client", "Пока ничего"), ("bot", "Ага."), ("client", "Как нужно будет, я перенаберу")), "no"),
    ("не-не-не", log(HI, ASK, ("client", "Не-не-не, я брал для себя, спасибо")), "no"),
    ("больше не планируется", log(HI, ("client", "Помню, но пока не актуально, больше не планируется закупок")), "no"),
    ("некогда", log(HI, ("client", "Да"), ASK, ("client", "Мне некогда")), "hurry"),
    ("просит не звонить — своё правило", log(HI, ASK, ("client", "Нет, и больше не звоните")), ""),
    ("нужно", log(HI, ("client", "Да"), ASK, ("client", "Да, нужны два шкафа")), ""),
    ("не помнит — не отказ", log(HI, ("client", "Нет, не помню")), ""),
    ("каталог уже предложила", log(HI, ASK, ("client", "Нет, не нужно, спасибо"), ("bot", "Можно прислать каталог?"), ("client", "Нет")), ""),
]
MENU = [("Здравствуйте. Вы позвонили в компанию «Кин 52». Наберите добавочный номер сотрудника или дождитесь ответа. Все разговоры записываются", True),
        ("Оставайтесь на линии", True), ("Оставайтесь на линии Алло, слушаю", False), ("Алло", False), ("Компания МК-Электро, добрый день", False)]
ROBOT = [("Я виртуальный помощник абонента. Продиктуйте суть вашего сообщения", True), ("Я виртуальный голосовой помощник абонента", True),
         ("Абонент сейчас не может", True), ("Оставайтесь на линии", False), ("Вы голосовой помощник?", False),
         ("Привет! Я Мия, голосовой ассистент", True), ("На ваш звонок сейчас не могут ответить. Вам перезвонить?", True), ("Вы голосовой ассистент?", False),
         ("Я думаю, голосовой ассистент", False), ("Я сейчас разговариваю, перезвоните", False),
         ("Номер, на который вы позвонили, используется для оказания услуг в технологических целях", True), ("Давайте я запишу и передам", False)]


# Обещание соединить: (название, журнал, обещала ли, говорит ли дальше о другом)
B, C = "bot", "client"
PROMISE = [
    ("обычное", log((B, "Сейчас соединю вас с менеджером, минутку.")), True, False),
    ("22.12: клиент вставил имя", log((C, "Нам нужна Матвеева"), (B, "Сейчас"), (C, "Евгения"), (B, "соединю вас с Евгенией Матве евой")), True, False),
    ("23.12: клиент вставил «угу»", log((B, "Сейчас соединю вас с менеджером."), (C, ". Угу"), (B, "Минутку.")), True, False),
    ("24.12 Юлиан: пообещала и говорит дальше", log((B, "Да, конечно. Сейчас соединю вас с Евгенией Матвеевой. Она с вами")), True, True),
    ("распознанное «Минут ку»", log((B, "Сейчас соединю вас с Еленой Парфёновой. Минут ку")), True, False),
    ("вопрос — не обещание", log((B, "Соединю вас с Еленой?")), False, False),
    ("если — не обещание", log((B, "Если хотите, соединю вас с Еленой.")), False, False),
    ("«соединить не получилось»", log((B, "Сейчас не получилось соединить, чем могу помочь сама?")), False, False),
    ("клиент остановил", log((B, "Сейчас соединю вас с Ириной, минутку."), (C, "Нет, подождите"), (B, "Да, слушаю")), False, False),
    ("после неудачи прежнее не в счёт", log((B, "Сейчас соединю вас с Ириной."), ("note", "соединить не вышло"), (B, "Она занята")), False, False),
]


Q = "Подскажите, что можем для вас произвести? Будет закупка в новом году, может, к весне?"
AD = "Недавно читала о сервисах которые помогают преподавателям составлять учебные планы."
LOOP = [
    ("28.12 «Мия»: один вопрос три раза", log((B, Q), (C, "Как приятно"), (B, "Ольга, " + Q), (C, "И вас с праздником"), (B, "Поняла вас. " + Q)), True),
    ("переспросила один раз", log((B, Q), (C, "Что-что?"), (B, Q)), False),
    ("запись по кругу", log((C, AD + " " + AD)), True),
    ("очередь повторяет своё — ждём человека", log((C, "Оставайтесь на линии. " + AD + " " + AD)), False),
    ("человек повторил коротко", log((C, "Нет, не нужно. Нет, не нужно.")), False),
]


async def julian():
    """Звонок 24.12.2026 через настоящий разбор событий: после обещания речь обрывается, отправляем на соединение."""
    b = Live("", "", "")
    sound = base64.b64encode(b"\xd5" * 160 * 5).decode()
    words = ["Да, конечно. ", "Сейчас соединю вас ", "с Евгенией Матвеевой.", " Она с вами", " обязательно свяжется", " по готовности."]

    async def ws():
        for w in words:
            yield json.dumps({"type": "session.output_audio.delta", "delta": sound})
            yield json.dumps({"type": "session.output_transcript.delta", "delta": w})
    b.log = log((C, "соединить с Матвеевой Евгенией"))
    b.t = lambda: 100.0
    await b.read(ws())
    b.alive = b.spoke = b.heard = 100.0
    heard = len(b.out) // 320
    await b.tick()
    early = b.outcome
    b.out.clear()
    await b.tick()
    got = (heard, early, b.outcome, b.transfer, b.log[-1]["text"].endswith("Она с вами"))
    b.back()
    return got, (b.hold, b.outcome, promise(b.log[b.cut:]))


async def ticks(client: str, quiet: float, outgoing: bool = True):
    """Один шаг разговора: клиент сказал client и молчит quiet секунд."""
    b = Live("", "", "", first=outgoing)
    said = []

    async def hint(t):
        said.append(t)
    b.say_hidden, b.t = hint, lambda: 100.0
    b.alive, b.heard, b.spoke, b.voiced = 100.0, 100.0 - quiet, 1.0, 1.0
    b.log = log(("client", client))
    await b.tick()
    await b.tick()
    return b.outcome, said


bad = 0


def check(name, got, want):
    global bad
    if got != want:
        bad += 1
        print("НЕ ТАК:", name, "→", got, "нужно", want)


for name, l, want in REFUSAL:
    check(name, refusal(l), want)
for t, want in MENU:
    check(t, in_menu(t), want)
for t, want in ROBOT:
    check(t, bool(DEAD.search(t)), want)
for name, l, want in LOOP:
    check(name, bool(looped(l)), want)
for name, l, want, more in PROMISE:
    check(name, (bool(promise(l)), goes_on(promise(l))), (want, more))
got, after = asyncio.run(julian())
check("Юлиан: договорила обещание и соединяет", got, (20, "", "done", True, True))
check("соединить не вышло — разговор идёт дальше", after, (False, "", ""))
o, said = asyncio.run(ticks("Оставайтесь на линии", 10))
check("меню: ждёт, подсказка одна — молчать", (o, len(said), "автомат" in said[0]), ("", 1, True))
check("меню: минута тишины — отбой", asyncio.run(ticks("Оставайтесь на линии", 61))[0], "no_answer")
o, said = asyncio.run(ticks("Алло", 10))
check("человек ответил, она молчит — подтолкнуть", (o, len(said), "Продолжи" in said[0]), ("", 1, True))
check("робот — сразу отбой", asyncio.run(ticks("Я виртуальный помощник абонента", 1))[0], "no_answer")
b = Live("", "", "", first=True)
b.log = log((C, "Нужен шкаф"), (B, "Сейчас соединю вас с менеджером."))
b.say_hidden = lambda _t: asyncio.sleep(0)
asyncio.run(b.no_managers())
check("свободных нет — помечено для менеджера", (b.busy, b.transfer), (True, False))
check("входящий: правило меню не действует", asyncio.run(ticks("Оставайтесь на линии", 26, outgoing=False))[0] in ("", "silent"), True)
print("верно" if not bad else f"ошибок: {bad}")
raise SystemExit(bool(bad))
