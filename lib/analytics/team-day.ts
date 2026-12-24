/**
 * «Мой день» руководителя: день каждого менеджера отдела на одном экране.
 *
 * Владелец 08.12.2026: «я должен видеть задачи и прогресс по дню каждого
 * менеджера, план/факт на текущий момент по звонкам, письмам, обработанным
 * заявкам, и заказы, которые держать в фокусе».
 *
 * Своих правил здесь нет — только сборка готового:
 *   • задачи дня — тот же расчёт, что строит экран «Мой день» менеджера
 *     (`loadNow`, только чтение): даты контакта, задачи в карточках и
 *     добавленное ИИ-РОПом. До 14.12.2026 здесь считался лишь план ИИ-РОПа
 *     (`sales_rop_task`) — у руководителя было 6 задач, у менеджера 51;
 *   • звонки — тот же срез, что у вечернего отчёта бота (`loadMetrics`);
 *   • выручка месяца — снимок зарплаты (`loadPlan`);
 *   • касания по заказам — одна функция базы на систему (`sales_rop_touches`);
 *   • нормы — настройки бота-РОПа (`/settings/sales-rop`).
 * Поэтому цифра у руководителя и у менеджера не может разойтись.
 *
 * «План на сейчас» — дневная норма, пропорциональная прошедшей доле рабочего
 * дня: в 13:30 при дне 9–18 это половина нормы.
 */
import { loadVoicebotDay, type VoicebotDay } from '@/lib/sales-rop/voicebot';
import { supabase } from '@/utils/supabase';
import { loadMetrics, loadPlan } from '@/lib/analytics/my-day';
import { loadNow, type NowCard } from '@/lib/sales-rop/now';
import { loadPresaleOrders, loadSettings } from '@/lib/sales-rop/service';
import { touchClosesTask } from '@/lib/sales-rop/touch-rules';
import { loadAnnaSummaries } from '@/lib/sales-rop/anna';
import { focusReason, phoneRemark } from '@/lib/sales-rop/focus-rules';
import { loadStatusBlocks } from '@/lib/sales-rop/now';
import { TSEH_UTC_OFFSET_HOURS } from '@/lib/sales-rop/local-day';

/** Заявка ещё не взята: статусы новой заявки, как в очереди менеджера. */
const NEW_LEAD_STATUSES = ['novyi-1', 'zapros-kontaktov'];

/** Счёт выставлен — деньги на подходе, такой заказ терять нельзя. */
const INVOICE_STATUS = 'prepayed';

/** Сколько заказов в фокусе показывать на человека. */
const FOCUS_PER_MANAGER = 8;

export type PlanFact = {
    /** Факт на сейчас. */
    fact: number;
    /** Откуда норма: настройка РОПа или среднее за 14 рабочих дней. */
    normSource?: 'setting' | 'average' | null;
    /** Норма на весь день; null — норма не задана. */
    dayPlan: number | null;
    /** Сколько должно быть сделано к этому часу; null — норма не задана. */
    planNow: number | null;
};

export type FocusOrder = {
    orderId: number;
    orderNumber: string;
    client: string;
    amount: number;
    statusName: string;
    /** Почему в фокусе — словами. */
    why: string;
    /** Замечания менеджеру: телефоны, недоработки из сводки Анны. */
    remarks: string[];
    /** Дней без касания; null — касаний не было вовсе. */
    daysSilent: number | null;
    /** Дата следующего контакта, если стоит. */
    contactDate: string | null;
    /** Трогали ли заказ сегодня и чем. */
    touchedToday: string | null;
};

/** Заказ дня менеджера — строка расшифровки цифры «Задачи дня». */
export type DayTask = {
    key: string;
    orderId: number;
    orderNumber: string;
    client: string;
    clientCardId: number | null;
    amount: number;
    statusName: string;
    /** Блок дня, как у менеджера на экране: «Горячие», «Тендеры»… */
    block: string;
    /** Почему заказ в дне — первая строка причины с экрана менеджера. */
    reason: string;
    /** Этот заказ сейчас открыт у менеджера. */
    current: boolean;
    done: boolean;
    doneBy: string | null;
};

function toDayTask(c: NowCard, current: boolean): DayTask {
    return {
        key: c.key,
        orderId: c.orderId,
        orderNumber: c.orderNumber,
        client: c.client || 'Покупатель не указан',
        clientCardId: c.clientCardId,
        amount: c.amount,
        statusName: c.statusName,
        block: c.blockTitle,
        reason: String(c.reason ?? '').split('\n')[0],
        current,
        done: c.done,
        doneBy: c.doneBy,
    };
}

