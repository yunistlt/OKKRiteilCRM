/**
 * «Мой день → что делать сейчас»: правила без базы.
 *
 * Решения владельца 10.12.2026 (docs/sales-rop/MY-DAY-NOW-PLAN.md):
 *
 *   1. Порядок блоков: горячие → прочие заявки → новые → отложено → развитие →
 *      тендеры (тендер — только если на сегодня стоит созвон).
 *   2. Внутри блока — дороже первым.
 *   3. Часовой пояс клиента: звонок показываем, только когда у клиента рабочее
 *      время.
 *   4. До обеда звонки, после — документы. Счёт на типовой товар без расчёта —
 *      сразу.
 *   5. Менеджер только продаёт: рекламации, производство, доставку не видит.
 *
 * Отработка = действие + итог записан + следующий шаг. Недозвон — «Дальше»,
 * заказ уходит на 30 минут и возвращается по кругу; третий недозвон закрывает его.
 *
 * Здесь только чистые функции: их проверяют тесты, а база и экран берут
 * решения отсюда.
 */

export type NowBlock = 'missed' | 'mail' | 'hot' | 'work' | 'new' | 'postponed' | 'development' | 'tender' | 'off';

/** Блоки по порядку. «off» — не работа менеджера, в очередь не попадает. */
/**
 * Порядок блоков: новые — сразу после горячих (владелец 11.12.2026).
 * Пропущенный звонок — выше всего (владелец 13.12.2026: «самая приоритетная,
 * самая горячая задача»). Тендеры — перед развитием клиентов (владелец
 * 13.12.2026: «они же отмечены как рабочие»), как и остальные: дата сегодня или просрочена.
 */
export const BLOCK_ORDER: Exclude<NowBlock, 'off'>[] = ['missed', 'mail', 'hot', 'new', 'work', 'postponed', 'tender', 'development'];

export const BLOCK_TITLES: Record<NowBlock, string> = {
    missed: 'Пропущенные звонки — перезвонить',
    mail: 'Письма клиентов — ответить',
    hot: 'Горячие — ближе всего к деньгам',
    work: 'Заявки в работе',
    new: 'Новые заявки',
    postponed: 'Отложенные',
    development: 'Развитие клиентов',
    tender: 'Тендеры',
    off: 'Не работа менеджера',
};

/**
 * Рабочий статус → блок «Моего дня». КАКИЕ статусы рабочие — решает галочка
 * «Рабочий» на доске статусов (status_settings.is_working, владелец 13.12.2026),
 * см. `blocksForWorking`; эта таблица только раскладывает их по блокам.
 * Поправка без выкатки — настройка бота `now_status_blocks` (JSON «код → блок»).
 */
export const DEFAULT_STATUS_BLOCKS: Record<string, NowBlock> = {
    availability: 'hot', // Договор СОГЛАСОВАН
    prepayed: 'hot', // Счёт на оплате
    raschet: 'hot', // Договор на согласовании
    'na-soglasovanii': 'work',
    'v-proscete': 'work',
    'ozidanie-tz': 'work',
    'novyi-1': 'new',
    'zapros-kontaktov': 'new',
    otlozeno: 'postponed',
    // Тендеры — рабочие статусы: в день и с датой на сегодня, и просроченные
    // (владелец 13.12.2026: «тендеры это рабочие статусы»), последним блоком.
    tender: 'tender',
    'ozhidanie-vykhoda-tendera': 'tender',
    'dubl-na-tender': 'tender',
    'tender-razmeshen': 'tender',
    // «Отмена: Дубль на тендер» (tender-s-dubliruyuschimi-zayavkami) — это
    // отмена, а не тендер: в план не идёт.
};


/**
 * Справочник блоков «Моего дня»: статус попадает в день, только если он
 * рабочий на доске статусов И разложен по блоку в таблице. Снял галочку
 * «Рабочий» — заказ ушёл из дня. Рабочий без блока (тендеры — решение
 * владельца 13.12.2026) в день не идёт.
 */
export function blocksForWorking(working: Iterable<string>, map: Record<string, NowBlock>): Record<string, NowBlock> {
    const out: Record<string, NowBlock> = {};
    for (const code of Array.from(working)) {
        const b = map[code];
        if (b && b !== 'off') out[code] = b;
    }
    return out;
}

const LONG_PLAY = new Set(['development', 'reactivation', 'client_touch']);

/** Блок задачи: работа вдолгую — по причине задачи, остальное — по живому статусу заказа. */
export function blockFor(params: {
    statusCode: string | null | undefined;
    reasonCode?: string | null;
    map?: Record<string, NowBlock>;
}): NowBlock {
    if (params.reasonCode && LONG_PLAY.has(params.reasonCode)) return 'development';
    const map = params.map ?? DEFAULT_STATUS_BLOCKS;
    return map[String(params.statusCode ?? '')] ?? 'off';
}

