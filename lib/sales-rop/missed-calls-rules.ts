/**
 * Неотвеченный входящий → задача «перезвонить»: правила без базы.
 *
 * ТЗ владельца 13.12.2026 (docs/sales-rop/MISSED_CALLS_TZ.md): человек
 * позвонил и не дозвонился — звонок тут же встаёт в план дня менеджера и
 * проходит дозвон, пока с человеком не поговорят. Заявка не должна зависеть
 * от того, вспомнит ли менеджер перезвонить.
 *
 * Здесь только чистые функции: их проверяют тесты, база и экран берут
 * решения отсюда.
 */
import { didConnect, hasRecording } from '@/lib/telphin-call-outcome';
import { isDialablePhone } from '@/lib/callback-hours';

/** Последние 10 цифр — ключ номера, не зависящий от «8» / «+7», скобок и дефисов. */
export function phoneKey(phone: string | null | undefined): string | null {
    const d = String(phone ?? '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : null;
}

/** Номер для человека: +7 981 027-73-05. */
export function formatPhone(phone: string | null | undefined): string {
    const d = String(phone ?? '').replace(/\D/g, '');
    const ten = d.length === 11 && (d[0] === '7' || d[0] === '8') ? d.slice(1) : d.length === 10 ? d : null;
    if (!ten) return String(phone ?? '');
    return `+7 ${ten.slice(0, 3)} ${ten.slice(3, 6)}-${ten.slice(6, 8)}-${ten.slice(8)}`;
}

export type RawCallLite = {
    telphin_call_id: string;
    direction: string | null;
    from_number?: string | null;
    to_number?: string | null;
    from_number_normalized?: string | null;
    to_number_normalized?: string | null;
    started_at: string | null;
    recording_url?: string | null;
    raw_payload?: unknown;
    transcription_status?: string | null;
    /** Длительность звонка, секунды. */
    duration_sec?: number | null;
};

function legsOf(rawPayload: unknown): any[] {
    const cdr = (rawPayload as any)?.cdr;
    return Array.isArray(cdr) ? cdr : [];
}

/**
 * Входящий, где никто не взял трубку.
 *
 * Звонок приходит в два захода: сначала без ног и записи, потом с ними.
 * Без ног вывод «не дозвонились» — догадка по неполным данным, поэтому такой
 * звонок не считаем: следующая подкачка принесёт его целиком.
 */
export function isMissedIncoming(call: RawCallLite): boolean {
    if (String(call.direction ?? '') !== 'incoming') return false;
    if (!legsOf(call.raw_payload).length) return false;
    if (hasRecording(call.raw_payload, call.recording_url)) return false;
    if (call.transcription_status === 'completed') return false;
    return !didConnect(call.raw_payload);
}

/** С клиентом поговорили: при соединении с живым человеком запись есть всегда. */
export function isTalk(call: RawCallLite): boolean {
    return call.transcription_status === 'completed' || hasRecording(call.raw_payload, call.recording_url);
}

/**
 * Пропущенный пришёл, пока с этим же номером шёл разговор (клиент набрал с
 * общей линии, пока говорил с менеджером): это не недозвон, перезванивать
 * некому. Случай 14.12.2026: задача «перезвонить» по звонку 07.12, который
 * пришёл на второй минуте разговора, неделю спустя держала «Мой день».
 */
export function talkingAt(missedAt: string, calls: RawCallLite[]): boolean {
    const at = new Date(missedAt).getTime();
    if (!Number.isFinite(at)) return false;
    return calls.some((c) => {
        const start = new Date(String(c.started_at)).getTime();
        const dur = Number(c.duration_sec ?? 0);
        return isTalk(c) && Number.isFinite(start) && dur > 0 && start <= at && start + dur * 1000 >= at;
    });
}

/** Номер клиента в звонке: у входящего — кто звонил, у исходящего — кому. */
export function clientNumberOf(call: RawCallLite): string | null {
    return String(call.direction ?? '') === 'outgoing'
        ? (call.to_number_normalized || call.to_number || null)
        : (call.from_number_normalized || call.from_number || null);
}

/** Добавочные, на которые шёл звонок: «12037*120@corp.telphin.ru» → «120». */
export function calledExtensions(rawPayload: unknown): string[] {
    const ext = (v: unknown): string | null => {
        const text = String(v ?? '').trim();
        if (!text) return null;
        const after = text.includes('*') ? text.split('*').pop()! : text;
        const digits = after.split('@')[0].replace(/\D/g, '');
        return digits && digits.length <= 4 ? digits : null;
    };
    const out = new Set<string>();
    for (const leg of legsOf(rawPayload)) {
        for (const v of [leg?.extension_name, leg?.dest_number, leg?.to_username]) {
            const e = ext(v);
            if (e) out.add(e);
        }
    }
    return Array.from(out);
}

/**
 * Почему по этому номеру задачу не ставим, или null — ставим.
 *
 * Внутренний, скрытый, короткий номер; номер из списка исключений (спам,
 * поставщики, перевозчики — настройка ИИ-РОПа); номер, который ИИ-РОП по
 * разбору прошлого разговора отнёс к поставщикам или перевозчикам.
 */
export function skipReason(params: {
    phone: string | null | undefined;
    ignoreKeys: Set<string>;
    notClientKeys?: Set<string>;
}): string | null {
    const raw = String(params.phone ?? '').trim();
    if (!raw || /anonym|unknown|private|скрыт/i.test(raw)) return 'Номер скрыт';
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 10) return 'Внутренний или короткий номер';
    if (!isDialablePhone(raw)) return 'Номер, на который не позвонить';
    const key = phoneKey(raw) as string;
    if (params.ignoreKeys.has(key)) return 'Номер в списке исключений (спам, поставщик, перевозчик)';
    if (params.notClientKeys?.has(key)) return 'Поставщик или перевозчик — по разбору прошлого разговора';
    return null;
}

