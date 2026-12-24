/**
 * Рабочий день менеджера: что делать сейчас и что следующим.
 *
 * Главная беда менеджера — не нехватка данных, а расфокусировка: заявки,
 * сделки, звонки и обещания лежат в разных списках, и он тратит силы на выбор,
 * за что взяться. Экран отвечает на один вопрос — «что сделать сейчас, чтобы
 * ближе всего подойти к продаже» (требование владельца 01.10.2026).
 *
 * Своих сущностей не заводим: очередь собирается из того, что уже есть —
 * плана дня бота-РОПа (`sales_rop_task`), заказов и их полей. Ничего не
 * пишем, всё считается на лету.
 */
import { supabase } from '@/utils/supabase';
import { touchClosesTask } from '@/lib/sales-rop/touch-rules';
import { CUSTOM_FIELD_CODES } from '@/lib/orders-filter';
import { byStatusCode, loadStatusDirectory, statusKeysOf } from '@/lib/own-crm/status-code';
import type { StatusDirectoryRow } from '@/lib/own-crm/status-code';
import { loadManagerMonthFact } from '@/lib/salary/month-fact';
import { taskBlock } from '@/lib/sales-rop/rules';
import type { TaskBlock } from '@/lib/sales-rop/rules';
import { loadDuplicateCandidates } from '@/lib/orders/duplicates';

/** Сколько минут даётся на ответ новому лиду, прежде чем он станет горящим. */
const LEAD_SLA_MINUTES = 30;

/** Через сколько дней молчания сделка считается зависшей. */
const STALE_DAYS = 5;

export type ActionKind = 'lead' | 'promise' | 'plan' | 'stale' | 'development';

/**
 * Порядок дня (решение владельца 28.10.2026).
 *
 * Сначала блок «текущие активные заявки», и внутри него — сперва заявки в
 * рабочих статусах, а уже за ними поступившие сегодня. Потом блок «развитие
 * клиента». До этого всё стояло одной очередью по весу, а вес развития —
 * сумма всех прошлых покупок клиента, поэтому «напомнить о себе» оказывалось
 * выше живой сделки.
 */
const BLOCK_ORDER: Record<TaskBlock, number> = { active: 0, development: 1 };

const KIND_TIER: Record<ActionKind, number> = {
    promise: 0,
    plan: 0,
    stale: 0,
    // Новая заявка сегодня — после того, что уже в работе.
    lead: 1,
    development: 0,
};

/** Один порядок на экран и на список: сделанное вниз, дальше блок и ярус. */
export function compareActions(a: NextAction, b: NextAction): number {
    return (
        Number(a.done) - Number(b.done) ||
        BLOCK_ORDER[a.block] - BLOCK_ORDER[b.block] ||
        KIND_TIER[a.kind] - KIND_TIER[b.kind] ||
        b.weight - a.weight
    );
}

export type NextAction = {
    orderId: number;
    orderNumber: string;
    client: string;
    /** Карточка клиента: куда ведёт задача развития клиента (не в заказ). */
    clientCardId?: number | null;
    amount: number;
    statusName: string;
    /** Что делать — одним глаголом, как на кнопке. */
    action: string;
    /** Почему это сейчас: факт из заказа, а не догадка. */
    reason: string;
    /** Совет ИИ по этому заказу: что сделать, почему и о чём спросить. */
    advice: { action: string; why: string | null; offer: string | null } | null;
    kind: ActionKind;
    /** Блок дня: деньги в работе или работа вдолгую. */
    block: TaskBlock;
    /** Чем выше, тем раньше в очереди. */
    weight: number;
    /** Сколько минут осталось по SLA, если это новый лид. */
    slaLeftMinutes: number | null;
    done: boolean;
    /** Чем задача закрыта сегодня: звонок, письмо, смена статуса… */
    doneBy?: string | null;
    /**
     * Похожие заказы — только у новых заявок: проверить на дубль до того, как
     * браться за работу (просьба владельца 11.12.2026). Номера — ссылки.
     */
    duplicates?: Array<{ orderNumber: string; matchedText: string; statusName: string; manager: string | null }>;
};

