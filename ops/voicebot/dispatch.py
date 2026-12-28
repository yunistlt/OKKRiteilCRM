"""Диспетчер голосового бота: берёт у ОКК задачу «перезвонить» и звонит.

Цикл раз в 20 с (≈3 запроса в минуту, только пока ОКК отвечает «рабочее время»):
  1. GET  {OKK}/api/telphin/voicebot/claim → задача (новый номер) + тексты Василисы из настроек.
  2. tasks/<uuid>.json → звонок через Asterisk (call file), CALL_UUID=<uuid>.
     Бот (bot.py) по UUID находит задачу, отмечает .started, в конце пишет .result.json.
  3. POST {OKK}/api/telphin/voicebot/result — итог. Не взяли трубку → no_answer.
Звонит по одному: следующий — только после итога предыдущего.

Ключ и адрес ОКК — из /root/stt/worker.env (тот же, что у воркера расшифровки).
"""
import json, os, shutil, sys, time, urllib.request, uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent / "development"))
import texts as dev_texts  # noqa: E402
import card_okk  # noqa: E402

ROOT = Path(__file__).parent
TASKS = ROOT / "tasks"
TASKS.mkdir(exist_ok=True)
SPOOL = Path("/var/spool/asterisk/outgoing")
SHARED = Path("/var/spool/voicebot")  # перевод на менеджера: <uuid>.transfer / .whisper.sln / .dial
DEV_LIMIT = ROOT / "dev-limit"  # число: сколько звонков своим клиентам осталось в пачке
POLL = 20
RING_WAIT = 45          # сколько звоним, пока не возьмут трубку
MAX_CALL = 6 * 60       # дольше бот не говорит (совпадает с BOT_CALL_MAX_MINUTES в ОКК)


def worker_env() -> dict:
    out = {}
    for line in Path(os.environ.get("WORKER_ENV", "/root/stt/worker.env")).read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


ENV = worker_env()
BASE = ENV["OKK_BASE"].rstrip("/")
HEAD = {"x-worker-token": ENV["STT_WORKER_TOKEN"], "Content-Type": "application/json"}