/** Список номеров из настройки: через запятую, пробел или с новой строки. */
export function parsePhoneList(text: string | null | undefined): Set<string> {
    const out = new Set<string>();
    for (const part of String(text ?? '').split(/[,;\n]+/)) {
        const key = phoneKey(part);
        if (key) out.add(key);
    }
    return out;
}

/**
 * «Соседние» номера: совпадают первые `prefix` цифр из десяти, а сами номера
 * разные, и звонили рядом по времени. Это автообзвон: 07.12.2026 пять номеров
 * 904-953-34-xx и 933-091-90-7x звонили по три раза за несколько секунд.
 */
export function isNeighbour(a: string, b: string, prefix: number): boolean {
    if (!a || !b || a === b) return false;
    const n = Math.max(1, Math.min(9, Math.floor(prefix)));
    return a.slice(0, n) === b.slice(0, n);
}

export type RetryStep = number | 'morning';

export const DEFAULT_RETRY_STEPS: RetryStep[] = [15, 120, 'morning'];

/** «15,120,утро» → [15, 120, 'morning']. Битая настройка — шаги по умолчанию. */
export function parseRetrySteps(text: string | null | undefined): RetryStep[] {
    const parts = String(text ?? '').split(/[,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return DEFAULT_RETRY_STEPS;
    const out: RetryStep[] = [];
    for (const p of parts) {
        if (p === 'утро' || p === 'morning') { out.push('morning'); continue; }
        const n = Number(p);
        if (!Number.isFinite(n) || n < 0) return DEFAULT_RETRY_STEPS;
        out.push(Math.round(n));
    }
    return out;
}

/** Сколько всего попыток: первая — сразу, плюс по шагу на каждую следующую. */
export function totalAttempts(steps: RetryStep[]): number {
    return 1 + steps.length;
}

export type WorkHours = { startHour: number; endHour: number };

const MSK = 3 * 3600e3;

/** Рабочее время: будни, с startHour до endHour по Москве. */
export function isWorkTime(at: Date, h: WorkHours): boolean {
    const msk = new Date(at.getTime() + MSK);
    const day = msk.getUTCDay();
    if (day === 0 || day === 6) return false;
    const hour = msk.getUTCHours();
    return hour >= h.startHour && hour < h.endHour;
}

/** Начало рабочего дня (будни, startHour по Москве) не раньше `at`. */
export function nextWorkStart(at: Date, h: WorkHours): Date {
    const msk = new Date(at.getTime() + MSK);
    const start = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), h.startHour) - MSK);
    let candidate = start.getTime() >= at.getTime() ? start : new Date(start.getTime() + 24 * 3600e3);
    for (let i = 0; i < 7; i += 1) {
        const day = new Date(candidate.getTime() + MSK).getUTCDay();
        if (day !== 0 && day !== 6) break;
        candidate = new Date(candidate.getTime() + 24 * 3600e3);
    }
    return candidate;
}

