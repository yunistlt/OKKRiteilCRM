"""Входящий: клиент просит живого человека или злится — соединяем сразу, вопрос не переспрашиваем (Андрей 25.12.2026).

Одной инструкции модели мало: 25.12.2026 на «соедините с Симоновой» трижды переспросила «по какому вопросу», на «срочно
переключайте мне на людей» ответила «сейчас разберёмся». Поэтому просьбу узнаёт код. Правила общие для обоих голосов.
Проверка без звонков: venv/bin/python development/test_person.py
"""
import re

ASK = (r"(?:соедин(?:и|я)\S*|переключ\S+|перевед[иё]\S*|позов\S+|пригласи\S*|дайте|нуж(?:ен|на|но|ны)|услышать|слышать|поговорить|переговорить"
       r"|можно|хочу|хотел[аи]?|мне\s+(?:бы\s+)?(?:с|со|к)\b)")
ASKED = re.compile(ASK, re.I)
CONNECT = re.compile(r"\b(?:соедините|соединить|соедини|переключите|переключайте|переключить|переведите)\b", re.I)
WHO = r"(?:менеджер|оператор|специалист|сотрудник|человек|люд(?:ей|ьми|и)\b|жив(?:ым|ого|ой)\b|начальни|руководител|директор|отдел\w*\s+продаж)"
GAP = r"(?:[\s,]+(?!для\b)[а-яё]+)"  # слова между просьбой и «менеджером»: «шкаф для людей», «раздевалка на 20 человек» — не просьба
ANYONE = re.compile(rf"{CONNECT.pattern}{GAP}{{0,4}}[\s,]+{WHO}|\b{ASK}{GAP}{{0,2}}[\s,]+{WHO}|\b{WHO}\S*{GAP}{{0,1}}[\s,]+{CONNECT.pattern}"
                    r"|^\W*(?:менеджера?|оператора?|(?:живого\s+)?человека?)\W*$", re.I)
NOT = re.compile(r"\bне\s+(?:надо|нужно|соедин|переключ|перевод)|перезвон", re.I)
EXT = re.compile(r"добавочн\S*\s+(?:номер\s+)?(\d{3}|сто\s+[а-яё]+(?:\s+[а-яё]+)?)", re.I)
NUMBERS = {w: i for i, w in enumerate("один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать "
                                      "шестнадцать семнадцать восемнадцать девятнадцать двадцать".split(), 1)} | {"тридцать": 30, "сорок": 40}
# Вопрос уже назван и он не к менеджеру — ведёт к логисту или по рекламации, как и раньше.
TOPIC = re.compile(r"отгру|подгруз|доставк|готов|\bсрок|логист|рекламац|\bбрак|слома", re.I)
ANGRY = re.compile(r"почему\s+(?:вы\s+)?(?:не\s+(?:бер[её]те|отвеча|перезван|звоните)|никто)|никто\s+не\s+(?:бер[её]т|отвеча|перезван|звон)|трэш|фикци|безобрази"
                   r"|сколько\s+можно|издевает|кошмар|возмут|дозвониться\s+(?:до\s+вас\s+)?(?:не|невозможно)|не\s+могу\s+(?:до\s+вас\s+)?дозвон|хватит|достал", re.I)
INTRO = re.compile(r"\b(?:меня\s+зовут|зовут|это|я)\s+(?:[а-яё]+\s+)?$", re.I)
NAME_ASKED = re.compile(r"обраща|как\s+вас|зовут\?|представ|ваше\s+имя|почт|компани\S*\?", re.I)
SHORT = {"кат": "екатерин", "лен": "елен", "жен": "евгени", "ир": "ирин", "лар": "ларис", "яр": "ярослав"}


def norm(s: str) -> str:
    return s.lower().replace("ё", "е")


def stem(name: str) -> str:
    n = norm(name).strip()
    return n[:-1] if n[-1:] in "аяйь" else n


def named(text: str, staff: list[dict]) -> str:
    """Добавочный сотрудника, о котором говорит клиент: имя, фамилия или короткое имя. Себя так назвал или подходят двое — пусто."""
    t = norm(text)
    words = [(m.group(0), m.start()) for m in re.finditer(r"[а-я]+", t)]

    def hit(s: str) -> bool:
        return len(s) > 2 and any(w.startswith(s) and len(w) <= len(s) + 3 and not INTRO.search(t[:at]) for w, at in words)

    def by_name(m: dict) -> bool:
        s = stem(str(m.get("name") or ""))
        return hit(s) or any(full == s and re.fullmatch(rf"{k}(?:а|я|у|ю|е|и|ы|ой|ей|очк\w*|еньк\w*)", w) and not INTRO.search(t[:at])
                             for k, full in SHORT.items() for w, at in words)
    last = [m for m in staff if hit(stem(str(m.get("surname") or "")))]
    first = [m for m in staff if by_name(m)]
    found = last if len(last) == 1 else [m for m in first if not last or m in last]
    return str(found[0]["ext"]) if len(found) == 1 else ""


