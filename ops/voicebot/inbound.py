"""Входящий звонок на добавочный Василисы (владелец 21.12.2026): готовит задачу, пока у клиента идут гудки.

Asterisk работает не от root и в каталог бота не пишет, поэтому ([voicebot-in] в extensions.conf):
  1. кладёт /var/spool/voicebot/<uuid>.in с номером звонящего и ждёт <uuid>.ready (не дольше 5 с, voicebot-inbound-wait);
  2. bot.py (inbound_watcher) видит .in и зовёт prepare() отсюда:
     POST {OKK}/api/telphin/voicebot/inbound — кто звонит: хозяин клиента и свободен ли он, рекламация / производство,
     сотрудники с добавочными. ОКК отмечает звонок событием, его id — номер задачи для итога;
  3. tasks/<uuid>.json — задача и тексты разговора, tasks/<uuid>.inbound — метка «идёт входящий»: диспетчер на это
     время не начинает исходящих. Потом .ready — Asterisk снимает трубку.
ОКК не ответил за 4 с — задача без сведений о клиенте: Василиса всё равно отвечает, итог тогда никуда не уйдёт.
Проверка руками: python inbound.py <uuid> <номер>.
"""
import json, os, sys, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).parent
TASKS = ROOT / "tasks"
PROMPT = ROOT / "inbound_prompt.txt"

FACTS = """Ниже разговор голосового помощника завода с человеком, который сам позвонил на завод.
Определи, что ему было нужно, и выпиши, что он сообщил. Ничего не додумывай: чего не было — пустая строка.
kind: "client" — нужна продукция завода: купить, заказать, узнать цену, подобрать, получить предложение;
"question" — вопрос по своему заказу, документы, счёт, оплата, сроки, доставка, рекламация, просил конкретного человека;
"spam" — сам, своими словами, что-то нам предлагает, реклама, опрос; "wrong" — ошибся номером;
"unknown" — понять не удалось (молчание, автоответчик, бросил трубку сразу).
Ответ строго JSON:
{"kind": "client", "product": "что за изделие и для чего", "details": "размеры, модель, количество, город доставки — что сказал",
 "callback": "когда и на какой номер перезвонить, если сказал", "name": "как обращаться", "company": "компания", "email": "почта",
 "summary": "суть для менеджера одной-двумя фразами; вопрос, на который помощник обещал уточнить ответ, — дословно"}"""

# Запасной разговор обычным голосом (Яндекс), если живой голос GPT не подключился.
PLAIN = """Ты Василиса, голосовой помощник завода ЗМК. Человек сам позвонил на завод, ты взяла трубку.
Говори коротко и тепло, одна фраза, максимум две. Цены, сроки и наличие не называй — их скажет менеджер.
- Нужна продукция, хочет купить или узнать цену → спроси, что за изделие и как к нему обращаться, потом:
  «Записала, передаю менеджеру, он вам перезвонит. Всего доброго!» — end=true.
- Вопрос по заказу, сроки, отгрузка → «Сейчас соединю с логистом, минутку.» — end=true, transfer=true, to="shipping".
- Рекламация, брак → «Сейчас соединю со специалистом по рекламациям, минутку.» — end=true, transfer=true, to="complaint".
- Просит менеджера или живого человека → «Сейчас соединю с менеджером, минутку.» — end=true, transfer=true, to="sales".
- Сам что-то предлагает, реклама → «Такие предложения мы смотрим только письменно — пришлите на почту с сайта. Всего доброго!» — end=true.
- Ошибся номером → извинись и попрощайся, end=true.
Отвечай строго JSON: {"say": "что сказать вслух", "end": false, "transfer": false, "to": ""}"""

SERVICE_NAME = {"complaint": "со специалистом по рекламациям", "shipping": "с логистом"}
SPECIALIST = {"complaint": "специалист по рекламациям", "shipping": "логист"}


def away(task: dict) -> dict:
    """Специалисты, с которыми сейчас не соединяем (не рабочее время или на другой линии): вид → имя."""
    return {k: v.get("name") or "" for k, v in (task.get("specialists") or {}).items() if k in SPECIALIST and v.get("available") is False}


