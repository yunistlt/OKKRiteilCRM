"""Шпаргалка к звонку своему клиенту из данных ОКК (22.12.2026, Андрей: «пусть ОКК собирает сам»).

ОКК при выдаче звонка присылает сырьё: название, имя контакта из заказа, позиции, год покупки, есть ли почта, сферу.
Здесь — то, что нужно для речи: кого позвать в винительном, по чему работали в дательном, название без ООО.
Склоняет pymorphy3. Чего не разобрали (имя «Звонок от 7915…»), того не говорим: Василиса спросит, с кем поговорить.
"""
from __future__ import annotations
import re

try:
    import pymorphy3
    MORPH = pymorphy3.MorphAnalyzer()
except ImportError:  # без библиотеки шпаргалку не собираем — звонок пойдёт по файлу карточек, как раньше
    MORPH = None

# Форма собственности — где бы ни стояла: в карточках бывает «ООО "РАУТ" ОБЩЕСТВО С … "РАУТ"» (Андрей 23.12.2026: нужно просто «Раут»).
LEGAL = re.compile(r"(?<![\w-])(?:общество\s+(?:с\s+)?(?:ограниченн\w*\s+)?ответ\w*"
                   r"|(?:(?:публичн|закрыт|открыт|непубличн)\w*\s+)?акционерн\w*\s+общество"
                   r"|индивидуальн\w*\s+предприниматель|[ОO]{3}|П?АО|ЗАО|ОАО|ИП)(?![\w-])", re.I)
YEAR_WORDS = {2016: "шестнадцатом", 2017: "семнадцатом", 2018: "восемнадцатом", 2019: "девятнадцатом", 2020: "двадцатом",
              2021: "двадцать первом", 2022: "двадцать втором", 2023: "двадцать третьем", 2024: "двадцать четвёртом",
              2025: "двадцать пятом", 2026: "двадцать шестом", 2027: "двадцать седьмом"}
SKIP_ITEMS = re.compile(r"доставк|упаковк|монтаж\s+и|сборк|скидк", re.I)
RESALE = re.compile(r"торг|оптов|продаж|тендер|снабж|поставк", re.I)


def _caps(word: str) -> str:
    """«ДАНОН» → «Данон»; короткие сокращения («ИТ», «МРР», «ТЭСТ») не трогаем — их так и читают."""
    if word.lower() in ("компания", "предприятие", "группа"):
        return word.lower()
    if len(word) > 3 and word.isupper():
        return "-".join(p.capitalize() for p in word.split("-"))
    return word


def company(raw: str) -> str:
    """Как назвать организацию вслух: «компания «Данон Трейд»», «санаторий «…»»."""
    s = re.sub(r"[“”„‟]", '"', raw or "")
    s = LEGAL.sub(" ", s)
    if s.count('"') % 2:  # «"Торговый дом "Металлор"» — кавычка в кавычке, закрывающую не поставили
        s = re.sub(r'"([^"]+?)\s*"([^"]+)"\s*$', r"\1 «\2»", s)
    s = re.sub(r'"([^"]+)"', r"«\1»", s)
    s = re.sub(r"«([^«»]+?)\s*«([^«»]+)»+", r"\1 «\2»", s)  # «Фирма «Культбытстрой» → фирма «Культбытстрой»
    s = re.sub(r"[()]", " ", s)
    s = re.sub(r"\s+", " ", s).replace("« ", "«").replace(" »", "»").strip(" .,:-")
    m = re.match(r"(.*?)«(.+)»", s)
    kind, name = (m.group(1).strip(), m.group(2).strip()) if m else ("", s.strip('«»" '))
    name = re.split(r"»[^«»]*«", name)[0].strip('«»" ')  # название записано дважды — берём первое
    name = " ".join(_caps(w) for w in name.split())
    if not re.search(r"\w", name):
        return "компания"
    if kind and not kind.isupper():
        return f"{kind if kind[:2].isupper() else kind[0].lower() + kind[1:]} «{name}»"
    if "компания" in name.lower():
        return f"«{name}»"
    return f"компания «{name}»"


def _p(word: str):
    return MORPH.parse(word)[0]


def _name(word: str, tag: str):
    """Разбор слова как имени («Name») или отчества («Patr»): «Надежда» и «Яна» первым разбором — не имена."""
    return next((p for p in MORPH.parse(word) if tag in p.tag and "nomn" in p.tag), None)


