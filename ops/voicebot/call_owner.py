"""Пробный звонок живым голосом на один номер — владельцу, с вымышленной карточкой. В ОКК ничего не пишет.

    venv/bin/python call_owner.py 79XXXXXXXXX "Андрей" "Андрея"
Менеджеров не зовёт: на «нужно» Василиса скажет, что менеджер перезвонит сам.
"""
import json, re, sys, time, uuid

import dispatch
from dispatch import TASKS, dev_texts

dial = re.sub(r"\D", "", sys.argv[1])
if not re.fullmatch(r"[1-9]\d{9,14}", dial):
    sys.exit("номер — с кодом страны, без плюса и восьмёрки")
name, accusative = sys.argv[2], sys.argv[3]
card = {"who": f"{name}, компания «Вектор». Покупал сушильные шкафы в 2024 году.", "call": name, "accusative": accusative,
        "took": "сушильным шкафам", "forgot": "Вы у нас в двадцать четвёртом году покупали сушильные шкафы.", "email": True}
call_id = str(uuid.uuid4())
(TASKS / f"{call_id}.json").write_text(json.dumps(
    {"task": {"transfer": {}}, "texts": {**dev_texts.build(card), "live": dev_texts.build_live(card)}}, ensure_ascii=False))
t0 = time.time()
dispatch.originate(dial, call_id)
res = dispatch.wait_result(call_id, t0)
print(res.get("outcome"), res.get("seconds"), json.dumps(res.get("facts"), ensure_ascii=False))
for x in res.get("dialog") or []:
    if x.get("text"):
        print(" ", x.get("t"), "Василиса:" if x["who"] == "bot" else "Клиент:", x["text"])