def worker_env() -> dict:
    out = {}
    try:
        for line in Path(os.environ.get("WORKER_ENV", "/root/stt/worker.env")).read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def ask_okk(caller: str, call_id: str) -> dict:
    env = worker_env()
    req = urllib.request.Request(env["OKK_BASE"].rstrip("/") + "/api/telphin/voicebot/inbound",
                                 data=json.dumps({"caller": caller, "callId": call_id}).encode(),
                                 headers={"x-worker-token": env["STT_WORKER_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=4) as r:
        return json.loads(r.read()).get("task") or {}


def build(task: dict) -> dict:
    """Тексты разговора: кто звонит, первая фраза и куда соединять."""
    owner, service = task.get("owner") or {}, task.get("service")
    hello = "Здравствуйте, компания ЗМК, меня зовут Василиса."
    absent = away(task)
    if service in absent:
        name = absent[service]
        who = "наш клиент, у него заказ " + ("в рекламации." if service == "complaint" else "в производстве или доставке.")
        first = (f"«{hello} {f'{name}, наш {SPECIALIST[service]},' if name else f'Наш {SPECIALIST[service]}'} сейчас не на линии. "
                 "Подскажите, какой у вас вопрос? Я передам, и вам перезвонят.» — и слушай.")
    elif service in SERVICE_NAME:
        who = "наш клиент, у него заказ " + ("в рекламации." if service == "complaint" else "в производстве или доставке.")
        first = f"«{hello} Сейчас соединю вас {SERVICE_NAME[service]}, минутку.» — и замолчи."
    elif owner and owner.get("free"):
        who = f"наш клиент, его менеджер — {owner['name']}."
        first = (f"«{hello} Сейчас соединю вас с вашим менеджером …» — имя {owner['name']} в творительном падеже, "
                 "«минутку» — и замолчи. Ни о чём не спрашивай: клиента ждёт его менеджер.")
    elif owner:
        who = f"наш клиент, его менеджер — {owner['name']}, но сейчас он на другой линии."
        first = f"«{hello} {owner['name']} сейчас на другой линии. Подскажите, чем могу помочь?» — и слушай."
    elif task.get("known"):
        who = "человек уже обращался к нам раньше, но кто его менеджер, неизвестно."
        first = f"«{hello} Слушаю вас.» — и слушай."
    else:
        who = "новый номер, раньше к нам не обращались."
        first = f"«{hello} Слушаю вас.» — и слушай."
    if owner:
        rule = (f"СВОЙ МЕНЕДЖЕР\nУ клиента есть свой менеджер — {owner['name']}. Клиент просит менеджера — соединяй с ним: «Сейчас соединю вас "
                "с вашим менеджером …». Подсказали, что он не ответил, — больше с ним не соединяй: помоги сама и передай заявку ему.")
    else:
        rule = ("МЕНЕДЖЕР\nСам просит менеджера, живого человека — «Сейчас соединю вас с менеджером, минутку.» "
                "Сама соединять с менеджером не предлагай: собери заявку, менеджер перезвонит.")
    if absent:
        rule += ("\n\nСЕЙЧАС НЕ НА ЛИНИИ\n" + "; ".join(f"{SPECIALIST[k]}{f' ({n})' if n else ''}" for k, n in absent.items()) +
                 ".\nС ними не соединяй, даже если вопрос к ним или их просят по имени. Скажи, что человек сейчас не на линии, и по одному вопросу "
                 "узнай: что передать (вопрос дословно), номер заказа или компанию, как обращаться, на этот ли номер перезвонить. "
                 "Потом: «Записала, передам, вам перезвонят» — и попрощайся.")
    staff = task.get("staff") or []
    if staff:
        rule += ("\n\nКТО У НАС РАБОТАЕТ\n" + "; ".join(f"{m['name']} {m.get('surname') or ''}".strip() + f", добавочный {m['ext']}" for m in staff) +
                 ".\nПросят кого-то из них — по имени, фамилии, короткому имени (Катя — это Екатерина) или по добавочному — скажи "
                 "«Сейчас соединю вас с …» и назови полное имя. Такого человека нет — предложи помочь сама. Список сама не перечисляй.")
    prompt = PROMPT.read_text().replace("{who}", who).replace("{first}", first).replace("{transfer_rule}", rule)
    hint = f"Трубку уже сняли: человек сам позвонил нам на завод и ждёт. Сразу, без паузы, скажи первую фразу: {first}"
    lead = ("Звонок вашего клиента" if owner else "Входящий звонок") + ", приняла Василиса"
    # Запасной голос: те же правила — кого нет на линии, с тем не соединяем, а узнаём вопрос.
    greeting, plain = f"{hello} Слушаю вас.", PLAIN
    if absent:
        plain += ("\nСЕЙЧАС НЕ НА ЛИНИИ: " + ", ".join(SPECIALIST[k] for k in absent) + ". С ними не соединяй. Узнай по одному вопросу: что передать, "
                  "как обращаться, на этот ли номер перезвонить. Потом: «Записала, передам, вам перезвонят. Всего доброго!» — end=true, transfer=false.")
    if service in absent:
        greeting = first.split("«", 1)[1].split("»", 1)[0]
    return {"live": {"prompt": prompt, "opening": hint, "start_after": 0.3}, "facts": FACTS, "lead": lead,
            "greeting": greeting, "prompt": plain}


def prepare(call_id: str, caller: str):
    t0 = time.time()
    try:
        task = ask_okk(caller, call_id) if caller else {}
    except Exception as e:  # noqa: BLE001
        print("ОКК не ответил:", e, file=sys.stderr)
        task = {}
    task = {**task, "inbound": True, "phone": caller}
    texts = build(task)
    TASKS.mkdir(exist_ok=True)
    (TASKS / f"{call_id}.inbound").write_text(caller)
    tmp = TASKS / f"{call_id}.json.tmp"
    tmp.write_text(json.dumps({"task": task, "texts": texts}, ensure_ascii=False))
    tmp.rename(TASKS / f"{call_id}.json")
    print(f"входящий {caller}: задача {task.get('id')}, {time.time() - t0:.1f} с", flush=True)


if __name__ == "__main__":
    prepare(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