export type NowSettings = {
    /** Граница «звонки / документы», часы:минуты по Москве. */
    callsUntil: string;
    /** Рабочее время клиента по его местным часам. */
    clientFrom: number;
    clientTo: number;
    /** Через сколько минут заказ после недозвона возвращается. */
    noAnswerReturnMinutes: number;
    /** Сколько недозвонов закрывают заказ на сегодня. */
    noAnswerLimit: number;
    /** Конец рабочего дня по Москве: после него новых порций просрочек не даём. */
    dayEnd: string;
    /** Показывать блок «Развитие клиентов» (владелец 13.12.2026: пока выключен). */
    developmentEnabled: boolean;
    /** Сколько заказов всего в дне; сверх — отрезаются тендеры. */
    dayMax: number;
    /**
     * Временно (владелец 14.12.2026): со скольких пунктов отработки из трёх
     * открывается «Дальше». 3 — правило выключено, нужны все три.
     */
    partialNextMin: number;
};

export const DEFAULT_NOW_SETTINGS: NowSettings = {
    callsUntil: '13:00',
    clientFrom: 9,
    clientTo: 18,
    /** Владелец 14.12.2026: недозвон — «Дальше», заказ возвращается через 30 минут. */
    noAnswerReturnMinutes: 30,
    noAnswerLimit: 3,
    dayEnd: '18:00',
    developmentEnabled: false,
    dayMax: 50,
    partialNextMin: 2,
};

/**
 * Состав дня (владелец 13.12.2026): «Развитие клиентов» убираем, пока
 * менеджер учится работать по дню; всего в дне не больше dayMax — сверх
 * отрезаем тендеры. Остаются тендеры на сегодня, затем с наименьшей
 * просрочкой; отработанные и взятый в работу не трогаем — они уже в счёте.
 * Отработанный тендер (дата сдвинута) уходит, завтра встаёт следующий.
 */
export function fitDay<T extends { key: string; block: NowBlock; done: boolean; contactDate: string | null }>(
    cards: T[],
    s: Pick<NowSettings, 'developmentEnabled' | 'dayMax'>,
    date: string,
    keepKey: string | null = null,
): T[] {
    const shown = s.developmentEnabled ? cards : cards.filter((c) => c.block !== 'development');
    if (!(s.dayMax > 0) || shown.length <= s.dayMax) return shown;
    const pinned = (c: T) => c.block !== 'tender' || c.done || c.key === keepKey;
    const room = Math.max(0, s.dayMax - shown.filter(pinned).length);
    const keep = new Set(
        shown
            .filter((c) => !pinned(c))
            .sort((a, b) => {
                const at = a.contactDate === date ? 0 : 1;
                const bt = b.contactDate === date ? 0 : 1;
                // Затем самые свежие просрочки (владелец 13.12.2026: «с наименьшей просрочкой»).
                return at - bt || String(b.contactDate ?? '').localeCompare(String(a.contactDate ?? ''));
            })
            .slice(0, room)
            .map((c) => c.key),
    );
    return shown.filter((c) => pinned(c) || keep.has(c.key));
}

/** Минуты от полуночи по московским часам. */
export function moscowMinutes(now: Date): number {
    const msk = new Date(now.getTime() + 3 * 3600e3);
    return msk.getUTCHours() * 60 + msk.getUTCMinutes();
}

export function parseClock(value: string): number {
    const [h, m] = String(value).split(':').map((x) => Number(x));
    return (Number.isFinite(h) ? h : 13) * 60 + (Number.isFinite(m) ? m : 0);
}

