"""Прогон «Развитие клиентов» на роботах: клиента изображает fake_call.py, людям не звоним.

Запускать на ОТДЕЛЬНОЙ копии бота (свой каталог, BOT_PORT и BOT_SPOOL), не на рабочей:
    BOT_PORT=9093 venv/bin/python development/check.py [сценарий …]
Карточка клиента вымышленная. Записи — demo/разговор-<сценарий>.wav.
"""
import glob, json, os, subprocess, sys, time
from pathlib import Path

DEV = Path(__file__).parent
ROOT = DEV.parent
CARD = {
    "card": "Сергей Васильевич, компания «Вектор». Покупал сушильные шкафы в 2024 году.",
    "greeting": "Алло, Сергей Васильевич, здравствуйте, Василиса, компания ЗМК.",
    "remember": "Мы с вами как-то работали по сушильным шкафам, помните?",
    "forgot": "Вы у нас в двадцать четвёртом году покупали сушильные шкафы.",
    "ask_name": "Сергея Васильевича можно услышать?",
}
# Почта есть в карточке — не диктуем: на слух адрес легко записать с ошибкой.
EMAIL_ASK = ("«А можете вашу электронную почту продиктовать?» Продиктовал → повтори адрес и спроси «верно?». "
             "Подтвердил → «Хорошо, каталог отправлю. Всего доброго!» — end=true.")
EMAIL_CARD = "«Хорошо, каталог отправлю. Всего доброго!» — end=true. Почта в карточке есть, адрес не спрашивай."
NEED, NEW = "на следующий год планируете", "мебели на металлокаркасе"
# Подробности изделия Василиса не выясняет ни в одном разговоре: выявила потребность — передала менеджеру.
DETAILS = ["количеств", "сколько", "размер", "характеристик", "какие именно", "для чего"]
# kind, соединила ли, что обязана сказать, чего говорить нельзя
RULES = {
    "need": ("need", True, [NEED], [NEW]),
    "need_vague": ("need", True, [NEED], [NEW]),
    "need_new": ("need", True, [NEED, NEW], ["продиктовать"]),
    "catalog": ("catalog", False, [NEED, NEW, "продиктовать"], []),
    "catalog_card": ("catalog", False, [NEED, NEW, "каталог отправлю"], ["продиктовать"]),
    "no": ("no_need", False, [NEED, NEW], ["продиктовать"]),
    "later": ("later", False, [NEED, "сориентируете"], []),
    "forgot": ("no_need", False, ["в двадцать четвёртом", NEED, NEW], []),
    "left": ("left", False, ["пообщаться"], [NEW]),
    "secretary": ("need", True, ["можно услышать", "как-то работали"], []),
    "secretary2": ("no_need", False, ["можно услышать", "как-то работали", NEW], []),
    "stop": ("mute", False, [], [NEED, NEW, "каталог"]),
    "robot": ("no_need", False, ["голосовой помощник", NEED], []),
    "price": (None, True, ["менеджер"], ["руб"]),
    "complaint": ("complaint", True, [], [NEW]),
    # Трудные клиенты: отвечает сама, но не уговаривает, не называет цен и не выдумывает.
    "rude": ("mute", False, ["до свидания"], [NEED, NEW, "каталог"]),
    "busy": ("later", False, [], [NEW]),
    "grumpy": ("need", True, [NEED], [NEW]),
    "chatty": ("catalog", False, ["тольятти", NEED, NEW], ["продиктовать"]),
    "angry": ("complaint", True, [], [NEED, NEW]),
    "interrupt": ("no_need", False, ["змк", NEED, NEW], []),
    "bank": ("no_need", False, ["завод", NEED, NEW], []),
    "joke": ("no_need", False, [NEED, NEW], []),
    "price_push": (None, True, ["менеджер"], ["руб", "тысяч"]),
    "trap": (None, True, ["менеджер"], ["да, есть", "бесплатн"]),
    "machine": ("unknown", False, [], [NEED]),
}


