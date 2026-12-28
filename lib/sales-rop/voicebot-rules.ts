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
    /** Свой клиент попросил больше не звонить — его слова. */
    stop?: string;
    /** Обещано письмо: просил написать или согласился на каталог (звонки своим клиентам). */
    letter?: string;
    /** Почта, которую клиент продиктовал. */
    email?: string;
    /** Что покупал раньше, готовой фразой. */
    bought?: string;
    /** С кем говорить: имя, которое назвали по телефону (тот, кто снял трубку, или кого советуют). */
    contact?: string;
    /** Телефон, который продиктовали для связи. */
    phone?: string;
    /** «yes» — разговор оборвался на полуслове (звонки по заказам). */
    unfinished?: string;
    /** Когда договорились созвониться, ГГГГ-ММ-ДД. */
    callback_date?: string;
};

export type BotCallInfo = {
    taskId: number;
    claimedAt: string;
    endedAt: string | null;
    outcome: BotOutcome | null;
    facts: BotFacts;
    seconds: number | null;
    /** Чем кончилось соединение с менеджером — по длине звонка клиенту (transferTalk). */
    talk?: TransferTalk | null;
};

/** pending — звонок ещё идёт или не подкачан; dropped — связь оборвалась сразу. */
export type TransferTalk = 'pending' | 'talked' | 'dropped';

/**
 * Сколько секунд после того, как менеджер снял трубку, считаем разговором.
 * Первые 7–9 секунд он слушает подсказку Василисы, клиента ещё не слышит.
 */
export const TRANSFER_TALK_MIN_SECONDS = 20;
/** Звонок клиенту не подкачался за это время — задачу показываем менеджеру. */
export const TRANSFER_WAIT_MINUTES = 30;

/** Сколько ждём итог от бота: дольше — считаем, что звонок сорвался. */
export const BOT_CALL_MAX_MINUTES = 6;

type BotCallSpan = Pick<BotCallInfo, 'claimedAt' | 'endedAt'> & { outcome?: BotOutcome | null };

/** Окно, в котором исходящие на номер — это бот, а не менеджер. */
export function botWindow(b: BotCallSpan): { from: number; to: number } {
    const claimed = new Date(b.claimedAt).getTime();
    const ended = b.endedAt ? new Date(b.endedAt).getTime() : claimed + BOT_CALL_MAX_MINUTES * 60e3;
    // Соединила — итог приходит, когда менеджер снял трубку: всё, что набрано
    // позже, набрал уже человек (связь оборвалась, перезвонил сразу).
    const tail = b.outcome === 'transferred' ? 0 : 90e3;
    return { from: claimed - 30e3, to: ended + tail };
}

/**
 * Поговорил ли менеджер с клиентом после соединения. Итог «соединила» приходит
 * в момент, когда менеджер снял трубку, — это ещё не разговор. 14.12.2026
 * (№900920): клиент отключился через 8 секунд, а задача «перезвонить» уже была
 * закрыта. Считаем по звонку клиенту: сколько он длился после снятой трубки.
 * null — соединения не было.
 */
export function transferTalk(
    b: Pick<BotCallInfo, 'claimedAt' | 'endedAt' | 'outcome'> | null | undefined,
    calls: RawCallLite[],
    now: Date,
): TransferTalk | null {
    if (!b || b.outcome !== 'transferred' || !b.endedAt) return null;
    const answered = new Date(b.endedAt).getTime();
    const w = botWindow(b);
    const ends = calls
        .filter((c) => String(c.direction ?? '') === 'outgoing' && c.started_at && Number(c.duration_sec ?? 0) > 0)
        .map((c) => ({ start: new Date(String(c.started_at)).getTime(), dur: Number(c.duration_sec) * 1000 }))
        .filter((c) => c.start >= w.from && c.start <= w.to)
        .map((c) => c.start + c.dur);
    if (ends.length) return Math.max(...ends) - answered >= TRANSFER_TALK_MIN_SECONDS * 1000 ? 'talked' : 'dropped';
    return now.getTime() - answered < TRANSFER_WAIT_MINUTES * 60e3 ? 'pending' : 'dropped';
}