def person(first: str, patronymic: str = "") -> tuple[str, str]:
    """(как обратиться, кого позвать). Пусто — имени нет или это не имя («Звонок от…», «Mariya»)."""
    words = re.findall(r"[А-ЯЁа-яё]+", f"{first or ''} {patronymic or ''}")
    if re.search(r"\d|[A-Za-z]|звонок|лид|клиент|ооо|компан", f"{first} {patronymic}", re.I):
        words = [w for w in words if w.lower() not in ("звонок", "от", "лид", "клиент", "ооо", "неизвестный")]
    name = next(((w, p) for w in words if (p := _name(w, "Name"))), None)
    if not name:
        return "", ""
    patr = next(((w, p) for w in words if (p := _name(w, "Patr")) and p.tag.gender == name[1].tag.gender), None)
    parts = [x for x in (name, patr) if x]
    call = " ".join(w.capitalize() for w, _ in parts)
    acc = " ".join((p.inflect({"accs"}) or p).word.capitalize() for _, p in parts)
    return call, acc


def product(items: list[str]) -> tuple[str, str]:
    """(что брал — «покупали муфельную печь», по чему работали — «работали по муфельной печи»)."""
    for raw in items or []:
        if SKIP_ITEMS.search(raw):
            continue
        toks = re.findall(r"[А-ЯЁа-яё-]+|\S+", raw)
        while toks and toks[0].isupper() and len(toks[0]) <= 3:  # «РИ Стол упаковочный»
            toks = toks[1:]
        words: list[str] = []
        for t in toks:
            if not re.fullmatch(r"[А-ЯЁа-яё-]+", t) or t.upper() == "ЗМК":
                break
            words.append(t.lower())
        head = next((i for i, w in enumerate(words) if _p(w).tag.POS == "NOUN"), None)
        if head is None:
            continue
        noun = _p(words[head])
        adj, after = None, head + 1
        if head > 0 and _p(words[head - 1]).tag.POS == "ADJF":
            adj = words[head - 1]
        elif head + 1 < len(words) and _p(words[head + 1]).tag.POS == "ADJF":  # «Шкаф сушильный» → «сушильный шкаф»
            adj, after = words[head + 1], head + 2
        tail: list[str] = []
        rest = words[after:]
        if rest and rest[0] == "для":  # «… для детской обуви» — не склоняется; дальше только слова в родительном
            tail = ["для"]
            for w in rest[1:4]:
                if "gent" not in _p(w).tag:
                    break
                tail.append(w)
            if len(tail) == 1:
                tail = []
        num = noun.tag.number or "sing"

        def form(case: str) -> str:
            if case == "accs" and noun.tag.animacy != "anim" and (num == "plur" or noun.tag.gender != "femn"):
                return " ".join(x for x in (adj, noun.word, *tail) if x)  # «сушильный шкаф», «автокомплекты» — как в именительном
            gr = {case, num} | ({noun.tag.gender} if num == "sing" and noun.tag.gender else set())
            n = (noun.inflect({case, num}) or noun).word
            a = (_p(adj).inflect(gr) or _p(adj)).word if adj else None
            return " ".join(x for x in (a, n, *tail) if x)
        return form("accs"), form("datv")
    return "", ""


def card_from_okk(d: dict | None, colleague: str | None = None) -> dict | None:
    """Карточка в том же виде, что в cards.json. None — собрать нечего (нет библиотеки или названия)."""
    if not d or MORPH is None or not d.get("company"):
        return None
    org = company(d["company"])
    call, acc = person(d.get("first") or "", d.get("patronymic") or "")
    nom, dat = product(d.get("items") or [])
    year = YEAR_WORDS.get(int(d.get("year") or 0))
    forgot = f"Вы у нас в {year} году покупали {nom}." if (nom and year) else (f"Вы у нас покупали {nom}." if nom else "Вы у нас раньше покупали.")
    sphere = (d.get("sphere") or "").strip()
    segment = ("перепродавец: торговая компания или оснащенец, покупал у нас для своих заказчиков. Самый ценный клиент."
               if RESALE.search(sphere) else (f"сфера по нашим данным: {sphere}" if sphere and "не указана" not in sphere else ""))
    card = {"who": f"{call + ', ' if call else ''}{org}. {forgot}", "call": call, "accusative": acc, "took": dat,
            "forgot": forgot, "email": bool(d.get("email")), "org": org, "from_okk": True}
    if segment:
        card["segment"] = segment
    if colleague:
        card["colleague"] = colleague
    return card
