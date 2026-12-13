/**
 * Голосовой бот перезвона — чистые правила (решения владельца 13.12.2026):
 *   • бот звонит только НОВЫМ номерам (заявка заведена по звонку, клиента не знаем);
 *   • один звонок бота на задачу — первым, пока менеджер ещё не набирал;
 *   • задача после бота остаётся менеджеру, с итогом разговора;
 *   • бот звонит с добавочного менеджера (108), поэтому его звонки нельзя
 *     принимать за разговор менеджера — они вырезаются по окну звонка бота.
 * Сервер бота — `ops/voicebot/`, связь — `lib/sales-rop/voicebot.ts`.
 */
import { isWorkTime, nextWorkStart, type RawCallLite, type WorkHours } from '@/lib/sales-rop/missed-calls-rules';

export type BotOutcome = 'transferred' | 'done' | 'refused' | 'silent' | 'hung_up' | 'too_long' | 'no_answer' | 'failed';

export type BotFacts = {
    /** client — нужна продукция; spam — сам что-то предлагает; wrong — ошибся номером. */
    kind?: 'client' | 'spam' | 'wrong' | 'unknown';
    product?: string;
    details?: string;
    callback?: string;
    name?: string;
    company?: string;
    summary?: string;
    /** Перевод на менеджера не удался: «менеджер не взял трубку». */
    transfer?: string;
};

export type BotCallInfo = {
    taskId: number;
    claimedAt: string;
    endedAt: string | null;
    outcome: BotOutcome | null;
    facts: BotFacts;
    seconds: number | null;
};

/** Сколько ждём итог от бота: дольше — считаем, что звонок сорвался. */
export const BOT_CALL_MAX_MINUTES = 6;

/** Окно, в котором исходящие на номер — это бот, а не менеджер. */
export function botWindow(b: Pick<BotCallInfo, 'claimedAt' | 'endedAt'>): { from: number; to: number } {
    const claimed = new Date(b.claimedAt).getTime();
    const ended = b.endedAt ? new Date(b.endedAt).getTime() : claimed + BOT_CALL_MAX_MINUTES * 60e3;
    return { from: claimed - 30e3, to: ended + 90e3 };
}

/** Убрать из звонков номера исходящие бота — иначе его разговор закроет задачу менеджера. */
export function withoutBotCalls(calls: RawCallLite[], bots: Array<Pick<BotCallInfo, 'claimedAt' | 'endedAt'>>): RawCallLite[] {
    if (!bots.length) return calls;
    const windows = bots.map(botWindow);
    return calls.filter((c) => {
        if (String(c.direction ?? '') !== 'outgoing' || !c.started_at) return true;
        const t = new Date(c.started_at).getTime();
        return !windows.some((w) => t >= w.from && t <= w.to);
    });
}

export type BotCandidate = {
    id: number;
    state: string;
    orderCreated: boolean;
    clientKnown: boolean;
    attempts: number;
    firstMissedAt: string;
    lastMissedAt: string;
    botCalled: boolean;
    /** Смещение клиента от Москвы в часах; null — не известно. */
    clientShift?: number | null;
    /** Известный номер с заказом в рекламации / производстве — тоже звонит Василиса. */
    service?: ServiceKind | null;
};

/**
 * Куда Василиса соединяет (владелец 13.12.2026):
 *   sales     — продажа: любой свободный менеджер плана;
 *   complaint — рекламация: специалист по рекламациям;
 *   shipping  — сроки производства и отгрузки: логист.
 */
export type TransferRoute = 'sales' | 'complaint' | 'shipping';
export type ServiceKind = Exclude<TransferRoute, 'sales'>;

/** Задача — Василисы: новый номер или известный с заказом в рекламации / производстве. */
export function isBotTask(t: { orderCreated: boolean; clientKnown: boolean; service?: ServiceKind | null }): boolean {
    return (t.orderCreated && !t.clientKnown) || Boolean(t.service);
}

/**
 * Ждёт ли задача Василису — тогда менеджер её пока не видит (владелец 13.12.2026:
 * «новые номера показывать менеджеру только после звонка Василисы»). Не ждёт,
 * если помощник выключен, менеджер уже набирал, Василиса вернула итог или
 * сорвалась, или звонок устарел и Василиса его уже не возьмёт — номер не теряется.
 */
export function awaitingBot(
    t: Omit<BotCandidate, 'botCalled' | 'id'> & { bot?: Pick<BotCallInfo, 'claimedAt' | 'outcome'> | null },
    now: Date,
    opts: { enabled: boolean; maxAgeMinutes: number; officeHours?: WorkHours },
): boolean {
    if (!opts.enabled || t.state !== 'open' || !isBotTask(t) || t.attempts > 0) return false;
    if (t.bot) {
        if (t.bot.outcome) return false;
        return now.getTime() - new Date(t.bot.claimedAt).getTime() < BOT_CALL_MAX_MINUTES * 60e3;
    }
    return now.getTime() - ageFrom(t.lastMissedAt, opts.officeHours) <= opts.maxAgeMinutes * 60e3;
}

