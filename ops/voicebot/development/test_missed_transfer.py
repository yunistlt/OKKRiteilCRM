"""Обещала соединить, а свободных нет: итог разговора собран целиком и помечен для менеджера. Без телефона, Телфина и ИИ.
Запуск на сервере бота: BOT_PORT=0 venv/bin/python development/test_missed_transfer.py"""
import asyncio, os, sys
from pathlib import Path

os.environ.setdefault("BOT_PORT", "0")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import bot  # noqa: E402

bot.free_extensions = lambda exts: []
bot.llm_facts = lambda *a, **k: {"kind": "need", "product": "шкаф"}


async def run(busy: bool) -> dict:
    c = bot.Call(None, None)
    c.closed, c.task_info = True, {"transfer": {"sales": ["105"]}}
    if busy:
        await c.prepare_transfer()
    await c.finish_facts()
    return c.facts


bad = [x for x in ((asyncio.run(run(True)), {"kind": "need", "product": "шкаф", "transfer": "все заняты"}),
                   (asyncio.run(run(False)), {"kind": "need", "product": "шкаф"})) if x[0] != x[1]]
print("верно" if not bad else f"НЕ ТАК: {bad}")
raise SystemExit(bool(bad))
