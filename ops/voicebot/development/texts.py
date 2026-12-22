"""Тексты звонка «Развитие клиентов» из карточки клиента — одни для прогона на роботах и для живых звонков."""
from __future__ import annotations
import datetime
import json
import re
from pathlib import Path

DEV = Path(__file__).parent
NEED = "Хотела уточнить, есть ли потребности в этом году, может быть, на следующий год?"
# Почта есть в карточке — не диктуем: на слух адрес легко записать с ошибкой.
EMAIL_ASK = ("«А можете вашу электронную почту продиктовать?» Продиктовал → повтори адрес и спроси «верно?». "
             "Подтвердил → «Хорошо, каталог отправлю. Всего доброго!» — end=true.")
EMAIL_CARD = "«Хорошо, каталог отправлю. Всего доброго!» — end=true. Почта в карточке есть, адрес не спрашивай."

# Прогон 15.12.2026: «снаб» записалось как «снап», а Василиса попрощалась, не дождавшись ответа.
REPEAT = ("Продиктовал — повтори адрес целиком, спроси «Верно?» и замолчи. Поправил — повтори исправленный и снова спроси. "
          "Прощайся только после его «да».")


DAYS = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"]


def today_line() -> str:
    """Дата по Москве — чтобы «в конце февраля» стало числом."""
    d = (datetime.datetime.utcnow() + datetime.timedelta(hours=3)).date()
    return f"\nСегодня {d.isoformat()}, {DAYS[d.weekday()]}."



def future_date(iso: str) -> str:
    """Созвон всегда впереди: модель путает год («в начале марта» → прошлый март) — переносим на год вперёд."""
    try:
        d = datetime.date.fromisoformat(iso[:10])
    except ValueError:
        return ""
    today = (datetime.datetime.utcnow() + datetime.timedelta(hours=3)).date()
    while d <= today:
        d = d.replace(year=d.year + 1) if not (d.month == 2 and d.day == 29) else d.replace(year=d.year + 1, day=28)
    return d.isoformat()

# Звоним в организацию: сначала убеждаемся, что попали туда (Андрей 22.12.2026), потом просим человека.
LEGAL = {"ООО", "АО", "ПАО", "ЗАО", "ОАО", "ПКФ", "ИП", "НСК", "СЦ", "предприятие"}


def org(card: dict) -> str:
    """Как назвать организацию вслух: «компания «Ассистент»», «санаторий «Сестрорецкий курорт»», без ООО и АО."""
    if card.get("org"):
        return card["org"]
    head = card["who"].split(". ")[0]
    part = head.split(", ", 1)[1] if ", " in head else head
    m = re.match(r"(.*?)«(.+)»", part)
    if not m:
        return part
    kind = [w for w in m.group(1).split() if w not in LEGAL]
    name = m.group(2)
    if not kind and "компания" in name.lower():  # «Мебельная компания Северо-Запад»: «компания» уже в названии
        return f"«{name}»"
    return (" ".join(kind) if kind else "компания") + f" «{name}»"


NO_NAME_ASK = "Это компания ЗМК. Подскажите, с кем можно поговорить по закупкам?"


def ask_line(card: dict) -> str:
    return f"Это компания ЗМК. {card['accusative']} можно услышать?" if card.get("accusative") else NO_NAME_ASK


def remember_line(card: dict) -> str:
    who = f"{card['call']}, это Василиса." if card.get("call") else "Это Василиса."
    took = f" Мы с вами как-то работали по {card['took']}, помните?" if card.get("took") else " Вы у нас раньше покупали, помните?"
    return who + took


def build(card: dict) -> dict:
    """card: who, call (как обратиться), accusative (кого позвать), took (по чему работали), forgot, email."""
    v = {
        "card": card["who"],
        "greeting": "Алло, добрый день!",
        "remember": remember_line(card),
        "forgot": card["forgot"],
        "ask_name": ask_line(card),
        "email_step": EMAIL_CARD if card.get("email") else EMAIL_ASK,
    }
    prompt = (DEV / "prompt.txt").read_text()
    for k, x in v.items():
        prompt = prompt.replace("{" + k + "}", x)
    return {
        "greeting": v["greeting"], "prompt": prompt, "facts": (DEV / "facts.txt").read_text() + today_line(),
        "roles": ["sales", "narrator", "formal"],  # выбор владельца 15.12.2026
        "short": {NEED: "Так что скажете, есть потребности?"},
        "alone": [v["greeting"]],  # после этой фразы Василиса всегда замолкает и слушает
        "next": v["ask_name"],  # на приветствие промолчали — сразу спрашиваем человека
        "pause": 0.8,  # сколько тишины ждать, прежде чем отвечать: не влезаем в паузу клиента
        "lead": "Клиент, который раньше у нас покупал", "silent": "Совсем не слышно вас. Всего доброго!",
    }