/** Сейчас рабочее время — то же время; нет — начало следующего рабочего дня. */
export function workTimeFrom(at: Date, h: WorkHours): Date {
    return isWorkTime(at, h) ? at : nextWorkStart(at, h);
}

/**
 * Попытки дозвона — исходящие без ответа. Несколько наборов подряд (гудки,
 * второй номер, повтор через минуту) — одна попытка: следующая засчитывается,
 * только если с прошлой прошло не меньше `gapMinutes`.
 */
export function collapseAttempts(times: string[], gapMinutes = 5): { count: number; last: string | null } {
    const sorted = times.map((t) => new Date(t).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
    let count = 0;
    let last: number | null = null;
    for (const t of sorted) {
        if (last === null || t - last >= gapMinutes * 60e3) {
            count += 1;
            last = t;
        }
    }
    return { count, last: last === null ? null : new Date(last).toISOString() };
}

/**
 * Когда следующая попытка. null — попытки кончились, задача закрывается
 * итогом «не дозвонились».
 *
 *   • ещё ни одной — сразу (с небольшой паузой: человек мог перезвонить сам),
 *     а в нерабочее время — с начала следующего рабочего дня;
 *   • дальше — по шагам: минуты от прошлой попытки или «утро» следующего
 *     рабочего дня. Шаг, выпавший на нерабочее время, переносится на утро.
 */
export function nextAttemptAt(params: {
    attempts: number;
    lastAttemptAt: string | null;
    firstMissedAt: string;
    graceSeconds: number;
    steps: RetryStep[];
    hours: WorkHours;
}): Date | null {
    if (params.attempts <= 0 || !params.lastAttemptAt) {
        const first = new Date(new Date(params.firstMissedAt).getTime() + Math.max(0, params.graceSeconds) * 1000);
        return workTimeFrom(first, params.hours);
    }
    if (params.attempts >= totalAttempts(params.steps)) return null;
    const step = params.steps[params.attempts - 1];
    const last = new Date(params.lastAttemptAt);
    if (step === 'morning') {
        const msk = new Date(last.getTime() + MSK);
        const nextDay = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate() + 1) - MSK);
        return nextWorkStart(nextDay, params.hours);
    }
    return workTimeFrom(new Date(last.getTime() + step * 60e3), params.hours);
}

export type MissedState = 'open' | 'talked' | 'gave_up' | 'skipped';

/**
 * Заявку, которую завела сама задача, менеджер закрыл (спам, отмена) —
 * перезванивать больше некому, задача закрывается. Иначе она возвращалась
 * в «Мой день» по шагам дозвона уже после того, как заказ ушёл в спам
 * (Матвеева, 14.12.2026, №900915 — три раза за день).
 *
 * Только для заявки, заведённой по этому пропущенному: у известного клиента
 * отменённый старый заказ задачу не закрывает — звонок мог быть о новом
 * (владелец 14.12.2026). Рекламация и производство — не закрытие, там звонит
 * Василиса.
 */
export function closedByOrderStatus(params: {
    orderCreated: boolean;
    status: string | null | undefined;
    working: Set<string>;
    service: Set<string>;
}): boolean {
    if (!params.orderCreated) return false;
    const status = String(params.status ?? '');
    if (!status) return false;
    return !params.working.has(status) && !params.service.has(status);
}