def okk(path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(BASE + path, headers=HEAD, method="POST" if body is not None else "GET",
                                 data=json.dumps(body, ensure_ascii=False).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def originate(dial: str, call_id: str):
    tmp = TASKS / f"{call_id}.call"
    tmp.write_text(f"Channel: PJSIP/{dial}@telphin\nMaxRetries: 0\nWaitTime: {RING_WAIT}\n"
                   f"Context: voicebot\nExtension: s\nPriority: 1\nSetvar: CALL_UUID={call_id}\n")
    shutil.chown(tmp, "asterisk", "asterisk")
    tmp.rename(SPOOL / tmp.name)  # один раздел диска — перенос атомарный


def wait_result(call_id: str, started_at: float) -> dict:
    started = TASKS / f"{call_id}.started"
    result = TASKS / f"{call_id}.result.json"
    while True:
        if result.exists():
            return json.loads(result.read_text())
        waited = time.time() - started_at
        if not started.exists() and waited > RING_WAIT + 25:
            return {"outcome": "no_answer", "seconds": 0, "facts": {}, "dialog": []}
        if waited > MAX_CALL + 60:
            return {"outcome": "failed", "seconds": 0, "facts": {}, "dialog": []}
        time.sleep(1)


def dev_left() -> int:
    """Сколько ещё звонков своим клиентам разрешено. Пачку задаёт человек; кончилась — таких звонков нет."""
    try:
        return int(DEV_LIMIT.read_text())
    except (OSError, ValueError):
        return 0


def inbound_now() -> bool:
    """Василиса говорит с тем, кто позвонил сам (метка от inbound.py, бот снимает её после итога). Метке больше 15 минут — забытая."""
    now = time.time()
    return any(now - f.stat().st_mtime < 15 * 60 for f in TASKS.glob("*.inbound"))


def one_round() -> bool:
    if inbound_now():  # входящий важнее: исходящие ждут, пока он идёт
        okk("/api/telphin/voicebot/claim?seen=1")  # отметиться, что сервер на связи, задачу не брать
        return False
    left = dev_left()
    claim = okk("/api/telphin/voicebot/claim?orders=1" + ("&dev=1" if left > 0 else ""))
    task = claim.get("task")
    if not task:
        return False
    order = task.get("kind") == "order"  # заказ из «Моего дня»: тексты готовит ОКК, пачку своих клиентов не тратит
    dev = not order and bool((claim.get("texts") or {}).get("facts"))  # свой клиент, а не пропущенный
    if order and not (ROOT / "openai.key").exists():
        claim["texts"].pop("live", None)  # живой голос не подключён — говорит обычный
    if dev:
        DEV_LIMIT.write_text(str(left - 1))
        # Шпаргалку собирает ОКК (22.12.2026); файл карточек — запасной, пока ОКК её не присылает.
        card = card_okk.card_from_okk(task.get("card"), task.get("colleague")) or dev_texts.card_for(task["dial"])
        if not card:  # без карточки Василиса не знает, с кем говорит, — не звоним
            print("нет карточки клиента, не звоню:", task["id"], flush=True)
            okk("/api/telphin/voicebot/result", {"taskId": task["id"], "outcome": "failed", "seconds": 0, "facts": {}, "dialog": []})
            return True
        if task.get("colleague"):  # менеджер, который вёл клиента, — из ОКК, свежее карточки
            card = {**card, "colleague": task["colleague"]}
        claim["texts"] = dev_texts.build(card)
        if (ROOT / "openai.key").exists():  # живой голос подключён; не ответит — бот скажет обычным
            claim["texts"]["live"] = dev_texts.build_live(card, task.get("staff") or [])
    call_id = str(uuid.uuid4())
    (TASKS / f"{call_id}.json").write_text(json.dumps({"task": task, "texts": claim.get("texts") or {}}, ensure_ascii=False))
    t0 = time.time()
    originate(task["dial"], call_id)
    print("звоню по задаче", task["id"], flush=True)
    res = wait_result(call_id, t0)
    outcome = res.get("outcome") or "failed"
    facts = {k: str(v) for k, v in (res.get("facts") or {}).items() if v}
    if dev:
        facts = dev_texts.for_okk(facts, card)
    answered_by = ""
    if res.get("transfer"):  # бот соединяет с менеджером — ждём, чем кончился набор
        dial = SHARED / f"{call_id}.dial"
        for _ in range(100):  # человек 25 с, фраза, потом менеджеры 25 с
            if dial.exists():
                break
            time.sleep(1)
        status = dial.read_text().strip() if dial.exists() else ""
        peer = SHARED / f"{call_id}.peer"
        if status == "ANSWER":
            outcome = "transferred"
            # кто взял трубку — ему ОКК отдаёт заявку
            answered_by = peer.read_text().strip() if peer.exists() else ""
        else:
            facts["transfer"] = "менеджер не взял трубку"
        for f in SHARED.glob(f"{call_id}.*"):
            f.unlink(missing_ok=True)
    body = {
        "taskId": task["id"],
        "outcome": outcome,
        "seconds": float(res.get("seconds") or 0),
        "facts": facts,
        "dialog": [d for d in res.get("dialog") or [] if d.get("who") in ("bot", "client") and d.get("text")],
    }
    usage = next((d for d in res.get("dialog") or [] if d.get("who") == "usage"), None)
    if usage and (usage.get("v") or {}).get("seconds") is not None:  # говорил GPT — ОКК посчитает стоимость
        body["gpt"] = {"model": usage.get("model") or "gpt-live-1.1", "seconds": float(usage["v"]["seconds"])}
    if answered_by:
        body["answeredBy"] = answered_by
    for attempt in range(5):
        try:
            print("итог", task["id"], body["outcome"], okk("/api/telphin/voicebot/result", body), flush=True)
            break
        except Exception as e:  # noqa: BLE001
            print("итог не ушёл, повтор:", e, flush=True)
            time.sleep(10 * (attempt + 1))
    return True


def main():
    print("диспетчер запущен:", BASE, flush=True)
    while True:
        try:
            if one_round():
                continue  # сразу следующий — вдруг ещё есть
        except Exception as e:  # noqa: BLE001
            print("ошибка:", e, flush=True)
        time.sleep(POLL)


if __name__ == "__main__":
    main()
