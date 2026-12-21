"""Учебный звонок менеджера развития: браузер ↔ ИИ-клиент на живом голосе (движок Василисы, live.py).

Роль обратная: звонит человек, отвечает модель. Телефонии здесь нет вовсе — только микрофон и динамик браузера.
  1. Браузер открывает wss://…/trainer-voice и первым сообщением шлёт пропуск, выданный ОКК.
  2. Пропуск подписан общим ключом и живёт две минуты. Роль клиента берём у ОКК сами: в браузер она не уходит.
  3. Звук в обе стороны — 16 бит, 8 кГц, кадры 20 мс. В конце разговор уходит в ОКК, там его оценивает ИИ-РОП.

Ключ и адрес ОКК — /root/stt/worker.env, ключ OpenAI — openai.key рядом (как у bot.py).
"""
from __future__ import annotations
import asyncio, hashlib, hmac, json, os, time, urllib.request
from pathlib import Path

import websockets

from live import BYE, FRAME, SILENCE, Live

ROOT = Path(__file__).parent
PORT = int(os.environ.get("TRAINER_PORT", "9095"))
ORIGINS = os.environ.get("TRAINER_ORIGINS", "https://okk.zmksoft.com").split(",")
AT_ONCE = int(os.environ.get("TRAINER_AT_ONCE", "2"))  # каждый звонок платный, процессор делим с расшифровкой
# Порт виден из интернета, а звонить сюда может только прокси ОКК (и проверка на самом сервере).
PEERS = os.environ.get("TRAINER_PEERS", "201.24.121.53,5.42.111.117,127.0.0.1").split(",")
MAX_SECONDS = 6 * 60
VOICE = os.environ.get("TRAINER_VOICE", "cinder")


def worker_env() -> dict:
    out = {}
    for line in Path(os.environ.get("WORKER_ENV", "/root/stt/worker.env")).read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


ENV = worker_env()
BASE, TOKEN = ENV["OKK_BASE"].rstrip("/"), ENV["STT_WORKER_TOKEN"]


