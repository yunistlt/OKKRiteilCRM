"""Симуляция перевода без людей: клиент и менеджер — роботы Asterisk.
python sim.py            — клиент, менеджер берёт трубку
python sim.py busy       — клиент, менеджер не берёт 25 с
python sim.py pair       — звонят двое: первый не берёт, второй берёт (кто взял — в <uuid>.peer)
python sim.py complaint  — известный клиент с рекламацией → специалист по рекламациям
python sim.py shipping   — известный клиент спрашивает дату отгрузки → логист
python sim.py person     — просят Катерину, она берёт трубку
python sim.py person_no  — просят Катерину, она не берёт 25 с → «не отвечает» → менеджер
Маршрут (texts.routing) — из sim-routing.json: его пишет ОКК (routingText), как в бою.
Итог: tasks/<uuid>.result.json, /var/spool/voicebot/<uuid>.dial (ANSWER / NOANSWER),
записи sim-<uuid>.wav (клиент) и sim-manager-*.wav (что услышал менеджер).
Тексты — sim-texts.json (greeting, prompt), как их отдаёт ОКК. Диспетчер не нужен: в ОКК ничего не уходит."""
import json, os, sys, time, uuid, shutil
from pathlib import Path
os.environ.setdefault("BOT_PORT", "0")
sys.path.insert(0, "/root/voicebot")
import bot  # noqa: E402  (main() не запускается при импорте)

SPOOL = Path("/var/spool/voicebot")
SCENARIOS = {
    "sales": ["Алло, здравствуйте. Да, я вам звонил. Нам нужен шкаф для хранения легковоспламеняющихся жидкостей.",
              "Да, соедините меня с менеджером, пожалуйста."],
    "complaint": ["Да, здравствуйте. Мы получили у вас шкаф, а у него дверь не закрывается, петля погнута.",
                  "Да, соедините, пожалуйста."],
    "shipping": ["Здравствуйте. Хотел узнать, когда наш заказ будет готов к отгрузке.",
                 "Да, соедините, пожалуйста."],
    "person": ["Соедините меня, пожалуйста, с Катериной.", "Да, с Катериной."],
}
SCENARIOS["person_no"] = SCENARIOS["person"]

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
    mode = sys.argv[1] if len(sys.argv) > 1 else "sales"
    service = mode if mode in ("complaint", "shipping") else None
    for i, t in enumerate(SCENARIOS.get(mode, SCENARIOS["sales"]), 1):
        say(t, f"sim-client{i}")
    cid = str(uuid.uuid4())
    texts = json.loads(Path("/root/voicebot/sim-texts.json").read_text())
    routing = json.loads(Path("/root/voicebot/sim-routing.json").read_text()) if Path("/root/voicebot/sim-routing.json").exists() else {}
    texts["routing"] = routing.get(service or ("person" if mode.startswith("person") else "sales"), "")
    sales = {"busy": ["busy"], "pair": ["busy", "sim"]}.get(mode, ["sim"])
    task = {"id": 0, "phone": "sim", "orderNumber": "45664" if service else None, "service": service,
            "extension": sales[0], "transfer": {"sales": sales, "complaint": ["sim"], "shipping": ["sim"]}}
    if mode.startswith("person"):
        task["staff"] = [{"ext": "117", "name": "Екатерина", "surname": "Симонова"}, {"ext": "120", "name": "Ирина", "surname": "Гордеева"}]
        task["transfer"].update({"117": ["sim" if mode == "person" else "busy"], "sales": ["busy" if mode == "person" else "sim"]})
    (bot.TASKS / f"{cid}.json").write_text(json.dumps({"task": task, "texts": texts}, ensure_ascii=False))
    f = Path(f"/tmp/sim-{cid}.call")
    f.write_text("Channel: Local/s@vb-sim-client/n\nMaxRetries: 0\nWaitTime: 20\n"
                 f"Context: voicebot-sim\nExtension: s\nPriority: 1\nSetvar: CALL_UUID={cid}\n")
    shutil.chown(f, "asterisk", "asterisk")
    shutil.move(str(f), "/var/spool/asterisk/outgoing/")
    print(cid, flush=True)
