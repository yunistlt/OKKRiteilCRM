"""С чего Василиса начинает входящий: тексты без звонков и без OpenAI. Запуск: venv/bin/python development/test_inbound_rules.py"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from inbound import build  # noqa: E402

STAFF = [{"ext": "119", "name": "Евгения", "surname": "Матвеева"}, {"ext": "117", "name": "Екатерина", "surname": "Симонова"}]
OWNER = {"id": 98, "ext": "119", "name": "Евгения", "free": True}
ASK = "по какому вопросу звоните"
AWAY = {"shipping": {"ext": "117", "name": "Екатерина", "available": False}}
CASES = [  # название, задача, что должно быть в первой фразе, чего быть не должно
    ("в производстве, менеджер известен", {"service": "shipping", "owner": OWNER, "staff": STAFF}, ASK, "соединю"),
    ("в производстве, менеджер неизвестен", {"service": "shipping", "staff": STAFF}, ASK, "соединю"),
    ("рекламация", {"service": "complaint", "owner": OWNER, "staff": STAFF}, ASK, "соединю"),
    ("логист не на линии", {"service": "shipping", "owner": OWNER, "specialists": AWAY}, "какой у вас вопрос", "соединю"),
    ("своя сделка, менеджер свободен — как раньше", {"owner": OWNER, "known": True}, "соединю вас с вашим менеджером", ASK),
    ("новый номер — как раньше", {}, "Слушаю вас", "соединю"),
]
bad = 0
for name, task, want, no in CASES:
    t = build(task)
    hint, prompt = t["live"]["opening"], t["live"]["prompt"]
    ok = want in hint and no not in hint and "{" not in prompt and "Не спрашивай, по какому вопросу" in prompt
    ok = ok and ("КУДА СОЕДИНЯТЬ" in prompt) == bool(task.get("service") and task.get("owner"))
    ok = ok and (not task.get("service") or "вопрос" in t["greeting"])
    if not ok:
        bad += 1
        print("НЕ ТАК:", name, "|", hint, "|", t["greeting"])
print("верно" if not bad else f"ошибок: {bad}")
raise SystemExit(bool(bad))