export type MyDay = {
    date: string;
    managerId: number | null;
    now: NextAction | null;
    next: NextAction[];
    all: NextAction[];
    counts: { urgent: number; next: number; planned: number; development: number; total: number; done: number };
    plan: {
        target: number;
        fact: number;
        forecast: number;
        factPct: number;
        forecastPct: number;
        workdaysLeft: number;
        perDay: number;
        /** Когда зарплата считала снимок: цифра не живая, и это видно человеку. */
        computedAt: string | null;
        /** Сколько заказов засчитано в факт — чтобы число раскладывалось. */
        soldOrders: number;
    };
    funnel: FunnelStage[];
    metrics: {
        callsToday: number;
        talksToday: number;
        ordersMonth: number;
        revenueMonth: number;
        /** Разговоры, из которых сложилось «Звонков сегодня»: число должно раскладываться. */
        calls: Array<{
            at: string;
            direction: string;
            durationSec: number;
            phone: string | null;
            orderNumber: string | null;
            orderGuessed: boolean;
            answered: boolean;
            /** Ссылка на запись разговора в хранилище Телфина; null — записи нет. */
            recordingUrl: string | null;
        }>;
    };
};

const money = (value: unknown) => Number(value ?? 0) || 0;

/**
 * Вес действия.
 *
 * По просьбе владельца приоритет считается не временем создания, а деньгами и
 * срочностью: «позвонить по сделке на 730 000 ₽, где клиент решает сегодня»
 * должно стоять выше очередного холодного звонка.
 */
function weigh(params: { amount: number; kind: ActionKind; slaLeftMinutes: number | null; daysSilent: number }): number {
    // Деньги — основа веса, но логарифмом: сделка на 10 млн важнее сделки на
    // 100 тысяч, но не в сто раз, иначе мелкие задачи не будут делаться никогда.
    const moneyWeight = Math.log10(Math.max(params.amount, 1) + 1) * 10;

    const kindWeight =
        params.kind === 'lead' ? 60 : params.kind === 'promise' ? 50 : params.kind === 'stale' ? 20 : 30;

    // Горящий лид: чем меньше осталось до конца SLA, тем выше.
    const slaWeight =
        params.slaLeftMinutes === null ? 0 : Math.max(0, (LEAD_SLA_MINUTES - params.slaLeftMinutes) * 2);

    // Молчание копит вес, но не бесконечно: через месяц заказ не становится
    // важнее сегодняшнего обещания клиенту.
    const silenceWeight = Math.min(params.daysSilent, 30);

    return Math.round(moneyWeight + kindWeight + slaWeight + silenceWeight);
}

/**
 * Зависший заказ: сколько дней по нему нет движения.
 *
 * null — заказ в план не идёт: либо его трогали недавно, либо он ждёт
 * назначенного клиенту срока.
 *
 * Ирина Гордеева 03.11.2026 (доработка №76): «Указано, что нет движения
 * 6 дней, дозвон был вчера т.е 02.11 и стоит созвон на пятницу 06.11». Здесь
 * было две ошибки, и обе в одном месте:
 *
 *   1. Молчание считалось по времени в статусе (`status_since`). Звонок,
 *      письмо и комментарий статус не меняют — работа по заказу счётчик не
 *      сбрасывала. Считаем по последнему касанию, как бот-РОП.
 *   2. Дата следующего контакта не смотрелась вовсе, хотя по закону она
 *      неприкосновенна: заказ с созвоном в пятницу не зависший, он ждёт срока,
 *      и в план дня до пятницы не попадает.
 */
export function staleSilence(params: {
    lastTouchAt: string | null | undefined;
    contactDate: string | null | undefined;
    today: Date;
    staleDays: number;
}): number | null {
    // Дата контакта в будущем — решение человека, заказ до неё не трогаем.
    if (params.contactDate) {
        const contact = new Date(`${String(params.contactDate).slice(0, 10)}T23:59:59`);
        if (Number.isFinite(contact.getTime()) && contact.getTime() > params.today.getTime()) return null;
    }

    if (!params.lastTouchAt) return null;
    const silent = daysBetween(params.lastTouchAt, params.today);
    return silent >= params.staleDays ? silent : null;
}