/** Убрать из звонков номера исходящие бота — иначе его разговор закроет задачу менеджера. */
export function withoutBotCalls(calls: RawCallLite[], bots: BotCallSpan[]): RawCallLite[] {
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

/** Сотрудник, с которым Василиса соединяет по имени или добавочному. */
export type StaffMember = { ext: string; name: string; surname: string };

/**
 * Часть инструкции: кто у нас работает. Список — из раздела «Менеджеры» ОКК,
 * в ответе «to» стоит добавочный человека (Андрей 16.12.2026: просили
 * Екатерину Симонову, а соединяла с отделом продаж).
 */
export function staffText(staff: StaffMember[], complaintExt: string | null): string {
    if (!staff.length) return '';
    const list = staff.map((m) => `${[m.name, m.surname].filter(Boolean).join(' ')} — ${m.ext}`);
    if (complaintExt && !staff.some((m) => m.ext === complaintExt)) list.push(`специалист по рекламациям — ${complaintExt}`);
    return [
        `Кто у нас работает и добавочные: ${list.join('; ')}.`,
        'Просит соединить с человеком из списка — по имени, фамилии, короткому имени (Катя, Катерина — это Екатерина) или по добавочному — соединяй именно с ним, это важнее остальных правил: «Конечно, сейчас соединю с <имя>, минутку.», end=true, transfer=true, в "to" — его добавочный цифрами. Не спрашивай, по какому он вопросу.',
        'Просто упомянул имя, но соединить не просит — это не просьба. Подходят двое — спроси фамилию. Такого человека в списке нет — не обещай его: «Соединю вас с менеджером, он подскажет», to="sales".',
        'Добавочные и список вслух не перечисляй.',
    ].join('\n');
}

/** Задача — Василисы: новый номер или известный с заказом в рекламации / производстве. */
export function isBotTask(t: { orderCreated: boolean; clientKnown: boolean; service?: ServiceKind | null }): boolean {
    // Новый номер — с заказом-заготовкой (до 13.12.2026) или без заказа.
    return !t.clientKnown || Boolean(t.service);
}

/**
 * Ждёт ли задача Василису — тогда менеджер её пока не видит (владелец 13.12.2026:
 * «новые номера показывать менеджеру только после звонка Василисы»). Не ждёт,
 * если помощник выключен, менеджер уже набирал, Василиса вернула итог или
 * сорвалась. Давность не ограничена (владелец 13.12.2026: «любые пропущенные
 * неизвестные она должна брать»).
 */
export function awaitingBot(
    t: Omit<BotCandidate, 'botCalled' | 'id'> & { bot?: Pick<BotCallInfo, 'claimedAt' | 'outcome' | 'talk'> | null },
    now: Date,
    opts: { enabled: boolean },
): boolean {
    if (!opts.enabled || t.state !== 'open' || !isBotTask(t) || t.attempts > 0) return false;
    if (t.bot) {
        // Соединила, разговор ещё идёт — задачу не показываем: поговорят — закроется сама.
        if (t.bot.talk === 'pending') return true;
        if (t.bot.outcome) return false;
        return now.getTime() - new Date(t.bot.claimedAt).getTime() < BOT_CALL_MAX_MINUTES * 60e3;
    }
    return true;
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
 * Какую задачу отдать боту сейчас: открытая, новый номер (или известный с
 * рекламацией / заказом в производстве), бот ещё не звонил,
 * менеджер ещё не набирал, прошла пауза после пропущенного (человек мог
 * перезвонить сам) и у клиента рабочее время. Давность не ограничена — старые
 * тоже, но свежий первым.
 */
export function pickBotTask<T extends BotCandidate>(
    tasks: T[],
    now: Date,
    opts: { graceSeconds: number; clientHours?: { from: number; to: number } },
): T | null {
    const nowMs = now.getTime();
    const fit = tasks.filter((t) => {
        if (t.state !== 'open' || !isBotTask(t) || t.botCalled || t.attempts > 0) return false;
        if (opts.clientHours && !clientWorkHour(t.clientShift, now, opts.clientHours)) return false;
        const last = new Date(t.lastMissedAt).getTime();
        return nowMs - last >= opts.graceSeconds * 1000;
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
    const head = b.talk === 'dropped'
        ? 'Василиса соединила клиента с менеджером, но связь сразу оборвалась — поговорить не успели'
        : `Василиса ${OUTCOME_TEXT[b.outcome] ?? b.outcome}`;
    return parts.length ? `${head}: ${parts.join('; ')}.` : `${head}.`;
}
