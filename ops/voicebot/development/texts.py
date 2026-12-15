"""Тексты звонка «Развитие клиентов» из карточки клиента — одни для прогона на роботах и для живых звонков."""
from __future__ import annotations
import json
from pathlib import Path

DEV = Path(__file__).parent
NEED = "Хотела уточнить, есть ли потребности в этом году, может быть, на следующий год?"
# Почта есть в карточке — не диктуем: на слух адрес легко записать с ошибкой.
EMAIL_ASK = ("«А можете вашу электронную почту продиктовать?» Продиктовал → повтори адрес и спроси «верно?». "
             "Подтвердил → «Хорошо, каталог отправлю. Всего доброго!» — end=true.")
EMAIL_CARD = "«Хорошо, каталог отправлю. Всего доброго!» — end=true. Почта в карточке есть, адрес не спрашивай."


def build(card: dict) -> dict:
    """card: who, call (как обратиться), accusative (кого позвать), took (по чему работали), forgot, email."""
    v = {
        "card": card["who"],
        "greeting": "Алло, добрый день!",
        "remember": f"{card['call']}, это Василиса. Мы с вами как-то работали по {card['took']}, помните?",
        "forgot": card["forgot"],
        "ask_name": f"Это компания ЗМК. {card['accusative']} можно услышать?",
        "email_step": EMAIL_CARD if card.get("email") else EMAIL_ASK,
    }
    prompt = (DEV / "prompt.txt").read_text()
    for k, x in v.items():
        prompt = prompt.replace("{" + k + "}", x)
    return {
        "greeting": v["greeting"], "prompt": prompt, "facts": (DEV / "facts.txt").read_text(),
        "roles": ["sales", "narrator", "formal"],  # выбор владельца 15.12.2026
        "short": {NEED: "Так что скажете, есть потребности?"},
        "alone": [v["greeting"]],  # после этой фразы Василиса всегда замолкает и слушает
        "next": v["ask_name"],  # на приветствие промолчали — сразу спрашиваем человека
        "pause": 0.8,  # сколько тишины ждать, прежде чем отвечать: не влезаем в паузу клиента
        "lead": "Клиент, который раньше у нас покупал", "silent": "Совсем не слышно вас. Всего доброго!",
    }


def build_live(card: dict) -> dict:
    """Тот же звонок для живого голоса (live.py): без готовых реплик, модель ведёт разговор сама."""
    v = {
        "card": card["who"],
        "opening": f"Алло, добрый день! Это компания ЗМК. {card['accusative']} можно услышать?",
        "remember": f"{card['call']}, это Василиса. Мы с вами как-то работали по {card['took']}, помните?",
        "forgot": card["forgot"],
        "email": "Почта у нас есть, адрес не спрашивай." if card.get("email")
                 else "Согласен — попроси продиктовать почту и повтори адрес вслух для проверки.",
    }
    prompt = (DEV / "live_prompt.txt").read_text()
    for k, x in v.items():
        prompt = prompt.replace("{" + k + "}", x)
    hint = (f"Сейчас человек снимает трубку. Как только он скажет «алло» или «слушаю», сразу скажи: «{v['opening']}» "
            "До его «алло» молчи. Дальше разговор ведёшь ты: человек ответил — сразу отвечай и переходи к следующему шагу.")
    return {"prompt": prompt, "opening": hint}


def card_for(dial: str) -> dict | None:
    f = DEV / "cards.json"  # клиенты пачки: в репозиторий не кладём, там телефоны
    return (json.loads(f.read_text()) if f.exists() else {}).get(dial[-10:])


def for_okk(facts: dict) -> dict:
    """ОКК пока понимает client / wrong / unknown и stop — переводим наши итоги, слова клиента не теряем."""
    kind = facts.get("kind") or "unknown"
    out = {k: v for k, v in facts.items() if k in ("product", "details", "callback", "summary", "transfer") and v}
    out["kind"] = "client" if kind == "need" else "unknown"
    if kind == "mute":
        out["stop"] = (facts.get("details") or "просил больше не звонить")[:300]
    extra = [f"итог: {kind}"] + [f"{n}: {facts[k]}" for k, n in (("email", "почта"), ("contact", "говорить с")) if facts.get(k)]
    out["details"] = "; ".join([x for x in (out.get("details"), *extra) if x])[:1000]
    return out