function daysBetween(from: string | null | undefined, to = new Date()): number {
    if (!from) return 0;
    const start = new Date(from).getTime();
    if (!Number.isFinite(start)) return 0;
    return Math.max(0, Math.floor((to.getTime() - start) / 86400000));
}

/** Рабочих дней в месяце и сколько осталось, считая сегодня. */
export function workdays(today: Date): { total: number; left: number; passed: number } {
    const year = today.getFullYear();
    const month = today.getMonth();
    const last = new Date(year, month + 1, 0).getDate();

    let total = 0;
    let left = 0;
    for (let day = 1; day <= last; day += 1) {
        const weekday = new Date(year, month, day).getDay();
        if (weekday === 0 || weekday === 6) continue;
        total += 1;
        if (day >= today.getDate()) left += 1;
    }

    return { total, left, passed: Math.max(1, total - left + 1) };
}

/** План, факт и прогноз месяца — из настроек мотивации, как у зарплаты и бота. */
export async function loadPlan(managerId: number, today: Date) {
    const { data: planRow } = await supabase
        .from('salary_plan')
        .select('target')
        .eq('year', today.getFullYear())
        .eq('month', today.getMonth() + 1)
        .eq('metric', 'revenue_no_vat')
        .eq('manager_id', managerId)
        .maybeSingle();

    const target = money((planRow as any)?.target);

    // Факт — из снимка зарплаты, а не из своей формулы: правило расчёта денег
    // одно и живёт в движке ЗП (см. lib/salary/month-fact.ts).
    const snapshot = await loadManagerMonthFact(managerId, today.getFullYear(), today.getMonth() + 1);
    const fact = money(snapshot.revenueNoVat);

    const { total, left, passed } = workdays(today);
    // Прогноз — текущий темп до конца месяца. Это не обещание, а продолжение
    // того, что уже сделано: по нему видно, хватит ли темпа.
    const forecast = Math.round((fact / passed) * total);

    return {
        target,
        fact,
        forecast,
        factPct: target > 0 ? Math.round((fact / target) * 100) : 0,
        forecastPct: target > 0 ? Math.round((forecast / target) * 100) : 0,
        workdaysLeft: left,
        perDay: left > 0 ? Math.max(0, Math.round((target - fact) / left)) : 0,
        computedAt: snapshot.computedAt,
        soldOrders: snapshot.ordersCount,
    };
}

/** Этап воронки: у рабочих — всё, что в этапе сейчас, у остальных — за месяц. */
export type FunnelStage = { name: string; color: string | null; count: number; amount: number; current: boolean };

/**
 * Какие этапы — «в работе», то есть считаются целиком, без оглядки на месяц.
 *
 * Списка этапов в коде нет: берём с доски. Рабочие этапы — все до последнего,
 * где есть действующий статус с отметкой «рабочий». «Производство» такой отметки
 * не имеет (менеджер там не продаёт), но стоит на доске между рабочими этапами —
 * заказ в нём ещё живой, и в воронке он нужен.
 */
export function currentStageIds(statuses: StatusDirectoryRow[]): Set<string> {
    const last = Math.max(
        -Infinity,
        ...statuses.filter((s) => s.active && s.isWorking && s.groupId).map((s) => s.groupOrdering),
    );
    return new Set(statuses.filter((s) => s.groupId && s.groupOrdering <= last).map((s) => String(s.groupId)));
}