/** Звонок дня — строка расшифровки цифры «Разговоры». */
export type DayCall = {
    at: string;
    direction: string;
    durationSec: number;
    phone: string | null;
    orderNumber: string | null;
    orderGuessed: boolean;
    answered: boolean;
    recordingUrl: string | null;
};

/** Письмо клиенту — строка расшифровки цифры «Письма». */
export type DayLetter = { at: string; to: string; subject: string; orderNumber: string | null };

/** Заявка дня — строка расшифровки цифры «Заявки». */
export type DayLead = {
    orderId: number;
    orderNumber: string;
    at: string;
    /** Чем обработана; null — ещё ждёт. */
    doneBy: string | null;
    /** Сколько минут ждёт ответа; null — уже обработана. */
    waitingMinutes: number | null;
};

/** Из чего сложилась средняя норма: сумма за рабочие дни ÷ их число. */
export type NormBasis = { total: number; workdays: number } | null;

export type ManagerDay = {
    managerId: number;
    name: string;
    tasks: PlanFact & { total: number; open: DayTask[]; done: DayTask[] };
    calls: PlanFact & { total: number; minutes: number; list: DayCall[] };
    letters: PlanFact & { list: DayLetter[]; basis: NormBasis };
    leads: PlanFact & {
        /** Заявки дня, по которым ещё ничего не сделано. */
        waiting: Array<{ orderId: number; orderNumber: string; minutes: number }>;
        list: DayLead[];
    };
    month: { target: number; fact: number; factPct: number; forecastPct: number; soldOrders: number };
    focus: FocusOrder[];
};

export type TeamDay = {
    date: string;
    /** Доля прошедшего рабочего дня, 0…1. */
    dayShare: number;
    workday: { start: number; end: number };
    norms: { talks: number | null; letters: number | null; tasks: number | null; bigDeal: number };
    managers: ManagerDay[];
    /** Василиса — ИИ-менеджер: перезвон по пропущенным. null — не загрузилось. */
    voicebot: VoicebotDay | null;
};

/** Доля прошедшего рабочего дня по заводскому времени. */
export function workdayShare(now: Date, startHour: number, endHour: number): number {
    const local = new Date(now.getTime() + TSEH_UTC_OFFSET_HOURS * 3600_000);
    const hours = local.getUTCHours() + local.getUTCMinutes() / 60;
    if (endHour <= startHour) return 1;
    return Math.min(1, Math.max(0, (hours - startHour) / (endHour - startHour)));
}

function planFact(
    fact: number,
    dayPlan: number | null,
    share: number,
    normSource: PlanFact['normSource'] = null,
): PlanFact {
    return {
        fact,
        normSource: dayPlan === null ? null : normSource,
        dayPlan,
        planNow: dayPlan === null ? null : Math.round(dayPlan * share),
    };
}