/**
 * Состояние задачи по звонкам с этим номером после пропущенного: разговор
 * закрывает её, исходящие без ответа — попытки, кончились попытки — «не
 * дозвонились». Чистая функция: база только подаёт звонки.
 */
export function evaluateTask(params: {
    firstMissedAt: string;
    /** Последний пропущенный от клиента: позвонил снова после нашей попытки — звонить сейчас. */
    lastMissedAt?: string | null;
    calls: RawCallLite[];
    graceSeconds: number;
    steps: RetryStep[];
    hours: WorkHours;
}): {
    state: MissedState;
    talkCall: RawCallLite | null;
    attempts: number;
    lastAttemptAt: string | null;
    firstCallbackAt: string | null;
    nextAttemptAt: string | null;
} {
    const from = new Date(params.firstMissedAt).getTime();
    const after = params.calls
        .filter((c) => c.started_at && new Date(c.started_at).getTime() >= from)
        .sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));

    const talkCall = after.find(isTalk) ?? null;
    const outgoing = after.filter((c) => String(c.direction ?? '') === 'outgoing');
    const firstCallbackAt = outgoing[0]?.started_at ? String(outgoing[0].started_at) : null;
    const unanswered = outgoing
        .filter((c) => !isTalk(c))
        .filter((c) => !talkCall || String(c.started_at) < String(talkCall.started_at))
        .map((c) => String(c.started_at));
    const { count, last } = collapseAttempts(unanswered);

    if (talkCall) {
        return { state: 'talked', talkCall, attempts: count, lastAttemptAt: last, firstCallbackAt, nextAttemptAt: null };
    }
    const next = nextAttemptAt({
        attempts: count,
        lastAttemptAt: last,
        firstMissedAt: params.firstMissedAt,
        graceSeconds: params.graceSeconds,
        steps: params.steps,
        hours: params.hours,
    });
    // Человек позвонил снова после нашей последней попытки — следующего шага
    // не ждём: звонить сейчас (повторный пропущенный поднимает срочность).
    const again = next && count > 0 && last && params.lastMissedAt && params.lastMissedAt > last
        ? workTimeFrom(new Date(params.lastMissedAt), params.hours)
        : null;
    const due = again && next && again.getTime() < next.getTime() ? again : next;
    return {
        state: due ? 'open' : 'gave_up',
        talkCall: null,
        attempts: count,
        lastAttemptAt: last,
        firstCallbackAt,
        nextAttemptAt: due ? due.toISOString() : null,
    };
}

