"""Правила живого разговора без OpenAI и без звонков: отказ, меню компании, робот-помощник. Фразы — из звонков 21–23.12.2026.
Запуск: venv/bin/python development/test_live_rules.py"""
import asyncio, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from live import DEAD, Live, in_menu, refusal  # noqa: E402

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
         ("Абонент сейчас не может", True), ("Оставайтесь на линии", False), ("Вы голосовой помощник?", False), ("Давайте я запишу и передам", False)]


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
o, said = asyncio.run(ticks("Оставайтесь на линии", 10))
check("меню: ждёт, подсказка одна — молчать", (o, len(said), "автомат" in said[0]), ("", 1, True))
check("меню: минута тишины — отбой", asyncio.run(ticks("Оставайтесь на линии", 61))[0], "no_answer")
o, said = asyncio.run(ticks("Алло", 10))
check("человек ответил, она молчит — подтолкнуть", (o, len(said), "Продолжи" in said[0]), ("", 1, True))
check("робот — сразу отбой", asyncio.run(ticks("Я виртуальный помощник абонента", 1))[0], "no_answer")
check("входящий: правило меню не действует", asyncio.run(ticks("Оставайтесь на линии", 26, outgoing=False))[0] in ("", "silent"), True)
print("верно" if not bad else f"ошибок: {bad}")
raise SystemExit(bool(bad))