def build_live(card: dict, staff: list[dict] | None = None) -> dict:
    """Тот же звонок для живого голоса (live.py): без готовых реплик, модель ведёт разговор сама."""
    v = {
        "card": card["who"],
        "opening": f"Алло, добрый день! Это {org(card)}?",
        "ask": ask_line(card),
        "remember": remember_line(card),
        "forgot": card["forgot"],
        "colleague": (f"С ним раньше работал наш менеджер: {card['colleague']}. Упомяни по имени, без фамилии, в нужном падеже: "
                      "«с нашей коллегой Еленой общались»." if card.get("colleague") else "Кто из наших менеджеров с ним работал, не знаем — не упоминай."),
        "segment": card.get("segment") or "неизвестно: узнай по ходу разговора, для себя он покупал или для своих заказчиков.",
        "email": "Почта у нас записана, диктовать не проси." if card.get("email")
                 else "Согласен — попроси продиктовать почту. {repeat}",
        "write": "«Хорошо, напишу. Почта у нас записана, она у вас не менялась?» Менялась — попроси продиктовать новую. {repeat}"
                 if card.get("email") else "«Хорошо, напишу. Продиктуйте, пожалуйста, почту.» {repeat}",
    }
    v = {k: x.replace("{repeat}", REPEAT) for k, x in v.items()}
    prompt = (DEV / "live_prompt.txt").read_text()
    for k, x in v.items():
        prompt = prompt.replace("{" + k + "}", x)
    if staff:
        prompt += ("\n\nКТО У НАС РАБОТАЕТ\n" + "; ".join(f"{m['name']} {m.get('surname') or ''}".strip() + f", добавочный {m['ext']}" for m in staff) +
                   ".\nПросит соединить с кем-то из них — по имени, фамилии, короткому имени (Катя, Катерина — это Екатерина) или по добавочному — "
                   "скажи «Сейчас соединю вас с …» и назови полное имя, с фамилией, если людей с таким именем двое. Такого человека нет — "
                   "предложи менеджера. Сама этот список не перечисляй.")
    hint = (f"Сейчас человек снимает трубку. Как только он подаст голос — «алло», «да», «слушаю», «говорите», «на связи» или любое другое первое слово, — сразу скажи: «{v['opening']}» "
            f"Если, сняв трубку, он сам назвал организацию (любую), «алло» не говори и не переспрашивай, та ли это организация, "
            f"а сразу скажи: «Добрый день! {v['ask']}» Пока он не подал голос, молчи. Если ты сказала «Алло?» в тишину и он откликнулся — сразу скажи эту первую фразу. Дальше разговор ведёшь ты: человек ответил — сразу отвечай и переходи к следующему шагу.")
    # «low»: даём договорить. С «medium» 22.12.2026 она вступала посреди фразы клиента («А кто… спрашивает»).
    return {"prompt": prompt, "opening": hint, "eagerness": "low"}


def card_for(dial: str) -> dict | None:
    f = DEV / "cards.json"  # клиенты пачки: в репозиторий не кладём, там телефоны
    return (json.loads(f.read_text()) if f.exists() else {}).get(dial[-10:])


YEARS = {"шестнадцатом": 2016, "семнадцатом": 2017, "восемнадцатом": 2018, "девятнадцатом": 2019, "двадцатом": 2020, "двадцать первом": 2021,
         "двадцать втором": 2022, "двадцать третьем": 2023, "двадцать четвёртом": 2024, "двадцать пятом": 2025, "двадцать шестом": 2026}


def bought(card: dict) -> str:
    """Фраза о прошлой покупке для письма: год цифрами, а не словами, как вслух."""
    text = card["forgot"]
    for word in sorted(YEARS, key=len, reverse=True):
        text = text.replace(f"в {word} году", f"в {YEARS[word]} году")
    return text


def for_okk(facts: dict, card: dict | None = None) -> dict:
    """ОКК пока понимает client / wrong / unknown и stop — переводим наши итоги, слова клиента не теряем."""
    kind = facts.get("kind") or "unknown"
    out = {k: v for k, v in facts.items() if k in ("product", "details", "callback", "summary", "transfer", "email", "contact", "phone", "callback_date") and v}
    out["kind"] = "client" if kind == "need" else "unknown"
    if out.get("callback_date"):
        out["callback_date"] = future_date(out["callback_date"])
    if kind == "mute":
        out["stop"] = (facts.get("details") or "просил больше не звонить")[:300]
    if facts.get("letter") in ("write", "catalog"):  # ОКК отправит письмо, его проверит GPT
        out["letter"] = facts["letter"]
        if card:
            out["bought"] = bought(card)
            if kind != "left" and card.get("call"):  # ответил другой человек — по имени из карточки не здороваемся
                out["name"] = card["call"]
    extra = [f"итог: {kind}"] + [f"{n}: {facts[k]}" for k, n in (("email", "почта"), ("contact", "говорить с")) if facts.get(k)]
    out["details"] = "; ".join([x for x in (out.get("details"), *extra) if x])[:1000]
    return out