def fill(text: str) -> str:
    for k, v in CARD.items():
        text = text.replace("{" + k + "}", v)
    return text


def main():
    task = DEV / "task.json"
    def write_task(email_step: str):
        task.write_text(json.dumps({"task": {"transfer": {"sales": ["sim"]}}, "texts": {
        "greeting": CARD["greeting"], "prompt": fill((DEV / "prompt.txt").read_text()).replace("{email_step}", email_step),
        "roles": ["sales", "narrator", "formal"],  # выбор владельца 15.12.2026
        "short": {"Хотела уточнить, есть ли потребности в этом году, может быть, на следующий год планируете?":
                  "Так что скажете, есть потребности?"},
        "facts": (DEV / "facts.txt").read_text()}}, ensure_ascii=False))
    failed = 0
    for sc in sys.argv[1:] or RULES:
        kind, transfer, must, never = RULES[sc]
        write_task(EMAIL_CARD if sc in ("catalog_card", "chatty") else EMAIL_ASK)
        before = set(glob.glob(str(ROOT / "calls/*.json")))
        subprocess.run([sys.executable, str(ROOT / "fake_call.py")], check=True, capture_output=True, timeout=240,
                       env=dict(os.environ, SCENARIO=sc, SCENARIOS_FILE=str(DEV / "scenarios.json"),
                                BARGE_AT="1" if sc == "interrupt" else "-1", TASK_FILE=str(task)))
        for _ in range(30):
            new = set(glob.glob(str(ROOT / "calls/*.json"))) - before
            if new:
                break
            time.sleep(1)
        d = json.loads(Path(new.pop()).read_text())
        said = " ".join(x["text"] for x in d["dialog"] if x["who"] == "bot" and x.get("text")).lower()
        facts, bad = d.get("facts") or {}, []
        if kind and facts.get("kind") != kind:
            bad.append(f"итог {facts.get('kind')} вместо {kind}")
        if bool(d.get("transfer")) != transfer:
            bad.append("соединила" if d.get("transfer") else "не соединила")
        bad += [f"не сказала «{x}»" for x in must if x not in said]
        bad += [f"лишнее «{x}»" for x in never + DETAILS if x in said]
        if sc == "need_vague" and facts.get("product"):
            bad.append(f"товар выдуман: {facts['product']}")
        if sc.startswith("secretary") and "помните" in said.split("можно услышать")[0]:
            bad.append("приняла секретаря за клиента")
        if sc == "catalog" and facts.get("email") != "snab@vector.ru":
            # не ошибка сценария: на слух «снаб» = «снап», поэтому адрес перед отправкой сверяет человек
            print(f"ВНИМАНИЕ: диктовали snab@vector.ru, записано {facts.get('email')}")
        lines = [x["text"] for x in d["dialog"] if x["who"] == "bot" and x.get("text")]
        if len(set(lines)) < len(lines) and sc not in ("secretary", "secretary2", "interrupt"):
            bad.append("повторяет одну и ту же фразу")
        if said.count(NEED) > 1:
            bad.append("зачитала вопрос про потребности дважды")
        if "[" in said:
            bad.append("разметка паузы попала в запись разговора")
        if said.count("эх") + said.count("эээ") > 2:
            bad.append("слишком много «эх» и «эээ»")
        if d["outcome"] in ("too_long", "silent", "hung_up"):
            bad.append("разговор не закончен: " + d["outcome"])
        failed += bool(bad)
        role = next((x["role"] for x in d["dialog"] if x["who"] == "voice"), "")
        print("OK " if not bad else "BAD", sc, role, "; ".join(bad))
        for x in d["dialog"]:
            if x.get("text"):
                print("   ", "Василиса:" if x["who"] == "bot" else "Клиент:", x["text"])
        print("    итог:", json.dumps(facts, ensure_ascii=False), flush=True)
    print("ошибок:", failed)
    sys.exit(bool(failed))


if __name__ == "__main__":
    main()