/**
 * Рабочее время у клиента (владелец 13.12.2026: «сама звонить только в рабочее
 * время с учётом часового пояса»). shift — смещение клиента от Москвы в часах,
 * null — пояс не известен (мобильный без региона): тогда хватает того, что
 * сейчас рабочее время в Москве, его проверяют до выбора задачи.
 */
export function clientWorkHour(shift: number | null | undefined, now: Date, hours: { from: number; to: number }): boolean {
    if (shift === null || shift === undefined) return true;
    const msk = new Date(now.getTime() + 3 * 3600e3);
    const local = (((msk.getUTCHours() + shift) % 24) + 24) % 24 + msk.getUTCMinutes() / 60;
    return local >= hours.from && local < hours.to;
}

/**
 * От чего считать давность пропущенного. Звонили в рабочее время — от звонка.
 * Вечером, ночью, в выходной — от начала следующего рабочего дня: такие Василиса
 * прозванивает утром первыми часами (владелец 13.12.2026: «ночные — тоже»).
 */
export function ageFrom(lastMissedAt: string, hours?: WorkHours): number {
    const at = new Date(lastMissedAt);
    if (!hours || isWorkTime(at, hours)) return at.getTime();
    return nextWorkStart(at, hours).getTime();
}

/**
 * Какую задачу отдать боту сейчас: открытая, новый номер (или известный с
 * рекламацией / заказом в производстве), бот ещё не звонил,
 * менеджер ещё не набирал, прошла пауза после пропущенного (человек мог
 * перезвонить сам), звонок не старше maxAgeMinutes (нерабочие часы не в счёт) и у
 * клиента рабочее время.
 * Свежий — первым.
 */
export function pickBotTask<T extends BotCandidate>(
    tasks: T[],
    now: Date,
    opts: { graceSeconds: number; maxAgeMinutes: number; clientHours?: { from: number; to: number }; officeHours?: WorkHours },
): T | null {
    const nowMs = now.getTime();
    const fit = tasks.filter((t) => {
        if (t.state !== 'open' || !isBotTask(t) || t.botCalled || t.attempts > 0) return false;
        if (opts.clientHours && !clientWorkHour(t.clientShift, now, opts.clientHours)) return false;
        const last = new Date(t.lastMissedAt).getTime();
        if (nowMs - last < opts.graceSeconds * 1000) return false;
        return nowMs - ageFrom(t.lastMissedAt, opts.officeHours) <= opts.maxAgeMinutes * 60e3;
    });
    fit.sort((a, b) => b.lastMissedAt.localeCompare(a.lastMissedAt));
    return fit[0] ?? null;
}

/** Номер для набора: российский — 7 и десять цифр. */
export function dialNumber(phone: string): string | null {
    const d = String(phone ?? '').replace(/\D/g, '');
    return d.length >= 10 ? `7${d.slice(-10)}` : null;
}

const OUTCOME_TEXT: Record<BotOutcome, string> = {
    transferred: 'соединила клиента с менеджером',
    done: 'поговорила',
    refused: 'клиент отказался',
    silent: 'клиент молчал',
    hung_up: 'клиент положил трубку',
    too_long: 'разговор затянулся',
    no_answer: 'не дозвонилась',
    failed: 'звонок сорвался',
};

/** Итог звонка помощника одной фразой — для экрана руководителя. */
export function botOutcomeText(outcome: BotOutcome | null, facts: BotFacts | null | undefined): string {
    if (!outcome) return 'звонит сейчас';
    if (facts?.kind === 'spam') return 'не клиент — реклама';
    if (facts?.kind === 'wrong') return 'ошибся номером';
    if (outcome === 'transferred') return 'соединила с менеджером';
    if (facts?.transfer) return 'менеджер не взял трубку';
    return OUTCOME_TEXT[outcome] ?? outcome;
}

/** Строка для менеджера: что узнал бот. */
export function botSummary(b: BotCallInfo | null | undefined): string | null {
    if (!b) return null;
    if (!b.outcome) return 'Василиса (голосовой помощник) сейчас звонит клиенту.';
    const f = b.facts ?? {};
    if (f.kind === 'spam') return `Василиса: это не клиент — ${f.summary || 'предлагал свои услуги'}. Попросила прислать предложение на почту.`;
    if (f.kind === 'wrong') return 'Василиса: человек ошибся номером или не звонил.';
    const parts = [
        f.summary || f.product,
        f.details && f.details !== f.summary ? f.details : null,
        f.callback ? `перезвонить: ${f.callback}` : null,
        [f.name, f.company].filter(Boolean).join(', ') || null,
        f.transfer ? `соединить не вышло — ${f.transfer}` : null,
    ].filter(Boolean);
    const head = `Василиса ${OUTCOME_TEXT[b.outcome] ?? b.outcome}`;
    return parts.length ? `${head}: ${parts.join('; ')}.` : `${head}.`;
}
