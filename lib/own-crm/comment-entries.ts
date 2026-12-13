/**
 * Комментарий менеджера по заказу — лентой записей, а не сплошным полотном.
 *
 * Решение владельца 05.10.2026: «каждый комментарий тегается датой и временем
 * самой системой, чтобы менеджерам не надо было руками писать», а в списке
 * заказов записи идут по убыванию даты — первая самая свежая.
 *
 * Отдельной таблицы под записи нет намеренно: комментарий живёт в заказе одним
 * полем (и в RetailCRM тоже), его читают письма, ОКК и бот-РОП. Поэтому запись
 * — это строка с меткой в начале, а разбор ленты — вот этот разбор.
 */

/** Метка записи: «05.10.2026 14:30 Гордеева Ирина:». */
export function stampComment(text: string, author: string | null, date = new Date()): string {
    // Время московское: сервер работает не в нашем поясе, а метку читают люди
    // в Тольятти — «14:30» должно означать их 14:30.
    const day = date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Moscow' });
    const time = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
    const who = String(author ?? '').trim();
    const clean = String(text ?? '').trim();
    return `${day} ${time}${who ? ` ${who}` : ''}: ${clean}`;
}

/** Дописать новую запись НАВЕРХ ленты: свежее читают первым. */
export function prependComment(existing: string, text: string, author: string | null, date = new Date()): string {
    const entry = stampComment(text, author, date);
    const before = String(existing ?? '').trim();
    return before ? `${entry}\n\n${before}` : entry;
}

export type CommentEntry = {
    /** Дата записи, если она размечена меткой. */
    at: string | null;
    text: string;
};

/**
 * Метка нашей записи: «05.10.2026 14:30 Фамилия Имя: текст».
 *
 * Старые записи люди писали руками и как придётся: «29.09.2026 приостановка
 * счетов», «29.09 созвон», «01.10недозвон» — без года, без двоеточия и даже
 * без пробела после даты. Разбираем и такие, иначе лента по старым заказам
 * останется одним куском.
 */
const STAMP = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?(?:[ ,]+(\d{2}):(\d{2}))?(?:\s*([^:\n]{0,60}):)?\s*/;

type Draft = CommentEntry & { undated?: { month: number; day: number; time: string } };

const DAY_MS = 24 * 60 * 60 * 1000;
/** Насколько запись может быть раньше предыдущей и остаться в том же году. */
const BACKSTEP_DAYS = 7;

function iso(year: number, month: number, day: number, time: string): string {
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${time}:00`;
}

function asDay(value: string | Date): Date {
    const d = new Date(value);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/**
 * Годы записям без года. Старые записи люди вели сверху вниз по порядку:
 * «17.09 … 19.11 … 20.01 … 28.04». Год меняется там, где дата пошла назад.
 *
 * Есть дата заведения заказа — идём от неё вперёд: первая запись того же года,
 * дальше год прибавляется при каждом откате даты. Нет даты — идём от
 * последней записи назад: она текущего года (или прошлого, если ушла бы
 * в будущее), каждая выше неё — на год раньше там, где дата больше.
 *
 * Раньше каждой записи без года давали текущий год, и прошлогоднее «19.11
 * закупка на 2026 год» читалось как свежее: Анна писала «закупка в 2027».
 */
function assignYears(drafts: Draft[], now: Date, startedAt: string | Date | null | undefined): void {
    const undated = drafts.filter((d) => d.undated);
    if (!undated.length) return;
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);

    if (startedAt && !Number.isNaN(new Date(startedAt).getTime())) {
        let cursor = asDay(startedAt);
        const dates: Date[] = [];
        for (const d of undated) {
            const { month, day } = d.undated!;
            let candidate = new Date(cursor.getFullYear(), month - 1, day);
            if (candidate.getTime() < cursor.getTime() - BACKSTEP_DAYS * DAY_MS) {
                candidate = new Date(cursor.getFullYear() + 1, month - 1, day);
            }
            dates.push(candidate);
            if (candidate > cursor) cursor = candidate;
        }
        if (dates.every((date) => date <= tomorrow)) {
            undated.forEach((d, i) => {
                const { month, day, time } = d.undated!;
                d.at = iso(dates[i].getFullYear(), month, day, time);
            });
            return;
        }
        // Счёт от заведения увёл в будущее — записи не по порядку; считаем с конца.
    }

    let next: Date | null = null;
    for (let i = undated.length - 1; i >= 0; i--) {
        const { month, day, time } = undated[i].undated!;
        let year: number;
        if (!next) {
            year = now.getFullYear();
            if (new Date(year, month - 1, day) > tomorrow) year -= 1;
        } else {
            year = next.getFullYear();
            if (new Date(year, month - 1, day).getTime() > next.getTime() + BACKSTEP_DAYS * DAY_MS) year -= 1;
        }
        const date = new Date(year, month - 1, day);
        undated[i].at = iso(year, month, day, time);
        if (!next || date < next) next = date;
    }
}

/**
 * Лента записей из одного поля. Старые комментарии писались как придётся —
 * «29.09 приостановка счетов…», «01.10недозвон», — поэтому всё, что не
 * разобралось меткой, остаётся одной записью без даты, а не теряется.
 *
 * `startedAt` — когда заведён заказ: по нему точнее всего восстанавливается
 * год старых записей без года.
 */
export function parseComment(
    value: string | null | undefined,
    now: Date = new Date(),
    startedAt?: string | Date | null,
): CommentEntry[] {
    const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) return [];

    const drafts: Draft[] = [];
    let current: Draft | null = null;

    for (const line of text.split('\n')) {
        const match = STAMP.exec(line.trim());
        if (match) {
            if (current) drafts.push(current);
            const [, dd, mm, yyyy, hh, mi] = match;
            const time = `${hh ?? '00'}:${mi ?? '00'}`;
            current = {
                at: yyyy ? iso(Number(yyyy), Number(mm), Number(dd), time) : null,
                text: line.trim().slice(match[0].length).trim(),
                undated: yyyy ? undefined : { month: Number(mm), day: Number(dd), time },
            };
            continue;
        }
        if (current) current.text = `${current.text}\n${line}`.trim();
        else current = { at: null, text: line };
    }
    if (current) drafts.push(current);

    assignYears(drafts, now, startedAt);

    return drafts
        .map(({ at, text: body }) => ({ at, text: body }))
        .filter((entry) => entry.text.trim())
        .sort((a, b) => {
            // Без даты — вниз: такие записи старые, их писали до меток.
            if (!a.at && !b.at) return 0;
            if (!a.at) return 1;
            if (!b.at) return -1;
            return b.at.localeCompare(a.at);
        });
}

/** Самая свежая запись — её показывает список заказов. */
export function latestComment(value: string | null | undefined): CommentEntry | null {
    return parseComment(value)[0] ?? null;
}
