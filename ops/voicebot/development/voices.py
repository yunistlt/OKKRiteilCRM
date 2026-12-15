"""Одни и те же фразы Василисы в разных манерах голоса — выбрать на слух. Яндекс платный.

    venv/bin/python development/voices.py   →  demo/манера-*.wav
"""
import base64, json, os, urllib.request, wave
from pathlib import Path

ROOT = Path(__file__).parent.parent
ENV = dict(x.split("=", 1) for x in (ROOT / "yandex.env").read_text().splitlines() if "=" in x and not x.startswith("#"))
PHRASES = [
    "Алло, Сергей Васильевич, здравствуйте, Василиса, компания ЗМК.",
    "Мы с вами как-то работали по сушильным шкафам, помните?",
    "Хотела уточнить, есть ли потребности в этом году, может быть, на следующий год планируете?",
    "Ой, понимаю вас, неприятно. Сейчас соединю вас с менеджером, минутку.",
    "Ага, поняла вас. Ну хорошо, тогда наберу вас в марте. Всего доброго!",
]
TRIES = {"без": "Ну, понимаю вас. Давайте тогда я вас попозже наберу.",
         "пауза": "Ну, sil<[900]> понимаю вас. Давайте тогда я вас попозже наберу.",
         "эх": "Эх… понимаю вас. Эээ… давайте тогда я вас попозже наберу."}


def say(text: str, role: str) -> bytes:
    req = urllib.request.Request("https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis", data=json.dumps({
        "model": "livetts", "text": text, "hints": [{"voice": "irina"}, {"speed": 1.2}, {"role": role}],
        "outputAudioSpec": {"rawAudio": {"audioEncoding": "LINEAR16_PCM", "sampleRateHertz": 8000}}}).encode(),
        headers={"Authorization": "Api-Key " + ENV["YANDEX_API_KEY"].strip().strip('"'), "Content-Type": "application/json"})
    out = b""
    for line in urllib.request.urlopen(req, timeout=30):
        if line.strip():
            d = ((json.loads(line).get("result") or {}).get("audioChunk") or {}).get("data")
            out += base64.b64decode(d) if d else b""
    return out


def save(name: str, pcm: bytes):
    with wave.open(str(ROOT / "demo" / f"{name}.wav"), "wb") as f:
        f.setnchannels(1); f.setsampwidth(2); f.setframerate(8000); f.writeframes(pcm)
    print(name, round(len(pcm) / 16000, 1), "с", flush=True)


GAP = b"\x00" * 9600
for role, name in [("neutral", "1-нейтральная"), ("sales", "2-продажи"), ("support", "3-поддержка"),
                   ("narrator", "4-рассказчик"), ("formal", "5-формальная")]:
    save(f"манера-{name}", GAP.join(say(p, role) for p in PHRASES))
for k, text in TRIES.items():
    save(f"проба-{k}", say(text, "support"))
