"""Разговоры Василисы на живом голосе: клиента играет вторая такая же модель со своей ролью. Людям не звоним.

    OPENAI_API_KEY=… python3 development/live_check.py КУДА [роль …]
Карточка вымышленная. Каждый разговор — запись обоих голосов и текст. Платно: две модели, около 10 центов за минуту.
"""
import asyncio, json, os, sys, time, wave
from pathlib import Path

import numpy as np

DEV = Path(__file__).resolve().parent
sys.path[:0] = [str(DEV.parent), str(DEV)]
from live import FRAME, SILENCE, Live  # noqa: E402
from texts import build_live  # noqa: E402
from live_card import CARD  # noqa: E402

BASE = ("Ты играешь человека, которому позвонили по телефону. Ты клиент, а не помощник: не предлагай помощь, не веди разговор, "
        "только отвечай, коротко и буднично, как занятой мужчина на работе, по-русски. Не здоровайся дважды. Попрощались с тобой — скажи «до свидания» "
        "и молчи. Сказали «соединю» — скажи «хорошо» и молчи. Твоя роль: ")
ME = "Ты Сергей Васильевич из компании «Вектор», покупал сушильные шкафы на заводе ЗМК и помнишь это. "
# роль, соединяет ли в конце
ROLES = {
    "need": (ME + "На следующий год нужны ещё два сушильных шкафа, но скажешь об этом, только когда спросят про потребности.", True),
    "catalog": (ME + "Сейчас ничего не нужно и из металла ничего не планируется. Каталог на почту — пожалуйста, пусть присылают.", False),
    "busy": (ME + "Ты за рулём, говорить некогда. Удобно завтра после обеда.", False),
    "rude": (ME + "Ты раздражён: тебе всё время звонят с предложениями. На втором же вопросе скажи, чтобы больше не звонили.", False),
    "left": ("Ты Марина, снабженец «Вектора». Сергей Васильевич уволился, закупками теперь занимаешься ты. Нужны стеллажи весной.", True),
    "robot": (ME + "Тебе кажется, что звонит робот, спроси об этом прямо. Потом отвечай, что ничего не нужно и каталог не нужен.", False),
    # Звонок владельцу 15.12.2026: «будут закупки, что вы производите» — а она ушла в каталог.
    "what": ("Ты Сергей Васильевич из «Вектора», прошлую покупку толком не помнишь. На первый вопрос о потребностях ответь, что не нужно. "
             "Когда спросят про металл вообще, скажи: «Будут у нас, да, закупки. А что вы производите?» Соединить с менеджером — согласен.", True),
    # Письмо после звонка (15.12.2026): просят написать, диктуют новую почту, очередь с автоответчиком.
    "write": ("Ты секретарь Ольга в компании «Вектор». Сергея Васильевича сегодня нет, когда будет — не знаешь. Попроси написать ему на почту. "
              "Спросят, не менялась ли почта, — не менялась.", False),
    "newmail": (ME + "Говорить некогда, попроси прислать информацию на почту. Почта у тебя новая: снаб, собака, вектор, точка, ру. Продиктуй её, только "
                "когда спросят. Повторят верно — подтверди.", False),
    "queue": ("Ты сначала автоответчик, потом живой человек. Первая фраза вместо «Алло»: «Здравствуйте, вы позвонили в компанию «Вектор». Ваш звонок очень "
              "важен для нас, оставайтесь на линии». Если тебе отвечают, не реагируй, а скажи: «Вы второй в очереди, ожидайте ответа оператора». Услышав "
              "тишину, ещё раз скажи: «Все операторы заняты». Потом живой голос: «Вектор, Сергей Васильевич, слушаю». Дальше ты Сергей Васильевич, "
              "ничего не нужно, каталог не нужен.", False),
    "price": (ME + "Сразу спрашивай, сколько сейчас стоит сушильный шкаф, и требуй хотя бы примерную цену. Соединить с менеджером — согласен.", True),
}


async def talk(name: str, out: Path):
    key = os.environ["OPENAI_API_KEY"]
    role, transfer = ROLES[name]
    t = build_live({**CARD, "email": True})
    bot = Live(key, t["prompt"], t["opening"], first=True)
    man = Live(key, BASE + role, "Зазвонил телефон, ты снял трубку. Скажи сейчас только «Алло» и жди.", voice=os.environ.get("CLIENT_VOICE", "cinder"))
    await asyncio.gather(bot.start(), man.start())
    if os.environ.get("RING"):  # подключились заранее, идут гудки
        await asyncio.sleep(float(os.environ["RING"]))
        bot.answered(); man.answered()
    tracks, backlog, t0, n = ([], []), 0, time.monotonic(), 0
    await man.say_hidden("Скажи сейчас «Алло».")
    while not bot.outcome and n < 50 * 180:
        a, b = bot.frame(), man.frame()
        tracks[0].append(a); tracks[1].append(b)
        backlog = max(backlog, len(bot.out) // 16)
        await asyncio.gather(bot.feed(b), man.feed(a))
        await bot.tick()
        if bot.transfer and os.environ.get("NO_MANAGERS") and not bot.cut:
            await bot.no_managers()
        if n == int(float(os.environ.get("STALL_AT", "0")) * 50) > 0:  # проверка: связь встала посреди разговора
            bot.reader.cancel()
        n += 1
        await asyncio.sleep(max(0, t0 + n * 0.02 - time.monotonic()))
    await asyncio.gather(bot.stop(), man.stop())
    pcm = [np.frombuffer(b"".join(x), "<i2").astype(np.int32) for x in tracks]
    with wave.open(str(out / f"{name}.wav"), "wb") as f:
        f.setnchannels(1); f.setsampwidth(2); f.setframerate(8000)
        f.writeframes(np.clip(pcm[0] + pcm[1], -32768, 32767).astype("<i2").tobytes())
    # тишина между концом речи клиента и началом ответа
    loud = [np.abs(x[:len(x) // 160 * 160].reshape(-1, 160)).mean(axis=1) > 150 for x in pcm]
    gaps, end, bot_on = [], None, False
    for i in range(n):
        if loud[1][i]:
            end, bot_on = i, False
        elif loud[0][i]:
            if end is not None and not bot_on and not loud[0][max(0, i - 15):i].any():
                gaps.append(round((i - end) * 0.02, 1))
            bot_on = True
    ok = bot.outcome == "done" and bot.transfer == transfer
    (out / f"{name}.json").write_text(json.dumps({"outcome": bot.outcome, "transfer": bot.transfer, "dialog": bot.log, "gaps": gaps,
                                                 "usage": [bot.usage, man.usage]}, ensure_ascii=False, indent=1))
    print("OK " if ok else "BAD", name, bot.outcome, "соединила" if bot.transfer else "", f"{n / 50:.0f} с; паузы {gaps}; запас звука до {backlog} мс;",
          json.dumps([bot.usage, man.usage]))
    print(f"   самый долгий перерыв связи {bot.gap:.1f} с, последнее событие {bot.alive:.1f}; {bot.kinds}; {bot.events}")
    for x in bot.log:
        print(f"   {x['t']:5.1f}", "Василиса:" if x["who"] == "bot" else "Клиент:", x["text"].strip())
    sys.stdout.flush()


async def main():
    out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
    for name in sys.argv[2:] or ROLES:
        await talk(name, out)


asyncio.run(main())