/** Раскладка заказов по этапам — в порядке доски. */
export function buildFunnel(
    orders: Array<{ status: unknown; totalsumm: unknown }>,
    statuses: StatusDirectoryRow[],
): FunnelStage[] {
    const current = currentStageIds(statuses);
    const stageOf = byStatusCode(
        statuses.filter((s) => s.groupId).map((s) => ({ code: s.code, external_code: s.externalCode, stage: s })),
        (row) => row.stage,
    );

    const totals = new Map<string, FunnelStage & { ordering: number }>();
    for (const order of orders) {
        const stage = stageOf.get(String(order.status));
        if (!stage?.groupId) continue;
        const total = totals.get(stage.groupId) ?? {
            name: stage.groupName ?? 'Без этапа',
            color: stage.color,
            count: 0,
            amount: 0,
            current: current.has(stage.groupId),
            ordering: stage.groupOrdering,
        };
        total.count += 1;
        total.amount += money(order.totalsumm);
        totals.set(stage.groupId, total);
    }

    return Array.from(totals.values())
        .sort((a, b) => a.ordering - b.ordering)
        .map(({ ordering, ...rest }) => rest);
}

/**
 * Воронка менеджера по этапам доски.
 *
 * Рабочие этапы показывают все заказы, которые в них сейчас (решение владельца
 * 23.12.2026). До этого вся воронка считалась по заказам, созданным в текущем
 * месяце, и счёт, выставленный в ноябре, в декабре пропадал: у менеджера висело
 * два счёта на оплате, а этапа «На оплате» на экране не было вовсе. Закрытые
 * этапы остаются за месяц — за всё время там тысячи заказов.
 */
async function loadFunnel(managerId: number, today: Date): Promise<FunnelStage[]> {
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10);

    const statuses = await loadStatusDirectory({ withInactive: true });
    const stages = currentStageIds(statuses);
    const currentCodes = Array.from(
        new Set(
            statuses
                .filter((s) => s.groupId && stages.has(s.groupId))
                .flatMap((s) => statusKeysOf({ code: s.code, external_code: s.externalCode })),
        ),
    );
    const isCurrent = new Set(currentCodes);

    const ordersOf = () =>
        supabase.from('orders').select('status, totalsumm').eq('manager_id', managerId).is('crm_deleted_at', null);

    const [{ data: inWork }, { data: ofMonth }] = await Promise.all([
        ordersOf().in('status', currentCodes).limit(5000),
        ordersOf().gte('created_at', monthStart).limit(5000),
    ]);

    return buildFunnel(
        [...((inWork ?? []) as any[]), ...((ofMonth ?? []) as any[]).filter((o) => !isCurrent.has(String(o.status)))],
        statuses,
    );
}

/**
 * Сегодняшние звонки менеджера — из того же источника, что и отчёты.
 *
 * Берём ровно тот срез, который вечером показывает бот-РОП
 * (`sales_rop_call_day`): одно число на всю систему, и сойтись с отчётом оно
 * обязано. Раньше здесь читалась `retailcrm_calls` напрямую, и с 09.10.2026 —
 * с отвязки от RetailCRM — у всех менеджеров тут стояли нули при живой
 * телефонии. Мёртвая таблица отвечает пустотой, а пустота выглядит как
 * «звонков не было», поэтому поломка месяц никого не разбудила.
 */
export async function loadDayCalls(managerId: number, date: string) {
    const { data } = await supabase.rpc('sales_rop_day_calls', { p_date: date, p_manager: String(managerId) });
    // Расшифровку в интерфейс не отдаём: она тут не нужна, а весит.
    return ((data ?? []) as any[]).map((row) => ({
        at: String(row.call_at),
        direction: String(row.direction ?? ''),
        durationSec: Number(row.duration_sec ?? 0),
        phone: row.phone ? String(row.phone) : null,
        orderNumber: row.order_number ? String(row.order_number) : null,
        /** Привязка установлена или номер заказа угадан по телефону клиента. */
        orderGuessed: String(row.order_source ?? '') === 'telefon',
        // Разговором считаем тот звонок, где дозвонились: гудки работой не
        // являются. Правило одно на систему — `public.call_answered`.
        answered: Boolean(row.answered),
        recordingUrl: row.recording_url ? String(row.recording_url) : null,
    }));
}

