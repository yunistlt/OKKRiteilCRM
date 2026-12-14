/**
 * «Что нового в сборке» — журнал изменений для людей.
 *
 * Решение владельца 14.12.2026: при выкатке фиксируем, что в сборке нового и
 * что исправлено, и после перезагрузки страницы показываем человеку окно со
 * ссылками на инструкции.
 *
 * Где лежит: каждая ветка кладёт СВОЙ файл в `release-notes/` (один файл на
 * ветку — так ветки дня не конфликтуют при сборке релиза). Формат и правила —
 * `release-notes/README.md`. При сборке `next.config.js` читает папку и
 * вшивает записи в страницу: окно не делает ни одного запроса к серверу.
 *
 * Какие записи показать: те, которых человек в этом браузере ещё не видел
 * (id записи = имя файла). Новая сборка приезжает к человеку при перезагрузке
 * страницы — тогда окно и появляется.
 */

export type ReleaseNoteKind = 'new' | 'fix';

export type ReleaseNoteItem = {
    kind: ReleaseNoteKind;
    /** Что изменилось — для менеджера, по-русски, одной-двумя фразами. */
    text: string;
    /** Инструкция в справке: slug без «instruction:», ссылка /help/<help>. */
    help?: string;
};

export type ReleaseNote = {
    /** Имя файла без .json — по нему помним, что человек уже видел. */
    id: string;
    /** День выкатки, ГГГГ-ММ-ДД. */
    date: string;
    items: ReleaseNoteItem[];
};

export const RELEASE_NOTE_KIND_LABEL: Record<ReleaseNoteKind, string> = {
    new: 'Новое',
    fix: 'Исправлено',
};

/** Проверка одной записи. Возвращает список ошибок по-русски (пусто — запись годная). */
export function validateReleaseNote(id: string, raw: unknown): string[] {
    const errors: string[] = [];
    const note = raw as Partial<ReleaseNote> | null;
    if (!note || typeof note !== 'object') return [`${id}: не объект`];
    if (typeof note.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(note.date)) {
        errors.push(`${id}: date должна быть ГГГГ-ММ-ДД`);
    }
    if (!Array.isArray(note.items) || note.items.length === 0) {
        errors.push(`${id}: items пустой`);
        return errors;
    }
    note.items.forEach((item, index) => {
        if (!item || (item.kind !== 'new' && item.kind !== 'fix')) {
            errors.push(`${id}[${index}]: kind — new или fix`);
        }
        if (!item || typeof item.text !== 'string' || item.text.trim().length < 10) {
            errors.push(`${id}[${index}]: text пустой или слишком короткий`);
        } else if (!/[а-яё]/i.test(item.text)) {
            errors.push(`${id}[${index}]: text должен быть по-русски`);
        }
        if (item && item.help !== undefined && (typeof item.help !== 'string' || !/^[a-z0-9-]+$/.test(item.help))) {
            errors.push(`${id}[${index}]: help — slug инструкции, например my-day`);
        }
    });
    return errors;
}

/** Записи из строки, вшитой при сборке. Битая строка — пустой журнал, а не падение страницы. */
export function parseEmbeddedReleaseNotes(json: string | undefined): ReleaseNote[] {
    if (!json) return [];
    try {
        const list = JSON.parse(json);
        return Array.isArray(list) ? (list as ReleaseNote[]) : [];
    } catch {
        return [];
    }
}

/**
 * Что показать человеку.
 * - Видел раньше (есть список просмотренных) — всё, чего нет в списке.
 * - Первый раз в этом браузере — только последний день выкатки: журнал за
 *   полтора месяца новому человеку ни к чему.
 */
export function pickUnseenReleaseNotes(notes: ReleaseNote[], seenIds: string[] | null): ReleaseNote[] {
    const sorted = [...notes].sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : b.date.localeCompare(a.date)));
    if (seenIds === null) {
        const latest = sorted[0]?.date;
        return latest ? sorted.filter((note) => note.date === latest) : [];
    }
    const seen = new Set(seenIds);
    return sorted.filter((note) => !seen.has(note.id));
}