/** Часы:минуты по Москве. */
export function moscowClock(iso: string | null | undefined): string {
    if (!iso) return '';
    const d = new Date(new Date(iso).getTime() + MSK);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** «12:20» сегодня или «11.12 12:20» в другой день — по московскому календарю. */
export function moscowWhen(iso: string, today: string): string {
    const d = new Date(new Date(iso).getTime() + MSK);
    const day = d.toISOString().slice(0, 10);
    const clock = moscowClock(iso);
    return day === today ? clock : `${day.slice(8, 10)}.${day.slice(5, 7)} ${clock}`;
}

/** Строка причины в плане дня. */
export function missedReason(t: {
    phone: string;
    firstMissedAt: string;
    lastMissedAt: string;
    missedCount: number;
    attempts: number;
    orderCreated: boolean;
    clientKnown: boolean;
    /** Задача привязана к заказу (у известного клиента — только к живому). */
    hasOrder?: boolean;
}, today: string): string {
    const times = t.missedCount > 1
        ? `${t.missedCount} раза, последний в ${moscowWhen(t.lastMissedAt, today)}`
        : `в ${moscowWhen(t.firstMissedAt, today)}`;
    const who = t.orderCreated
        ? 'новый номер, заявка заведена по звонку'
        : t.clientKnown
            ? (t.hasOrder === false ? 'звонил клиент, живого заказа нет — если это заявка, заведите заказ после разговора' : 'звонил клиент по заказу')
            : 'новый номер, заказа нет — если это заявка, заведите заказ после разговора';
    const tries = t.attempts ? `. Уже набирали: ${t.attempts}` : '';
    return `Пропущенный звонок ${times} с ${formatPhone(t.phone)}${who ? ` — ${who}` : ''}${tries}. Перезвонить`;
}

/**
 * К какому заказу встаёт пропущенный звонок известного клиента и кто звонит
 * первым:
 *   1) рекламация — Василиса, перевод на специалиста по рекламациям;
 *   2) производство / доставка — Василиса, перевод на логиста;
 *   3) живая сделка (рабочий статус) — менеджеру, без Василисы;
 *   4) иначе — последний заказ, менеджеру.
 * Исключение из (2), владелец 24.12.2026: заказ уже ОТГРУЖЕН, в производстве
 * ничего нет, а живая сделка новее — звонок о ней, менеджеру. Клиент
 * 901067 трижды звонил по КП и попадал к логисту из-за августовской отгрузки.
 * Рекламация и производство выше живой сделки (владелец 14.12.2026: «надо
 * сразу переводить на Катю»): Василиса сначала спрашивает, о чём звонок, и
 * вопрос про покупку всё равно соединяет с продажами. Обратный порядок
 * отдавал звонок про просрочку менеджеру по забытому тендеру.
 *
 * `orders` — ВСЕ заказы клиента, свежими вперёд, а не только те, где номер
 * записан основным телефоном. Матвеева, 14.12.2026: клиент звонил про
 * просроченный заказ 54791 (в производстве), но номер основной только у
 * отменённого 47608 — задача встала на отмену и держала «Мой день», а
 * логисту звонок не ушёл.
 */
export function pickMissedOrder<T extends { status?: unknown }>(
    orders: T[],
    /** `shipped` — часть `shipping`: заказ уже уехал. */
    s: { working: Set<string>; complaint: Set<string>; shipping: Set<string>; shipped: Set<string> },
): { order: T; service: 'complaint' | 'shipping' | null; afterShipped?: boolean } | null {
    if (!orders.length) return null;
    const has = (set: Set<string>) => orders.find((o) => set.has(String(o.status ?? '')));
    const complaint = has(s.complaint);
    if (complaint) return { order: complaint, service: 'complaint' };
    const shipping = has(s.shipping);
    const live = has(s.working);
    if (shipping) {
        const inProgress = orders.some((o) => s.shipping.has(String(o.status ?? '')) && !s.shipped.has(String(o.status ?? '')));
        const newerDeal = live && orders.indexOf(live) < orders.indexOf(shipping);
        if (inProgress || !newerDeal) return { order: shipping, service: 'shipping' };
        return { order: live, service: null, afterShipped: true };
    }
    if (live) return { order: live, service: null };
    return { order: orders[0], service: null };
}

/** Заказы по номеру + остальные заказы тех же клиентов, без повторов, свежими вперёд. */
export function mergeClientOrders<T extends { id?: unknown; created_at?: unknown }>(byPhone: T[], byClient: T[]): T[] {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const o of [...byPhone, ...byClient]) {
        const k = String(o.id);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(o);
    }
    return out.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
}

/**
 * Кто уже вёл этот номер: менеджер последней прошлой задачи по нему.
 *
 * Ирина Гордеева, 23.12.2026: с нового номера (заказа нет) 22.12 не
 * дозвонились — задача ушла Парфеновой, она перезвонила и поговорила. Назавтра
 * тот же номер позвонил снова, распределение сработало заново, и задача
 * выпала Гордеевой. «Если звонил другой менеджер ранее, задача должна прийти
 * к тому менеджеру, кто звонил» — человек продолжает разговор с тем же, а не
 * объясняет всё второму.
 */
export function previousOwner(tasks: Array<{ managerId: number | null; firstMissedAt: string }>): number | null {
    const mine = tasks
        .filter((t) => t.managerId)
        .sort((a, b) => String(b.firstMissedAt).localeCompare(String(a.firstMissedAt)));
    return mine[0]?.managerId ?? null;
}