export async function loadMetrics(managerId: number, today: Date) {
    const date = today.toISOString().slice(0, 10);
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10);

    const [calls, { count: ordersMonth }] = await Promise.all([
        // Тот же список, который вечером разбирает бот-РОП. Счётчик считается по
        // нему, а не отдельным запросом: число и список, из которого оно
        // сложилось, тогда не могут разойтись.
        loadDayCalls(managerId, date),
        supabase
            .from('orders')
            .select('order_id', { count: 'exact', head: true })
            .eq('manager_id', managerId)
            .is('crm_deleted_at', null)
            .gte('created_at', monthStart),
    ]);

    return {
        callsToday: calls.length,
        talksToday: calls.filter((call) => call.answered).length,
        ordersMonth: Number(ordersMonth ?? 0),
        revenueMonth: 0,
        calls,
    };
}

/**
 * Очередь действий.
 *
 * Берём план дня бота (он уже отобрал заказы и объяснил причину), добавляем
 * новые заявки с горящим SLA и зависшие сделки, после чего выстраиваем всё по
 * весу. Менеджер очередь не составляет — её составляет система.
 */
export async function loadQueue(managerId: number, today: Date): Promise<NextAction[]> {
    const date = today.toISOString().slice(0, 10);
    const actions: NextAction[] = [];
    const seen = new Set<number>();

    const { data: tasks } = await supabase
        .from('sales_rop_task')
        .select('order_id, order_number, client, amount, reason_text, reason_code, status_name, touched, touch_kind, client_card_id')
        .eq('plan_date', date)
        .eq('manager_id', managerId);

    // Советы ИИ по тем же заказам: «что сделать / почему / о чём спросить».
    // Их пишет бот-РОП, и в плане дня человек читает те же слова, что в чате.
    const taskOrderIds = ((tasks ?? []) as any[]).map((t) => Number(t.order_id)).filter(Boolean);
    const adviceByOrder = new Map<string, { action: string; why: string | null; offer: string | null }>();

    if (taskOrderIds.length) {
        const { data: advices } = await supabase
            .from('sales_task_advice')
            .select('order_id, reason_code, action, why, offer')
            .in('order_id', taskOrderIds);

        for (const row of ((advices ?? []) as any[])) {
            if (!row.action) continue;
            adviceByOrder.set(`${Number(row.order_id)}:${row.reason_code}`, {
                action: String(row.action),
                why: row.why ? String(row.why) : null,
                offer: row.offer ? String(row.offer) : null,
            });
        }
    }

    for (const row of ((tasks ?? []) as any[])) {
        const orderId = Number(row.order_id);
        seen.add(orderId);

        const reasonCode = String(row.reason_code ?? '');
        const promise = reasonCode === 'contact_today';
        // Блок задачи считает бот-РОП — там же, где отбирает её в план: два
        // места с одним правилом разъехались бы в первый же день.
        const block = taskBlock(reasonCode);
        const kind: ActionKind = block === 'development' ? 'development' : promise ? 'promise' : 'plan';
        actions.push({
            orderId,
            orderNumber: String(row.order_number ?? ''),
            client: row.client || 'Покупатель не указан',
            clientCardId: row.client_card_id ? Number(row.client_card_id) : null,
            amount: money(row.amount),
            statusName: row.status_name || '',
            action: promise ? 'Позвонить' : 'Связаться',
            reason: row.reason_text || '',
            kind,
            block,
            weight: weigh({ amount: money(row.amount), kind, slaLeftMinutes: null, daysSilent: 0 }),
            slaLeftMinutes: null,
            advice: adviceByOrder.get(`${orderId}:${row.reason_code}`) ?? null,
            done: row.touched === true,
        });
    }

    // Новые заявки: пока по ним не ответили, время идёт — это самое срочное.
    const { data: leads } = await supabase
        .from('orders')
        .select('order_id, number, created_at, totalsumm, status, raw_payload')
        .eq('manager_id', managerId)
        .is('crm_deleted_at', null)
        .in('status', ['novyi-1', 'zapros-kontaktov'])
        .gte('created_at', `${date}T00:00:00`)
        .order('created_at', { ascending: false })
        .limit(50);

    for (const row of ((leads ?? []) as any[])) {
        const orderId = Number(row.order_id);
        if (seen.has(orderId)) continue;
        seen.add(orderId);

        const minutes = Math.floor((today.getTime() - new Date(row.created_at).getTime()) / 60000);
        const left = LEAD_SLA_MINUTES - minutes;
        const payload = row.raw_payload ?? {};

        actions.push({
            orderId,
            orderNumber: String(row.number ?? orderId),
            client: payload?.contragent?.legalName || payload?.customer?.nickName || payload?.firstName || 'Покупатель не указан',
            amount: money(row.totalsumm),
            statusName: 'Новая заявка',
            action: 'Взять в работу',
            reason: left > 0
                ? `Заявка поступила ${minutes} мин назад, ответить осталось ${left} мин`
                : `Заявка поступила ${minutes} мин назад — срок ответа вышел`,
            kind: 'lead',
            block: 'active',
            weight: weigh({ amount: money(row.totalsumm), kind: 'lead', slaLeftMinutes: left, daysSilent: 0 }),
            slaLeftMinutes: left,
            advice: null,
            done: false,
        });
    }

    // Похожие заказы у новых заявок. Считаются один раз при сборке дня — экран
    // не опрашивает сервер, нагрузки это не добавляет (≈0,2 с на заявки дня).
    // Сломался поиск — день всё равно собирается, просто без пометки.
    const leadActions = actions.filter((a) => a.kind === 'lead');
    if (leadActions.length) {
        try {
            const found = await loadDuplicateCandidates(leadActions.map((a) => a.orderId));
            for (const action of leadActions) {
                const list = found.get(action.orderId);
                if (!list?.length) continue;
                action.duplicates = list.slice(0, 5).map((c) => ({
                    orderNumber: c.orderNumber,
                    // Вид дубля — словами (владелец 11.12.2026).
                    matchedText: c.kind === 'tender'
                        ? `возможный дубль на тендер: ${c.matchedItems ?? c.matchedText}`
                        : `повтор заявки клиента: ${c.matchedText}`,
                    statusName: c.statusName,
                    manager: c.manager,
                }));
            }
        } catch (e: any) {
            console.error('[my-day] поиск дублей:', e?.message ?? e);
        }
    }

    // Зависшие деньги: сделка в работе, а движения нет. Отдельной аналитики для
    // этого не нужно — это такие же действия в общей очереди.
    //
    // Время в статусе здесь только предварительный отбор, и он честный: смена
    // статуса — тоже касание, поэтому заказ, который трогали за последние
    // STALE_DAYS, в статусе столько не стоит. Зависший он или нет, решает
    // последнее касание — ниже, после `orders_last_touch`.
    const { data: stale } = await supabase
        .from('orders')
        .select('order_id, number, totalsumm, status, status_since, raw_payload')
        .eq('manager_id', managerId)
        .is('crm_deleted_at', null)
        .in('status', ['v-proscete', 'na-soglasovanii', 'raschet', 'ozidanie-tz'])
        .lt('status_since', new Date(today.getTime() - STALE_DAYS * 86400000).toISOString())
        .order('totalsumm', { ascending: false })
        .limit(50);

    const staleRows = ((stale ?? []) as any[]).filter((row) => !seen.has(Number(row.order_id)));

    // Когда эти заказы последний раз трогали — одной выборкой и одним
    // определением касания на систему (`orders_last_touch`).
    const touchAt = new Map<number, string>();
    if (staleRows.length) {
        const { data: touches } = await supabase.rpc('orders_last_touch', {
            p_order_ids: staleRows.map((row) => Number(row.order_id)),
        });
        for (const row of ((touches ?? []) as any[])) {
            if (row.last_touch_at) touchAt.set(Number(row.order_id), String(row.last_touch_at));
        }
    }

    for (const row of staleRows) {
        const orderId = Number(row.order_id);
        const payload = row.raw_payload ?? {};

        const silent = staleSilence({
            lastTouchAt: touchAt.get(orderId) ?? row.status_since,
            contactDate: payload?.customFields?.[CUSTOM_FIELD_CODES.nextContact],
            today,
            staleDays: STALE_DAYS,
        });
        if (silent === null) continue;

        seen.add(orderId);

        actions.push({
            orderId,
            orderNumber: String(row.number ?? orderId),
            client: payload?.contragent?.legalName || payload?.customer?.nickName || payload?.firstName || 'Покупатель не указан',
            amount: money(row.totalsumm),
            statusName: payload?.status ?? '',
            action: 'Связаться',
            reason: `Нет движения ${silent} дн.`,
            kind: 'stale',
            block: 'active',
            weight: weigh({ amount: money(row.totalsumm), kind: 'stale', slaLeftMinutes: null, daysSilent: silent }),
            slaLeftMinutes: null,
            advice: null,
            done: false,
        });
    }

    /**
     * Что уже сделано сегодня — считаем на лету, а не ждём ночной сверки.
     *
     * Ирина Гордеева 12.10.2026: «задачи не уходят, даже если они выполнены,
     * так и висят списком на день». Отметку `touched` в плане ставил вечерний
     * прогон бота-РОПа, поэтому днём список не менялся.
     *
     * Касания считает та же функция базы, что и у бота (`sales_rop_touches`):
     * звонок, письмо, смена статуса, правка, комментарий, перенос даты. Что
     * из этого закрывает задачу, решает одно правило — `touchClosesTask`:
     * перенос даты не закрывает, им задачу только откладывают.
     */
    const { data: touchRows } = await supabase.rpc('sales_rop_touches', { p_date: date });
    const touched = new Map<number, string>(
        ((touchRows ?? []) as any[]).map((r) => [Number(r.order_id), String(r.touch_kind)]),
    );

    for (const action of actions) {
        const kind = touched.get(action.orderId);
        if (!kind) continue;
        // Подпись ставим всегда: даже если задача не закрыта, видно, что с
        // заказом сегодня делали.
        action.doneBy = kind;
        action.done = touchClosesTask(kind);
    }

    return actions.sort(compareActions);
}