export function formatClock(minutes: number): string {
    const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export type ClientClock = {
    /** Смещение от Москвы, null — пояс не известен. */
    shift: number | null;
    /** Местное время клиента «ЧЧ:ММ» или null. */
    local: string | null;
    /** Можно ли звонить сейчас. Пояс не известен — считаем, что можно. */
    open: boolean;
    /** До конца рабочего дня клиента меньше двух часов — звонить раньше прочих. */
    closesSoon: boolean;
    /** Когда у клиента начнётся рабочий день, по Москве «ЧЧ:ММ». */
    opensAtMoscow: string | null;
};

export function clientClock(shift: number | null, nowMoscowMinutes: number, s: NowSettings): ClientClock {
    if (shift === null) {
        return { shift: null, local: null, open: true, closesSoon: false, opensAtMoscow: null };
    }
    const local = nowMoscowMinutes + shift * 60;
    const localInDay = ((local % 1440) + 1440) % 1440;
    const from = s.clientFrom * 60;
    const to = s.clientTo * 60;
    const open = localInDay >= from && localInDay < to;
    return {
        shift,
        local: formatClock(localInDay),
        open,
        closesSoon: open && to - localInDay <= 120,
        opensAtMoscow: formatClock(from - shift * 60),
    };
}

/** Три части отработки звонка. */
export type DoneParts = {
    /** Разговор по заказу сегодня (или письмо — для документа). */
    action: boolean;
    /** Итог записан в заказ. */
    note: boolean;
    /** Следующий шаг: дата в будущем, смена статуса или отказ. */
    step: boolean;
};

/**
 * Что за дело в карточке.
 *  call — звонок по заказу (разговор, итог, следующий шаг);
 *  doc  — отправить документ;
 *  task — задача из карточки заказа, из-за которой заказ встал в день
 *         (владелец 14.12.2026, заказ 53399): менеджер работает с самой
 *         задачей — выполнил, перенёс или поправил, звонок не обязателен.
 */
export type ItemKind = 'call' | 'doc' | 'task';

export type QueueItem = {
    key: string;
    kind: ItemKind;
    block: Exclude<NowBlock, 'off'>;
    amount: number;
    /** Дата следующего контакта (ГГГГ-ММ-ДД): порядок тендеров. */
    contactDate?: string | null;
    parts: DoneParts;
    noAnswers: number;
    /** Время последнего недозвона, ISO. */
    lastNoAnswerAt: string | null;
    /** «Не могу сейчас»: заказ уходит в конец очереди. */
    deferred: boolean;
    clock: ClientClock;
    /** Документ, который нужно отправить сразу (типовой счёт без расчёта). */
    urgentDoc?: boolean;
    /**
     * «Перезвонить позже»: время, ISO, на которое менеджер сам назначил звонок
     * (после КП, «перезвоните через час»). До него заказа в работе нет, в это
     * время он встаёт первым.
     */
    callBackAt?: string | null;
    /** Клиент развития вернулся в день, который менеджер назначил сам: первым в блоке. */
    dueByDate?: boolean;
    /** Дата создания заказа (ГГГГ-ММ-ДД): внутри блока свежие первыми. */
    createdDate?: string | null;
    /**
     * Сегодня уже нажали «Дальше», не сделав всех трёх пунктов: заказ вернулся
     * в конец дня на доработку и второй раз «Дальше» не откроет, пока не
     * сделано всё (владелец 14.12.2026).
     */
    rework?: boolean;
    /** Передан Семёну или Василисе и ещё не готов: менеджеру не выдаём. Строка — что сейчас происходит. */
    delegatedWait?: string | null;
    /**
     * Клиент прислал письмо по заказу — ответить сразу (Гордеева, 15.12.2026).
     * Закрывает только письмо клиенту; «Отвечу позже» ставит `callBackAt`.
     */
    mail?: { receivedAt: string };
    /**
     * Задача «перезвонить» по пропущенному звонку (владелец 13.12.2026). Своя
     * отработка: закрывается сама разговором с номером или исчерпанием попыток
     * дозвона; ждёт следующей попытки через `callBackAt`.
     */
    missed?: {
        state: 'open' | 'talked' | 'gave_up' | 'skipped';
        /** Когда клиент звонил последний раз, ISO: несколько пропущенных — свежий первым. */
        missedAt: string;
        phone: string;
        attempts: number;
        lastAttemptAt: string | null;
    };
};

/**
 * Недозвоны по звонкам без ответа — без кнопок, менеджер просто звонит.
 *
 * Три гудка подряд за минуту — это одна попытка, а не три недозвона: второй
 * недозвон засчитывается только после того, как заказ вернулся (прошло время
 * возврата). Иначе два набора подряд закрывали бы заказ, не дав клиенту шанса.
 */
export function countNoAnswers(times: string[], s: NowSettings, takes: string[] = []): { count: number; last: string | null } {
    const sorted = times.map((t) => new Date(t).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
    // Заказ снова выдан на экран (в том числе раньше времени — по кругу
    // отложенных): звонок после этого — новая попытка, даже если с прошлой
    // прошло меньше времени возврата.
    const takeTimes = takes.map((t) => new Date(t).getTime()).filter(Number.isFinite);
    let count = 0;
    let last: number | null = null;
    for (const t of sorted) {
        const reissued = last !== null && takeTimes.some((k) => k > (last as number) && k <= t);
        if (last === null || reissued || t - last >= s.noAnswerReturnMinutes * 60e3) {
            count += 1;
            last = t;
        }
    }
    return { count, last: last === null ? null : new Date(last).toISOString() };
}

/** Событие «Моего дня» в том виде, в каком его читают правила. */
export type NowEventLite = { id: number; kind: string; payload?: { key?: unknown } | null; created_at?: string | null };

/** Последний взятый заказ, когда он выдан и нажато ли по нему «Дальше». */
export function takenState(ev: NowEventLite[]): { takenKey: string | null; takenAt: string | null; nextPressed: boolean } {
    const lastTake = [...ev].reverse().find((e) => e.kind === 'take');
    const takenKey = lastTake ? String(lastTake.payload?.key ?? '') : null;
    const takenAt = lastTake?.created_at ? String(lastTake.created_at) : null;
    const nextPressed = Boolean(
        lastTake && ev.some((e) => e.kind === 'next' && String(e.payload?.key ?? '') === takenKey && e.id > lastTake.id),
    );
    return { takenKey, takenAt, nextPressed };
}

/**
 * Взятый заказ, которого уже нет в составе дня, — его надо подтянуть отдельно.
 *
 * Одно правило для всех (владелец 11.12.2026): взятый заказ остаётся на
 * экране, пока не отработан или не нажато «Дальше». Заказ из выборки «дата
 * контакта сегодня» пропадал из неё, как только дату переносили вперёд, и
 * карточка сама перескакивала на следующий заказ без разговора с клиентом.
 */
export function heldOrderId(ev: NowEventLite[], dayOrderIds: Set<number>): number | null {
    const { takenKey, nextPressed } = takenState(ev);
    if (!takenKey || nextPressed) return null;
    const m = /^order:(\d+)$/.exec(takenKey);
    if (!m) return null;
    const id = Number(m[1]);
    return dayOrderIds.has(id) ? null : id;
}

/**
 * Заказы, которые менеджер сегодня брал в работу и которых уже нет в составе
 * дня, — их тоже надо подтянуть.
 *
 * Жалоба Гордеевой 14.12.2026: «почему выполнено 5 из 50, как и было днём».
 * Состав дня считается заново при каждом открытии: дата контакта сегодня или
 * прошла, задача в карточке, план ИИ-РОПа. Менеджер отработал заказ, перенёс
 * дату вперёд, нажал «Дальше» — и заказ выпадал из дня целиком: ни в
 * сделанном, ни в очереди. За 14.12 у неё так пропало больше 20 отработанных
 * заказов, а «сделано» стояло на 5–6.
 *
 * Взятый сегодня заказ остаётся в дне и считается по своему итогу: отработан —
 * в сделанном, нет — в очереди на доработку.
 */
export function takenTodayOrderIds(ev: NowEventLite[], dayOrderIds: Set<number>): number[] {
    const ids = new Set<number>();
    for (const e of ev) {
        if (e.kind !== 'take') continue;
        const m = /^order:(\d+)$/.exec(String(e.payload?.key ?? ''));
        if (!m) continue;
        const id = Number(m[1]);
        if (id > 0 && !dayOrderIds.has(id)) ids.add(id);
    }
    return Array.from(ids);
}

/** Правка заказа из истории: поле и новое значение (JSON строкой). */
export type SelfEdit = { orderId: number; field: string; newValue: string | null };

/**
 * Чем менеджер сам закрыл взятый сегодня заказ, который после этого ушёл из
 * его дня: отменил (дубль, согласование отмены, отказ) или передал коллеге.
 * null — закрыл не он, в «Сделано» не идёт.
 *
 * Лена 15.12.2026: одну заявку передала, вторую после звонка отправила на
 * отмену, а в «Моём дне» стояло «сделано 0». Смотрим на новое значение, а не
 * просто на поле: при заведении заявки история тоже пишет статус и менеджера
 * от имени того, кому она досталась.
 */
export function closedBySelf(
    edits: SelfEdit[],
    orderId: number,
    managerId: number,
    isOff: (statusCode: string) => boolean,
): 'status' | 'handover' | null {
    const value = (e: SelfEdit): any => {
        try { return JSON.parse(String(e.newValue ?? '')); } catch { return null; }
    };
    const own = edits.filter((e) => e.orderId === orderId);
    if (own.some((e) => {
        const id = Number(e.field === 'manager' ? value(e)?.id : 0);
        return id > 0 && id !== managerId;
    })) return 'handover';
    if (own.some((e) => {
        const code = e.field === 'status' ? value(e)?.code : null;
        return Boolean(code) && isOff(String(code));
    })) return 'status';
    return null;
}

/** Отработан ли заказ. */
/**
 * Переносить ли несделанную задачу на новый день. Дата следующего контакта
 * сегодня или позже — нет: заказ встанет в «Мой день» по своей дате
 * (владелец 14.12.2026). Даты нет или она прошла — переносим.
 */
export function carriesOver(contactDate: string | null | undefined, day: string): boolean {
    const d = String(contactDate ?? '').slice(0, 10);
    return !/^\d{4}-\d{2}-\d{2}$/.test(d) || d < day;
}

export function isDone(item: Pick<QueueItem, 'kind' | 'parts' | 'noAnswers' | 'missed' | 'mail'>, s: NowSettings): boolean {
    if (item.missed) return item.missed.state !== 'open';
    if (item.mail) return item.parts.action;
    if (item.kind === 'doc' || item.kind === 'task') return item.parts.action;
    if (item.noAnswers >= s.noAnswerLimit) return true;
    return item.parts.action && item.parts.note && item.parts.step;
}

/**
 * Можно ли вместо разговора отправить письмо (владелец 14.12.2026). Новая
 * заявка («Новый», «Заявка квалифицирована» — блок «Новые») — только звонок:
 * клиента надо услышать. Дальше по воронке (просчёт, согласование, счёт,
 * отложено, тендер) действие — звонок или письмо клиенту по заказу.
 * Развитие клиентов считает письмо из карточки клиента само, своим правилом.
 */
export function mailCountsAsAction(block: NowBlock): boolean {
    return block === 'hot' || block === 'work' || block === 'postponed' || block === 'tender';
}

/**
 * Что нужно сделать до кнопки «Дальше» — для подсказки менеджеру на экране.
 * Те же условия, что в isDone: менеджер видит, что уже засчитано, а чего нет
 * (11.12.2026: менеджер «застряла», не зная, что не хватает комментария).
 */
export function doneChecklist(
    item: Pick<QueueItem, 'kind' | 'block' | 'parts' | 'missed' | 'mail'> & { byMail?: boolean },
): Array<{ label: string; ok: boolean }> {
    if (item.missed) {
        return [{ label: `Перезвонить на ${item.missed.phone} — задача закроется сама после разговора`, ok: item.parts.action }];
    }
    if (item.mail) return [{ label: 'Ответ клиенту письмом', ok: item.parts.action }];
    if (item.kind === 'doc') return [{ label: 'Документ отправлен клиенту', ok: item.parts.action }];
    if (item.kind === 'task') return [{ label: TASK_ACTION_LABEL, ok: item.parts.action }];
    const action = {
        label: item.byMail
            ? 'Письмо клиенту'
            : mailCountsAsAction(item.block) ? 'Разговор или письмо клиенту' : 'Разговор с клиентом',
        ok: item.parts.action,
    };
    if (item.block === 'development') {
        return [action, { label: 'Итог: задача с датой, новый заказ или дата следующего контакта', ok: item.parts.step }];
    }
    return [
        action,
        { label: 'Комментарий в заказе', ok: item.parts.note },
        { label: 'Следующий шаг: дата следующего контакта позже сегодня или новый статус', ok: item.parts.step },
    ];
}

/** Что закрывает задачу из карточки заказа — экран и справка. */
export const TASK_ACTION_LABEL = 'Действие с задачей: выполнена, перенесена на другой срок или изменена';

/**
 * Задачу из карточки сегодня трогали руками: отметили, перенесли, поправили
 * текст. Создание задачи действием не считается — поэтому правка должна быть
 * позже создания.
 */
export function taskTouchedToday(t: { created_at?: string | null; updated_at?: string | null }, dayStartIso: string): boolean {
    const upd = new Date(String(t.updated_at ?? '')).getTime();
    const created = new Date(String(t.created_at ?? '')).getTime();
    if (!Number.isFinite(upd) || upd < new Date(dayStartIso).getTime()) return false;
    return !Number.isFinite(created) || upd - created > 1000;
}

/** Часть отработки звонка, человеческими словами (для экрана и разбора). */
export const PART_LABELS: Record<keyof DoneParts, string> = {
    action: 'разговор или письмо клиенту',
    note: 'комментарий в заказе',
    step: 'следующий шаг',
};

/** Каких пунктов отработки не хватает. */
export function missingParts(parts: DoneParts): Array<keyof DoneParts> {
    return (['action', 'note', 'step'] as const).filter((k) => !parts[k]);
}

/**
 * Временное правило (владелец 14.12.2026): «Дальше» открывается, когда
 * сделано 2 пункта из 3, — менеджер не застревает на заказе. Заказ при этом
 * не отработан: он возвращается в конец дня на доработку, и второй раз
 * неполным «Дальше» уже не пройти. Какого пункта не хватило, пишется в
 * событие «Дальше» — по нему видно, где сбой.
 *
 * Только для обычного звонка по заказу: пропущенные, документы и развитие
 * закрываются своими правилами.
 */
export function partialNext(
    item: Pick<QueueItem, 'kind' | 'block' | 'parts' | 'noAnswers' | 'missed' | 'mail' | 'rework'>,
    s: Pick<NowSettings, 'partialNextMin' | 'noAnswerLimit'>,
): boolean {
    if (item.missed || item.mail || item.kind !== 'call' || item.block === 'development' || item.rework) return false;
    if (s.partialNextMin >= 3) return false;
    if (isDone({ ...item, missed: undefined }, s as NowSettings)) return false;
    return 3 - missingParts(item.parts).length >= s.partialNextMin;
}

/** Ушёл ли заказ «подождать» после недозвона. */
export function waitingAfterNoAnswer(
    item: Pick<QueueItem, 'noAnswers' | 'lastNoAnswerAt'>,
    now: Date,
    s: NowSettings,
): boolean {
    if (!item.noAnswers || !item.lastNoAnswerAt) return false;
    const back = new Date(item.lastNoAnswerAt).getTime() + s.noAnswerReturnMinutes * 60e3;
    return back > now.getTime();
}

/** Ждёт назначенного перезвона: время ещё не пришло. */
export function waitingCallBack(item: Pick<QueueItem, 'callBackAt'>, now: Date): boolean {
    if (!item.callBackAt) return false;
    const at = new Date(item.callBackAt).getTime();
    return Number.isFinite(at) && at > now.getTime();
}

/** Время назначенного перезвона пришло. */
export function callBackDue(item: Pick<QueueItem, 'callBackAt'>, now: Date): boolean {
    return Boolean(item.callBackAt) && !waitingCallBack(item, now);
}

/**
 * Очередь: в каком порядке брать заказы прямо сейчас.
 *
 * Ярусы сверху вниз:
 *  −2 — пропущенный звонок: перезвонить следующим делом (владелец 13.12.2026),
 *       в любое время и при любом поясе клиента — он сам только что звонил;
 *  −1 — пришло время перезвона, который менеджер назначил сам (обещан клиенту);
 *  −0,5 — письмо клиента без ответа: раньше плановой работы, в любые часы клиента;
 *   0 — счёт на типовой товар (сразу, в любое время);
 *   1 — основная работа текущей части дня (до обеда звонки, после — документы);
 *   2 — вторая часть (после обеда звонки, до обеда документы);
 *   3 — звонки, которым сейчас нельзя: у клиента нерабочее время;
 *   4 — «не могу сейчас»;
 *   5 — ждут возврата после недозвона или назначенного перезвона;
 *   6 — переданы Семёну или Василисе и ещё не готовы.
 * Внутри яруса — блок, потом «у клиента скоро конец дня», потом сумма.
 */
export function orderQueue<T extends QueueItem>(items: T[], now: Date, s: NowSettings): T[] {
    const afterLunch = moscowMinutes(now) >= parseClock(s.callsUntil);
    const tier = (x: T): number => {
        if (x.delegatedWait) return 6;
        if (x.missed) return waitingCallBack(x, now) ? 5 : -2;
        if (waitingAfterNoAnswer(x, now, s) || waitingCallBack(x, now)) return 5;
        if (x.mail) return -0.5;
        if (callBackDue(x, now)) return -1;
        if (x.deferred) return 4;
        // Возврат на доработку — после всей работы дня.
        if (x.rework) return 4.5;
        if (x.kind === 'doc') {
            if (x.urgentDoc) return 0;
            return afterLunch ? 1 : 2;
        }
        // Задача из карточки — не обязательно звонок: часы клиента её не держат.
        if (x.kind === 'task') return afterLunch ? 2 : 1;
        if (!x.clock.open) return 3;
        return afterLunch ? 2 : 1;
    };
    const blockRank = (x: T) => BLOCK_ORDER.indexOf(x.block);
    return items
        .filter((x) => !isDone(x, s))
        .sort((a, b) =>
            tier(a) - tier(b)
            // Несколько пропущенных — по времени звонка, свежий первым.
            || String(b.missed?.missedAt ?? '').localeCompare(String(a.missed?.missedAt ?? ''))
            // Письма — кто написал раньше, тому раньше и отвечаем.
            || String(a.mail?.receivedAt ?? '').localeCompare(String(b.mail?.receivedAt ?? ''))
            // Перезвоны — по назначенному времени: раньше обещали — раньше звоним.
            || String(a.callBackAt ?? '').localeCompare(String(b.callBackAt ?? ''))
            || blockRank(a) - blockRank(b)
            // Клиенту обещали позвонить именно сегодня — раньше остальных в развитии.
            || Number(b.dueByDate ?? false) - Number(a.dueByDate ?? false)
            || Number(b.clock.closesSoon) - Number(a.clock.closesSoon)
            // Тендеры — с наименьшей просрочкой первыми (владелец 13.12.2026).
            || (a.block === 'tender' && b.block === 'tender'
                ? String(b.contactDate ?? '').localeCompare(String(a.contactDate ?? ''))
                : 0)
            // Внутри блока — свежие заявки первыми (владелец 11.12.2026), в один
            // день — дороже первым.
            || String(b.createdDate ?? '').localeCompare(String(a.createdDate ?? ''))
            || b.amount - a.amount,
        );
}

/**
 * Какой заказ сейчас в работе.
 *
 * Взятый заказ не меняется, пока не отработан: иначе карточка прыгала бы при
 * каждом обновлении, и человек бросал бы разговор на середине. Исключения —
 * недозвон, «не могу сейчас» и «перезвонить позже»: их менеджер нажал сам.
 */
export function pickCurrent<T extends QueueItem>(all: T[], takenKey: string | null, now: Date, s: NowSettings): T | null {
    // Переданный Семёну или Василисе не выдаём: двое сразу клиента не беспокоят.
    const ordered = all.filter((x) => !x.delegatedWait);
    if (takenKey) {
        const taken = ordered.find((x) => x.key === takenKey);
        if (taken && !taken.deferred && !waitingAfterNoAnswer(taken, now, s) && !waitingCallBack(taken, now)) return taken;
    }
    const first = ordered[0] ?? null;
    if (!first) return null;
    const waits = (x: T) => waitingAfterNoAnswer(x, now, s) || waitingCallBack(x, now);
    if (!waits(first)) return first;
    /**
     * Всё, что осталось, ждёт своего времени (недозвон, перезвон). Простоя не
     * держим: отложенные идут по кругу, с того, чьё время ближе (владелец
     * 11.12.2026). Взятый из круга остаётся на экране, пока по нему не
     * позвонили и не нажали «Дальше».
     */
    if (takenKey) {
        const taken = ordered.find((x) => x.key === takenKey);
        if (taken && waits(taken)) return taken;
    }
    return [...ordered].filter(waits).sort((a, b) => returnAt(a, s) - returnAt(b, s))[0] ?? null;
}

/** Когда отложенный заказ вернётся сам: позже из «недозвон + 2 часа» и «перезвонить в». */
export function returnAt(item: Pick<QueueItem, 'lastNoAnswerAt' | 'callBackAt'>, s: NowSettings): number {
    const noAnswer = item.lastNoAnswerAt ? new Date(item.lastNoAnswerAt).getTime() + s.noAnswerReturnMinutes * 60e3 : 0;
    const callBack = item.callBackAt ? new Date(item.callBackAt).getTime() : 0;
    return Math.max(noAnswer || 0, Number.isFinite(callBack) ? callBack : 0);
}

/** Причина, почему заказ стоит именно здесь, — человеческими словами. */
export function whyHere(item: QueueItem, now: Date, s: NowSettings): string | null {
    if (item.delegatedWait) return item.delegatedWait;
    if (item.missed) {
        if (waitingCallBack(item, now)) {
            const at = new Date(item.callBackAt as string);
            const day = (d: Date) => new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
            const when = day(at) === day(now)
                ? formatClock(moscowMinutes(at))
                : `${day(at).slice(8, 10)}.${day(at).slice(5, 7)} ${formatClock(moscowMinutes(at))}`;
            return item.missed.attempts > 0
                ? `Не дозвонились — следующая попытка в ${when} по Москве`
                : `Звонил в нерабочее время — перезвонить в ${when} по Москве`;
        }
        return 'Пропущенный звонок — перезвонить следующим делом';
    }
    if (item.mail) {
        return waitingCallBack(item, now)
            ? `Ответите позже — письмо вернётся в ${formatClock(moscowMinutes(new Date(item.callBackAt as string)))} по Москве`
            : 'Клиент написал письмо — ответьте';
    }
    if (waitingAfterNoAnswer(item, now, s)) {
        const back = new Date(new Date(item.lastNoAnswerAt as string).getTime() + s.noAnswerReturnMinutes * 60e3);
        return `Недозвон — вернётся в ${formatClock(moscowMinutes(back))}`;
    }
    if (item.callBackAt && (waitingCallBack(item, now) || callBackDue(item, now))) {
        const at = formatClock(moscowMinutes(new Date(item.callBackAt)));
        return waitingCallBack(item, now)
            ? `Перезвонить позже — вернётся в ${at} по Москве`
            : `Перезвон назначен на ${at} по Москве`;
    }
    if (item.deferred) return 'Отложен вами «не могу сейчас» — в конце очереди';
    if (item.kind === 'call' && !item.clock.open) {
        return `У клиента ${item.clock.local} — звонить с ${item.clock.opensAtMoscow} по Москве`;
    }
    if (item.kind === 'call' && item.clock.closesSoon) return `У клиента ${item.clock.local} — скоро конец рабочего дня`;
    return null;
}

/** Одна формулировка правила отработки — экран, справка и база знаний. */
export const NOW_DONE_RULE =
    'Заказ отработан, когда есть разговор с клиентом (по новой заявке — только звонок, дальше по воронке '
    + 'вместо разговора можно письмо по заказу), итог записан в заказ и стоит следующий шаг: '
    + 'дата следующего контакта, смена статуса или отказ с причиной. '
    + 'Три недозвона за день тоже закрывают заказ. '
    + 'Письмо клиента закрывает только ответ письмом. '
    + 'Заказ, вставший в день только из-за задачи в его карточке, закрывает любое действие с этой задачей: '
    + 'выполнена, перенесена на другой срок или изменена.';

/**
 * Счётчик дня в полосе над экраном (просьба ОП 11.12.2026: «сколько на
 * сегодня, сколько сделано, сколько осталось — чтобы понимать, когда откроются
 * Заказы»). Считаем ровно то, по чему открываются «Заказы».
 */
export type DayProgress = { planRead: boolean; total: number; done: number; left: number };

export function dayProgressOf(day: {
    planRead: boolean;
    queue: unknown[];
    done: unknown[];
}): DayProgress {
    const left = day.queue.length;
    const done = day.done.length;
    return { planRead: day.planRead, total: left + done, done, left };
}

/**
 * «Перезвонить позже» — только после настоящих попыток (владелец 11.12.2026):
 * либо сегодня уже был разговор с клиентом, либо сегодня набран каждый его
 * номер. Без этого кнопкой откладывали заказы, не позвонив ни разу (Матвеева,
 * 11.12.2026: 18 переносов, звонков по ним не было).
 *
 * Номер считается набранным, если сегодня был исходящий на него (по последним
 * 10 цифрам), с ответом или без.
 */
export function callLaterGate(params: {
    phones: string[];
    dialedKeys: Set<string>;
    talked: boolean;
}): { allowed: boolean; phones: Array<{ number: string; dialed: boolean }>; hint: string | null } {
    const key = (v: string) => v.replace(/\D/g, '').slice(-10);
    const phones = params.phones.map((number) => ({ number, dialed: params.dialedKeys.has(key(number)) }));
    if (params.talked) return { allowed: true, phones, hint: null };
    if (phones.length === 0) return { allowed: true, phones, hint: null };
    const left = phones.filter((p) => !p.dialed).map((p) => p.number);
    if (left.length === 0) return { allowed: true, phones, hint: null };
    return {
        allowed: false,
        phones,
        hint: phones.length === 1
            ? `Сначала позвоните клиенту: ${left[0]}`
            : `Сначала наберите все номера клиента. Не набраны: ${left.join(', ')}`,
    };
}

/**
 * Окно для «Перезвонить позже», минуты от полуночи по Москве (владелец
 * 11.12.2026: звонок в нерабочее время назначить нельзя). Нерабочее — и наше
 * (после конца рабочего дня отдела), и клиента (вне его рабочих часов по его
 * часовому поясу; пояс не известен — ограничивает только наш день).
 */
export function callLaterWindow(shift: number | null, s: NowSettings): { from: number; to: number } {
    const dayEnd = parseClock(s.dayEnd);
    if (shift === null) return { from: 0, to: dayEnd };
    return {
        from: Math.max(0, s.clientFrom * 60 - shift * 60),
        to: Math.min(dayEnd, s.clientTo * 60 - shift * 60),
    };
}

/** Почему это время не годится — или null, если годится. Время — по Москве. */
export function callLaterTimeError(atMsk: number, nowMsk: number, w: { from: number; to: number }): string | null {
    if (atMsk <= nowMsk) return 'Это время уже прошло — выберите позже';
    if (w.to <= Math.max(w.from, nowMsk)) return 'Сегодня рабочее время для звонка этому клиенту закончилось. Поставьте дату следующего контакта';
    if (atMsk < w.from || atMsk >= w.to) {
        return `Это нерабочее время. Звонить можно с ${formatClock(Math.max(w.from, nowMsk))} до ${formatClock(w.to)} по Москве`;
    }
    return null;
}

/** Исходящий звонок дня для кнопки «Не дозвонились»: кому, когда, был ли разговор. */
export type DialedCall = { key: string; startedAt: string; talk: boolean };

/**
 * Кнопка «Не дозвонились» (владелец 14.12.2026): активна, только если звонок
 * на самом деле был — исходящий в Телфине на номер клиента после того, как
 * карточка открылась, и без разговора. Сам звонок к заказу может и не
 * привязаться — кнопка смотрит на номер, а не на привязку.
 */
export function noAnswerGate(p: { phones: string[]; calls: DialedCall[]; since: string | null }): { allowed: boolean; hint: string | null } {
    const key = (v: string) => v.replace(/\D/g, '').slice(-10);
    const keys = new Set(p.phones.map(key).filter((k) => k.length === 10));
    if (!keys.size) return { allowed: false, hint: 'У клиента нет номера телефона' };
    const since = p.since ? new Date(p.since).getTime() : 0;
    const mine = p.calls.filter((c) => keys.has(c.key) && new Date(c.startedAt).getTime() >= since);
    if (mine.some((c) => c.talk)) return { allowed: false, hint: 'С клиентом был разговор — запишите итог и следующий шаг' };
    if (!mine.length) return { allowed: false, hint: 'Станет активной после звонка клиенту. Звонок доходит из Телфина за 1–3 минуты' };
    return { allowed: true, hint: null };
}

/** Через сколько минут возвращается письмо клиента после «Отвечу позже». */
export const MAIL_LATER_MINUTES = 60;
