"""Эталон разговоров Василисы (голд, утверждён владельцем 13.12.2026).

Прогоняет сценарии fake_call.py через живого бота и сверяет с правилами эталона.
Запускать после любой правки текстов (bot.py или настройки ИИ-РОП):
    venv/bin/python golds_check.py            # проверить
    venv/bin/python golds_check.py --save     # перезаписать эталон (только по слову владельца)
Эталон в репозитории: golds/GOLD_VOICEBOT_VASILISA.md и golds/voicebot/gold-<сценарий>.json/.wav.
На сервере бота копия лежит в /root/voicebot/golds/.
"""
import glob, json, os, shutil, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).parent
GOLDS = ROOT / "golds"
GREETING = "Добрый день, компания ЗМК, меня зовут Василиса, вы звонили нам. Слушаю вас."

# Что обязано быть в каждом сценарии.
RULES = {
    "client": {"kind": "client", "transfer": True},
    "price":  {"kind": "client", "no_digits": True},
    "spam":   {"kind": "spam", "transfer": False, "say_has": "почт"},
    "wrong":  {"kind": "wrong", "transfer": False},
    # 14.12.2026 (Андрей: «чини»): ответ с названием компании — не реклама; автоответчик — «не дозвонилась».
    "company": {"kind": "client", "transfer": True, "say_not": "почт"},
    "machine": {"kind": "unknown", "transfer": False, "outcome": "no_answer", "silent_after_greeting": True},
    # 15.12.2026: звонок своему клиенту. Тексты — dev-texts.json (как отдаёт ОКК).
    "dev_need": {"kind": "client", "transfer": True},
    "dev_no":   {"kind": "unknown", "transfer": False},
    "dev_stop": {"kind": "unknown", "transfer": False, "stop": True},
}


def run(sc: str) -> dict:
    before = set(glob.glob(str(ROOT / "calls/*.json")))
    env = dict(os.environ, SCENARIO=sc, EXT="108", BARGE_AT="1" if sc == "price" else "-1")
    subprocess.run([sys.executable, str(ROOT / "fake_call.py")], env=env, check=True, capture_output=True, timeout=180)
    for _ in range(30):
        new = set(glob.glob(str(ROOT / "calls/*.json"))) - before
        if new:
            return json.loads(Path(new.pop()).read_text())
        time.sleep(1)
    raise RuntimeError("бот не записал разговор")


def check(sc: str, d: dict) -> list[str]:
    r, bad = RULES[sc], []
    said = [x["text"] for x in d["dialog"] if x.get("who") == "bot" and x.get("text")]
    greeting = json.loads((ROOT / "dev-texts.json").read_text())["greeting"] if sc.startswith("dev_") else GREETING
    if r.get("stop") and not (d.get("facts") or {}).get("stop"):
        bad.append("не записал просьбу не звонить")
    if not said or said[0] != greeting:
        bad.append(f"приветствие другое: {said[:1]}")
    if (d.get("facts") or {}).get("kind") != r["kind"]:
        bad.append(f"вид звонка {d.get('facts', {}).get('kind')} вместо {r['kind']}")
    if "transfer" in r and bool(d.get("transfer")) != r["transfer"]:
        bad.append("соединил с менеджером" if d.get("transfer") else "не соединил с менеджером")
    if r.get("no_digits") and any(ch.isdigit() for s in said for ch in s):
        bad.append("назвал цифры (цену?)")
    if r.get("say_has") and not any(r["say_has"] in s.lower() for s in said):
        bad.append("не отправил на почту")
    if r.get("say_not") and any(r["say_not"] in s.lower() for s in said):
        bad.append("принял ответ за рекламу")
    if r.get("outcome") and d.get("outcome") != r["outcome"]:
        bad.append(f"итог {d.get('outcome')} вместо {r['outcome']}")
    if r.get("silent_after_greeting") and len(said) > 1:
        bad.append("разговаривал с автоответчиком")
    if any(len(s) > 200 for s in said[1:]):
        bad.append("слишком длинная реплика")
    return bad


def main():
    save = "--save" in sys.argv
    GOLDS.mkdir(exist_ok=True)
    failed = 0
    for sc in RULES:
        d = run(sc)
        bad = check(sc, d)
        lines = [f"{'Василиса' if x['who'] == 'bot' else 'Клиент'}: {x['text']}" for x in d["dialog"] if x.get("text")]
        print(("✅" if not bad else "❌"), sc, "; ".join(bad))
        for l in lines:
            print("   ", l)
        failed += bool(bad)
        if save and not bad:
            (GOLDS / f"gold-{sc}.json").write_text(json.dumps({"dialog": lines, "facts": d.get("facts"), "transfer": d.get("transfer")}, ensure_ascii=False, indent=1))
            shutil.copy(ROOT / "demo" / f"разговор-{sc}.wav", GOLDS / f"gold-{sc}.wav")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
