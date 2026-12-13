"""Симуляция перевода без людей: клиент и менеджер — роботы Asterisk.
python sim.py        — менеджер берёт трубку
python sim.py busy   — менеджер не берёт 25 с
Итог: tasks/<uuid>.result.json, /var/spool/voicebot/<uuid>.dial (ANSWER / NOANSWER),
записи sim-<uuid>.wav (клиент) и sim-manager-*.wav (что услышал менеджер).
Тексты — sim-texts.json (greeting, prompt), как их отдаёт ОКК. Диспетчер не нужен: в ОКК ничего не уходит."""
import json, os, sys, time, uuid, shutil
from pathlib import Path
os.environ.setdefault("BOT_PORT", "0")
sys.path.insert(0, "/root/voicebot")
import bot  # noqa: E402  (main() не запускается при импорте)

SPOOL = Path("/var/spool/voicebot")
CLIENT = ["Алло, здравствуйте. Да, я вам звонил. Нам нужен шкаф для хранения легковоспламеняющихся жидкостей.",
          "Да, соедините меня с менеджером, пожалуйста."]

def say(text, name, voice="filipp"):
    old = bot.YANDEX_VOICE, bot.YANDEX_MODEL
    bot.YANDEX_VOICE, bot.YANDEX_MODEL = voice, "general"
    try:
        (SPOOL / f"{name}.sln").write_bytes(b"".join(bot.tts_stream(text)))
    finally:
        bot.YANDEX_VOICE, bot.YANDEX_MODEL = old

if __name__ == "__main__":
    silence = SPOOL / "sim-silence10.sln"
    if not silence.exists():
        silence.write_bytes(bytes(bot.SR * 2 * 10))  # 10 с тишины
        shutil.chown(silence, "asterisk", "asterisk")
    for i, t in enumerate(CLIENT, 1):
        say(t, f"sim-client{i}")
    cid = str(uuid.uuid4())
    texts = json.loads(Path("/root/voicebot/sim-texts.json").read_text())
    (bot.TASKS / f"{cid}.json").write_text(json.dumps({"task": {"id": 0, "extension": (sys.argv[1] if len(sys.argv) > 1 else "sim"), "phone": "sim", "orderNumber": None},
                                                       "texts": texts}, ensure_ascii=False))
    f = Path(f"/tmp/sim-{cid}.call")
    f.write_text("Channel: Local/s@vb-sim-client/n\nMaxRetries: 0\nWaitTime: 20\n"
                 f"Context: voicebot-sim\nExtension: s\nPriority: 1\nSetvar: CALL_UUID={cid}\n")
    shutil.chown(f, "asterisk", "asterisk")
    shutil.move(str(f), "/var/spool/asterisk/outgoing/")
    print(cid, flush=True)