def okk(path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(BASE + path, headers={"x-worker-token": TOKEN, "Content-Type": "application/json"},
                                 method="POST" if body is not None else "GET",
                                 data=json.dumps(body, ensure_ascii=False).encode() if body is not None else None)
    with urllib.request.urlopen(req, timeout=110) as r:  # ответ на итог приходит уже с оценкой
        return json.loads(r.read())


def attempt_of(ticket: str) -> int | None:
    """Номер попытки из пропуска «номер.срок.подпись»; подпись чужая или срок вышел — None."""
    try:
        body, sign = ticket.rsplit(".", 1)
        attempt, until = body.split(".")
        good = hmac.new(TOKEN.encode(), body.encode(), hashlib.sha256).hexdigest()
        return int(attempt) if hmac.compare_digest(good, sign) and int(until) >= time.time() else None
    except (ValueError, AttributeError):
        return None


class Client(Live):
    """Живой голос в роли клиента. Подсказок менеджеру не даёт и разговор сам не ведёт."""
    NO_DATA = "Других сведений нет. Ответь как обычный человек: «не знаю, надо смотреть»."
    RESTART = "Связь на пару секунд прервалась, разговор уже идёт. Не здоровайся заново. Скажи «алло, плохо слышно» и слушай."

    def add(self, who: str, text: str):
        """Говорят одновременно — распознавание шлёт слова вперемешку. Фразу собираем целиком: её увидит менеджер в разборе."""
        mine, now = next((x for x in reversed(self.log) if x["who"] == who), None), self.t()
        # Оборвана на полуслове и продолжается не с большой буквы — та же фраза, а не новая реплика.
        goes_on = mine and now - mine["till"] < 1.6 and mine["text"].rstrip()[-1:] not in ".?!" and not text.lstrip()[:1].isupper()
        if mine and (mine is self.log[-1] or goes_on):
            mine["text"] += text
            mine["till"] = now
        else:
            self.log.append({"who": who, "text": text, "t": now, "till": now})

    async def tick(self):
        now = self.t()
        if self.outcome or (self.repair and not self.repair.done()):
            return
        if now - self.alive > 2.0:
            if self.restarts >= 2:
                self.outcome = "failed"
            else:
                self.repair = asyncio.create_task(self.restart())
            return
        quiet = now - max(self.spoke, self.heard)
        bot = next((x for x in reversed(self.log) if x["who"] == "bot"), None)
        bye = bot and BYE.search(bot["text"][-60:])
        if bye and (bot is self.log[-1] or BYE.search(self.log[-1]["text"][-60:]) or bot["till"] >= self.log[-1]["till"]):
            if quiet > 2.5:  # после «до свидания» менеджер ещё может успеть договориться
                self.outcome = "done"
        elif quiet > 5 and self.heard > self.spoke and self.nudged < self.heard:
            self.nudged = now
            await self.say_hidden("Тебе ответили и ждут. Скажи свою реплику сейчас, по своей роли.")
        elif quiet > 30:
            self.outcome = "silent"
        elif now > MAX_SECONDS:
            self.outcome = "too_long"


async def send(ws, **msg):
    try:
        await ws.send(json.dumps(msg, ensure_ascii=False))
    except websockets.ConnectionClosed:
        pass


async def report(attempt: int, man: Client, outcome: str, seconds: float):
    who = {"bot": "client", "client": "manager"}  # в движке «bot» — модель, а она здесь клиент
    dialog = [{"who": who[x["who"]], "text": x["text"].strip()[:4000], "t": x["t"]} for x in man.log if x["who"] in who and x["text"].strip()]
    body = {"id": attempt, "outcome": outcome, "seconds": min(3600, round(seconds, 1)), "dialog": dialog[:400]}
    if man.billed() > 0:  # ИИ-клиент говорил голосом GPT-Live — ОКК запишет расход в журнал ИИ
        body["gpt"] = {"model": man.model, "seconds": man.billed()}
    for wait in (0, 3, 10):
        await asyncio.sleep(wait)
        try:
            await asyncio.to_thread(okk, "/api/telphin/training", body)
            return
        except Exception as e:  # noqa: BLE001
            print("ОКК не принял разговор", attempt, type(e).__name__, e, flush=True)


busy = 0


async def talk(ws):
    global busy
    if ws.remote_address[0] not in PEERS:
        return
    try:
        ticket = json.loads(await asyncio.wait_for(ws.recv(), 10)).get("ticket")
    except (asyncio.TimeoutError, ValueError, AttributeError, websockets.ConnectionClosed):
        return
    attempt = attempt_of(ticket)
    if attempt is None:
        return await send(ws, type="error", message="Пропуск на звонок устарел. Нажмите «Позвонить» ещё раз.")
    if busy >= AT_ONCE:
        return await send(ws, type="error", message="Учебная линия занята. Попробуйте через пару минут.")
    busy += 1
    try:
        await call(ws, attempt)
    finally:
        busy -= 1


async def call(ws, attempt: int):
    try:
        role = await asyncio.to_thread(okk, f"/api/telphin/training?id={attempt}")
    except Exception as e:  # noqa: BLE001
        print("ОКК не отдал роль", attempt, type(e).__name__, e, flush=True)
        return await send(ws, type="error", message="Звонок не состоялся. Попробуйте ещё раз.")
    key = (ROOT / "openai.key").read_text().strip()
    man = Client(key, role["prompt"], role["opening"], voice=VOICE)
    try:
        await man.start()
    except Exception as e:  # noqa: BLE001
        print("GPT-Live не подключился:", type(e).__name__, e, flush=True)
        await send(ws, type="error", message="ИИ-клиент не ответил. Попробуйте ещё раз.")
        if man.ws:
            await man.ws.close()
        return await report(attempt, man, "failed", 0)
    await send(ws, type="ready")
    await man.say_hidden("Скажи сейчас «Алло».")

    mic, gone = bytearray(), asyncio.Event()

    async def listen():
        try:
            async for data in ws:
                if isinstance(data, bytes):
                    mic.extend(data)
                    if len(mic) > FRAME * 50:  # отстали больше чем на секунду — старый звук уже не нужен
                        del mic[:len(mic) - FRAME * 10]
        except websockets.ConnectionClosed:
            pass
        gone.set()

    ear, t0, n = asyncio.create_task(listen()), time.monotonic(), 0
    while not man.outcome and not gone.is_set():
        for _ in range(2 if len(mic) > FRAME * 10 else 1):  # накопилось из-за связи — догоняем
            frame = bytes(mic[:FRAME]) if len(mic) >= FRAME else SILENCE
            if len(mic) >= FRAME:
                del mic[:FRAME]
            await man.feed(frame)
        try:
            await ws.send(man.frame())
        except websockets.ConnectionClosed:
            break
        await man.tick()
        n += 1
        await asyncio.sleep(max(0, t0 + n * 0.02 - time.monotonic()))
    seconds = time.monotonic() - t0
    outcome = man.outcome or "hung_up"
    ear.cancel()
    await send(ws, type="end", outcome=outcome)
    await ws.close()
    await man.stop()
    print(f"попытка {attempt}: {outcome}, {seconds:.0f} с, {json.dumps(man.usage)}", flush=True)
    await report(attempt, man, outcome, seconds)


async def main():
    async with websockets.serve(talk, "0.0.0.0", PORT, origins=ORIGINS, max_size=64_000, ping_interval=20):
        print("тренажёр слушает", PORT, flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