/** Состав отдела — реестр участников ЗП, как у разбора дня и отчёта по звонкам. */
export async function loadRoster(): Promise<Array<{ id: number; name: string }>> {
    const { data: parts } = await supabase.from('salary_participant').select('manager_id');
    const ids = ((parts ?? []) as any[]).map((p) => Number(p.manager_id)).filter((x) => Number.isFinite(x) && x > 0);
    if (!ids.length) return [];
    const { data } = await supabase
        .from('managers')
        .select('id, first_name, last_name, active')
        .in('id', ids)
        .eq('active', true);
    return ((data ?? []) as any[])
        .map((m) => ({
            id: Number(m.id),
            name: [m.last_name, m.first_name].filter(Boolean).join(' ').trim() || `Менеджер ${m.id}`,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

/**
 * Кто из людей какой менеджер: почта входа → менеджер.
 *
 * Письмо пишется в реестр с почтой отправителя (`sent_by`) и, как правило, без
 * `order_id` — привязывать его к менеджеру заказа нельзя: письмо логиста по
 * чужому заказу записалось бы менеджеру. Считаем тому, кто отправил.
 */
export async function loadSenderManagers(): Promise<Map<string, number>> {
    const { data } = await supabase
        .from('profiles')
        .select('email, retail_crm_manager_id')
        .not('retail_crm_manager_id', 'is', null);
    return new Map(
        ((data ?? []) as any[])
            .filter((r) => r.email)
            .map((r) => [String(r.email).trim().toLowerCase(), Number(r.retail_crm_manager_id)]),
    );
}

const LETTERS_PAGE = 1000;

/** Письма клиентам по отправителю за период. Автописьма системы не в счёт. */
export async function listLetters(
    from: string,
    to: string,
    senders: Map<string, number>,
    weekdaysOnly = false,
): Promise<Map<number, DayLetter[]>> {
    // Постранично: база отдаёт не больше 1000 строк за раз, а за две недели писем больше.
    const rows: any[] = [];
    for (let i = 0; ; i += LETTERS_PAGE) {
        const { data, error } = await supabase
            .from('order_email_sends')
            .select('sent_by, created_at, to_email, subject, order_number')
            .gte('created_at', from)
            .lt('created_at', to)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(i, i + LETTERS_PAGE - 1);
        if (error) throw new Error(error.message);
        rows.push(...((data ?? []) as any[]));
        if ((data ?? []).length < LETTERS_PAGE) break;
    }

    const out = new Map<number, DayLetter[]>();
    for (const r of rows) {
        if (weekdaysOnly) {
            const wd = new Date(r.created_at).getUTCDay();
            if (wd === 0 || wd === 6) continue;
        }
        const m = senders.get(String(r.sent_by ?? '').trim().toLowerCase());
        if (!m) continue;
        const list = out.get(m) ?? [];
        list.push({
            at: String(r.created_at),
            to: String(r.to_email ?? ''),
            subject: String(r.subject ?? ''),
            orderNumber: r.order_number ? String(r.order_number) : null,
        });
        out.set(m, list);
    }
    return out;
}

/** Письма дня: один список и для счётчика, и для расшифровки — разойтись не могут. */
async function loadLettersByManager(date: string, senders: Map<string, number>): Promise<Map<number, DayLetter[]>> {
    const start = new Date(`${date}T00:00:00Z`);
    return listLetters(start.toISOString(), new Date(start.getTime() + 86400000).toISOString(), senders);
}

/**
 * Среднее писем в рабочий день за 14 дней — запасная норма, пока своя не
 * задана. Так же устроена норма звонков (`sales_rop_call_baseline`).
 */
async function loadLettersBaseline(
    date: string,
    senders: Map<string, number>,
): Promise<Map<number, { avg: number; total: number; workdays: number }>> {
    const end = new Date(`${date}T00:00:00Z`);
    const start = new Date(end.getTime() - 14 * 86400000);
    let workdays = 0;
    for (let t = start.getTime(); t < end.getTime(); t += 86400000) {
        const wd = new Date(t).getUTCDay();
        if (wd !== 0 && wd !== 6) workdays += 1;
    }
    if (!workdays) return new Map();
    const byManager = await listLetters(start.toISOString(), end.toISOString(), senders, true);
    return new Map(
        Array.from(byManager.entries()).map(([m, list]) => [
            m,
            { avg: Math.round(list.length / workdays), total: list.length, workdays },
        ]),
    );
}

/** Заявки, поступившие сегодня: сколько всего и какие ещё не тронуты. */
async function loadLeadsToday(date: string) {
    const { data } = await supabase
        .from('orders')
        .select('order_id, number, manager_id, created_at, status')
        .is('crm_deleted_at', null)
        .gte('created_at', `${date}T00:00:00`)
        .not('manager_id', 'is', null)
        .limit(1000);
    return ((data ?? []) as any[]).map((o) => ({
        orderId: Number(o.order_id),
        orderNumber: String(o.number ?? o.order_id),
        managerId: Number(o.manager_id),
        createdAt: String(o.created_at),
        isNew: NEW_LEAD_STATUSES.includes(String(o.status)),
    }));
}

function daysSince(iso: string | null | undefined, now: Date): number | null {
    if (!iso) return null;
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return null;
    return Math.max(0, Math.floor((now.getTime() - t) / 86400000));
}

type FocusFacts = { productionDays: number | null; phoneRemark: string | null };

/** Срок изготовления и телефоны заказов-кандидатов: одним запросом на сотню заказов. */
async function loadFocusFacts(orderIds: number[]): Promise<Map<number, FocusFacts>> {
    const out = new Map<number, FocusFacts>();
    for (let i = 0; i < orderIds.length; i += 100) {
        const { data, error } = await supabase
            .from('orders')
            .select('order_id, phone, "additionalPhone", srok:raw_payload->customFields->>srok_izgot, main:raw_payload->>phone, contact:raw_payload->contact->phones')
            .in('order_id', orderIds.slice(i, i + 100));
        if (error) throw new Error(`заказы фокуса не загрузились: ${error.message}`);
        for (const r of (data ?? []) as any[]) {
            const contact = Array.isArray(r.contact) ? r.contact.map((p: any) => (typeof p === 'string' ? p : p?.number)) : [];
            out.set(Number(r.order_id), {
                productionDays: Number(r.srok) > 0 ? Number(r.srok) : null,
                phoneRemark: phoneRemark(r.main || r.phone, r.additionalPhone, [r.phone, ...contact]),
            });
        }
    }
    return out;
}

export async function loadTeamDay(now = new Date()): Promise<TeamDay> {
    const date = now.toISOString().slice(0, 10);
    /**
     * Сборка идёт одной волной (23.12.2026): всё, что друг от друга не зависит,
     * стартует сразу. Раньше шли пять этапов подряд, и день каждого менеджера —
     * самая долгая часть — начинал считаться только после первых трёх.
     */
    const sendersP = loadSenderManagers();
    const voicebotP = loadVoicebotDay(now).catch(() => null);
    // День, план и цифры менеджера зависят только от состава отдела.
    const perManagerP = loadRoster().then((list) =>
        Promise.all(
            list.map(async (m) => {
                const [day, plan, metrics] = await Promise.all([
                    // peek: только посмотреть — без переноса несделанного и без
                    // «взял заказ», иначе руководитель сдвигал бы день менеджера.
                    loadNow({ managerId: m.id, preview: false, peek: true, now }),
                    loadPlan(m.id, now),
                    loadMetrics(m.id, now),
                ]);
                return { m, day, plan, metrics };
            }),
        ),
    );
    // Упадёт раньше, чем до него дойдёт очередь, — ошибку поднимет await ниже.
    perManagerP.catch(() => undefined);

    const [settings, touchRows, letters, leads, presale, callBase, letterBase] = await Promise.all([
        loadSettings(),
        supabase.rpc('sales_rop_touches', { p_date: date }),
        sendersP.then((senders) => loadLettersByManager(date, senders)),
        loadLeadsToday(date),
        loadPresaleOrders().catch(() => [] as Awaited<ReturnType<typeof loadPresaleOrders>>),
        // Запасная норма разговоров — та же, с которой сравнивает вечерний отчёт.
        supabase.rpc('sales_rop_call_baseline', { p_days: 14 }),
        sendersP.then((senders) => loadLettersBaseline(date, senders)),
    ]);
    const share = workdayShare(now, settings.workdayStartHour, settings.workdayEndHour);

    const avgTalks = new Map<number, number>(
        (((callBase as any).data ?? []) as any[]).map((r) => [Number(r.manager_id), Math.round(Number(r.avg_talks ?? 0))]),
    );

    const touched = new Map<number, string>(
        (((touchRows as any).data ?? []) as any[]).map((r) => [Number(r.order_id), String(r.touch_kind)]),
    );

    const talksNorm = settings.talksTarget > 0 ? settings.talksTarget : null;
    const lettersNorm = settings.lettersTarget > 0 ? settings.lettersTarget : null;

    // Кандидаты в фокус: счета и крупные сделки. Тендеры и дубли РОП исключил из
    // плана дня — в фокус их тоже не берём.
    const candidates = presale.filter(
        (o) =>
            !settings.excludedStatuses.includes(o.statusCode) &&
            (o.amount >= settings.bigDealAmount || o.statusCode === INVOICE_STATUS),
    );
    const candidateIds = candidates.map((o) => o.orderId);
    const [statusBlocks, summaries, focusFacts] = await Promise.all([
        loadStatusBlocks(),
        loadAnnaSummaries(candidateIds),
        loadFocusFacts(candidateIds),
    ]);

    const managers = (await perManagerP).map(({ m, day, plan, metrics }): ManagerDay => {

            const done = day.done.map((c) => toDayTask(c, false));
            const open = [
                ...(day.current ? [toDayTask(day.current, true)] : []),
                ...day.queue.map((c) => toDayTask(c, false)),
            ];
            const total = done.length + open.length;

            const myLeads = leads.filter((l) => l.managerId === m.id);
            const processed = myLeads.filter((l) => touchClosesTask(touched.get(l.orderId) ?? null) || !l.isNew);
            const minutesSince = (iso: string) => Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60000));
            const waiting = myLeads
                .filter((l) => !processed.includes(l))
                .map((l) => ({ orderId: l.orderId, orderNumber: l.orderNumber, minutes: minutesSince(l.createdAt) }))
                .sort((a, b) => b.minutes - a.minutes);
            const leadList: DayLead[] = myLeads
                .map((l) => {
                    const isDone = processed.includes(l);
                    const touch = touched.get(l.orderId) ?? null;
                    return {
                        orderId: l.orderId,
                        orderNumber: l.orderNumber,
                        at: l.createdAt,
                        // Взята, если тронута сегодня (звонок, письмо…) или ушла из статуса новой заявки.
                        doneBy: isDone ? (touchClosesTask(touch) ? String(touch) : 'заявка ушла из статуса новой') : null,
                        waitingMinutes: isDone ? null : minutesSince(l.createdAt),
                    };
                })
                .sort((a, b) => a.at.localeCompare(b.at));
            const myLetters = letters.get(m.id) ?? [];
            const letterNorm = letterBase.get(m.id) ?? null;

            const focus: FocusOrder[] = candidates
                .filter((o) => o.managerId === m.id)
                .map((o) => ({
                    ...o,
                    why: focusReason({
                        today: date,
                        invoice: o.statusCode === INVOICE_STATUS,
                        big: o.amount >= settings.bigDealAmount,
                        postponed: statusBlocks[o.statusCode] === 'postponed',
                        contactDate: o.contactDate ? String(o.contactDate) : null,
                        productionDays: focusFacts.get(o.orderId)?.productionDays ?? null,
                        control: summaries.get(o.orderId)?.insights.deal_control ?? null,
                    }),
                }))
                .filter((o): o is typeof o & { why: string } => o.why !== null)
                .sort(
                    (a, b) =>
                        Number(b.statusCode === INVOICE_STATUS) - Number(a.statusCode === INVOICE_STATUS) ||
                        b.amount - a.amount,
                )
                .slice(0, FOCUS_PER_MANAGER)
                .map((o) => ({
                    orderId: o.orderId,
                    orderNumber: o.number,
                    client: o.client || 'Покупатель не указан',
                    amount: o.amount,
                    statusName: o.statusName,
                    why: o.why,
                    remarks: [
                        ...(summaries.get(o.orderId)?.insights.deal_control?.remarks ?? []).slice(0, 2),
                        focusFacts.get(o.orderId)?.phoneRemark ?? '',
                    ].filter(Boolean),
                    daysSilent: daysSince(o.lastTouchAt, now),
                    contactDate: o.contactDate ? String(o.contactDate).slice(0, 10) : null,
                    touchedToday: touched.get(o.orderId) ?? null,
                }));

            return {
                managerId: m.id,
                name: m.name,
                tasks: { ...planFact(done.length, total || null, share, 'setting'), total, open, done },
                calls: {
                    ...(talksNorm !== null
                        ? planFact(metrics.talksToday, talksNorm, share, 'setting')
                        : planFact(metrics.talksToday, avgTalks.get(m.id) || null, share, 'average')),
                    total: metrics.callsToday,
                    minutes: Math.round(metrics.calls.reduce((s, c) => s + (c.answered ? c.durationSec : 0), 0) / 60),
                    list: metrics.calls,
                },
                letters: {
                    ...(lettersNorm !== null
                        ? planFact(myLetters.length, lettersNorm, share, 'setting')
                        : planFact(myLetters.length, letterNorm?.avg || null, share, 'average')),
                    list: myLetters,
                    basis: lettersNorm === null && letterNorm ? { total: letterNorm.total, workdays: letterNorm.workdays } : null,
                },
                // Каждая заявка дня должна быть разобрана в тот же день: план —
                // все пришедшие, «на сейчас» — тоже все, срок ответа полчаса.
                leads: { fact: processed.length, dayPlan: myLeads.length, planNow: myLeads.length, waiting, list: leadList },
                month: {
                    target: plan.target,
                    fact: plan.fact,
                    factPct: plan.factPct,
                    forecastPct: plan.forecastPct,
                    soldOrders: plan.soldOrders,
                },
                focus,
            };
    });

    return {
        date,
        dayShare: share,
        workday: { start: settings.workdayStartHour, end: settings.workdayEndHour },
        norms: { talks: talksNorm, letters: lettersNorm, tasks: settings.dailyTarget, bigDeal: settings.bigDealAmount },
        managers,
        voicebot: await voicebotP,
    };
}