export async function loadMyDay(managerId: number | null, today = new Date()): Promise<MyDay> {
    const date = today.toISOString().slice(0, 10);

    if (!managerId) {
        return {
            date,
            managerId: null,
            now: null,
            next: [],
            all: [],
            counts: { urgent: 0, next: 0, planned: 0, development: 0, total: 0, done: 0 },
            plan: { target: 0, fact: 0, forecast: 0, factPct: 0, forecastPct: 0, workdaysLeft: 0, perDay: 0, computedAt: null, soldOrders: 0 },
            funnel: [],
            metrics: { callsToday: 0, talksToday: 0, ordersMonth: 0, revenueMonth: 0, calls: [] },
        };
    }

    const [queue, plan, funnel, metrics] = await Promise.all([
        loadQueue(managerId, today),
        loadPlan(managerId, today),
        loadFunnel(managerId, today),
        loadMetrics(managerId, today),
    ]);

    const open = queue.filter((a) => !a.done);

    return {
        date,
        managerId,
        now: open[0] ?? null,
        next: open.slice(1, 5),
        all: queue,
        counts: {
            // Срочное — то, что нельзя потерять сегодня: горящие заявки и обещания.
            urgent: open.filter((a) => a.kind === 'lead' || a.kind === 'promise').length,
            next: open.filter((a) => a.kind === 'plan').length,
            planned: open.filter((a) => a.kind === 'stale').length,
            development: open.filter((a) => a.block === 'development').length,
            total: queue.length,
            done: queue.filter((a) => a.done).length,
        },
        plan: { ...plan },
        funnel,
        metrics: { ...metrics, revenueMonth: plan.fact },
    };
}

export { LEAD_SLA_MINUTES, STALE_DAYS, CUSTOM_FIELD_CODES };