def extension(text: str, staff: list[dict]) -> str:
    """«Добавочный 117», «добавочный сто пять» — если такой у нас есть."""
    m = EXT.search(text)
    if not m:
        return ""
    said = m.group(1).lower().split()
    exts = {str(x.get("ext")) for x in staff}
    if said[0].isdigit():
        return said[0] if said[0] in exts else ""
    tens = NUMBERS.get(said[1], 0) if len(said) > 1 else 0
    ones = NUMBERS.get(said[2], 0) if len(said) > 2 and tens >= 20 else 0
    return next((e for e in (str(100 + tens + ones), str(100 + tens)) if tens and e in exts), "")


def only_connect(said: str) -> bool:
    """Сказано лишь «соедините, пожалуйста»: с кем — клиент может договорить следом."""
    return bool(re.fullmatch(r"\W*(?:пожалуйста\W+)?" + CONNECT.pattern + r"(?:\W+(?:меня|пожалуйста))*\W*", said, re.I))


def wanted(said: str, question: str, task: dict, blocked=(), by_name: bool = False) -> str:
    """С кем соединить прямо сейчас: добавочный или «sales»; пусто — просьбы нет, разговор ведёт модель.
    said — что клиент сказал, question — на какую её фразу он отвечал, blocked — с кем уже не вышло или кого нет на линии.
    by_name — только если клиент назвал человека; «соедините с менеджером» не в счёт."""
    if NOT.search(said):
        return ""
    routes = task.get("transfer") or {}
    owner = str((task.get("owner") or {}).get("ext") or "")
    anyone = bool(ANYONE.search(said)) or only_connect(said)
    angry = bool(ANGRY.search(said))
    # Имя без «соедините» — тоже просьба, если это весь ответ и она не спрашивала, как его зовут.
    words = [w for w in re.findall(r"[а-яё]+", said.lower()) if w not in ("здравствуйте", "алло", "добрый", "день", "утро", "доброе", "пожалуйста", "а")]
    bare = len(set(words)) <= 3 and not NAME_ASKED.search(question)
    staff = task.get("staff") or []
    who = extension(said, staff)
    if not who and (ASKED.search(said) or bare or angry or re.search(r"\bгде\b", said, re.I)):
        who = named(said, staff)
    if who:
        # Назвал и человека, и вопрос про отгрузку или рекламацию — решает вопрос, если он не злится.
        special = {str(e) for k in ("shipping", "complaint") for e in routes.get(k) or []}
        if TOPIC.search(said) and not angry and who not in special:
            return ""
        return who if who in routes and who not in blocked else ""
    if by_name or not (anyone or angry) or (TOPIC.search(said) and not angry):
        return ""
    return next((r for r in (owner, "sales") if r and r in routes and r not in blocked), "")


def last_said(log: list[dict], start: int) -> tuple[str, str]:
    """Живой голос: что клиент сказал после её последнего вопроса и сам вопрос. start — раньше этого места не смотрим."""
    last = next((i for i in range(len(log) - 1, start - 1, -1) if log[i]["who"] == "client" and log[i]["text"].strip()), -1)
    if last < 0:
        return "", ""
    begin = next((i + 1 for i in range(last - 1, start - 1, -1) if log[i]["who"] == "bot" and "?" in log[i]["text"]), start)
    said = " ".join(x["text"].strip() for x in log[begin:last + 1] if x["who"] == "client")
    # вопроса со знаком «?» не было — отвечал на её первую фразу
    question = next((x["text"] for x in log[:begin][::-1] if x["who"] == "bot"), "") or next((x["text"] for x in log if x["who"] == "bot"), "")
    return said, question


def hint(route: str, task: dict) -> str:
    """Подсказка живому голосу. Слова выбраны так, чтобы по ним же бот понял, куда соединять (LiveCall.live_route)."""
    owner = task.get("owner") or {}
    who = next((f"{m['name']} {m.get('surname') or ''}".strip() for m in task.get("staff") or [] if str(m.get("ext")) == route), "")
    if route == str(owner.get("ext") or ""):
        phrase = f"«Сейчас соединю вас с вашим менеджером …, минутку.» — вместо многоточия имя {owner.get('name') or who} в творительном падеже"
    elif who:
        phrase = f"«Сейчас соединю вас с …, минутку.» — вместо многоточия {who} в творительном падеже"
    else:
        phrase = "«Сейчас соединю вас с менеджером, минутку.»"
    return f"Клиент просит живого человека. Ни о чём не спрашивай и не уточняй вопрос. Скажи сейчас только: {phrase} — и замолчи."
