/**
 * «Мой день → что делать сейчас»: сборка дня из базы.
 *
 * Состав — тот же план дня бота-РОПа (`sales_rop_task`), плюс новые заявки и
 * тендеры с созвоном на сегодня. Порядок и отработку решают правила
 * `now-rules.ts`. Считается на лету при открытии экрана и после каждого
 * действия — фонового опроса нет (ЗАКОН о нагрузке).
 *
 * Своё пишем только в `sales_rop_now_event`: прочитан ли план, какой заказ
 * взят, недозвон, «не могу сейчас», «перезвонить позже» со временем, нужен ли
 * документ.
 */
import { supabase } from '@/utils/supabase';
import { isClientDevManager } from '@/lib/client-dev-managers';
import { CARRIED_PREFIX, DUE_PREFIX, issueClientDevDay, shouldIssueAfterLeftovers } from '@/lib/sales-rop/client-dev-plan';
import { byStatusCode } from '@/lib/own-crm/status-code';
import { moscowShift, moscowShiftByAddress, moscowShiftByRegion } from '@/lib/own-crm/phone-timezone';
import { orderPhonesOf } from '@/lib/own-crm/phones';
import { catchUpFreshCalls } from '@/lib/calls/fresh-calls';
import { loadMissedForManager, type MissedTask } from '@/lib/sales-rop/missed-calls';
import { formatPhone, isTalk, missedReason, moscowClock, phoneKey } from '@/lib/sales-rop/missed-calls-rules';
import { botSummary, botWindow } from '@/lib/sales-rop/voicebot-rules';
import { AGENT_NAMES, DELEGATE_SETTINGS, EV_DELEGATE_CALL, EV_DELEGATE_REDIAL, EV_DELEGATE_RESULT, delegationOf, type DelegateAgent, type Delegation } from '@/lib/sales-rop/delegate-rules';
import { loadMailTasks } from '@/lib/sales-rop/now-mail';
import { attachBriefs, attachOrigins, datedReason, type PlanBrief } from '@/lib/sales-rop/now-reasons';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';
import {
    BLOCK_TITLES,
    DEFAULT_NOW_SETTINGS,
    DEFAULT_STATUS_BLOCKS,
    blocksForWorking,
    fitDay,
    NOW_DONE_RULE,
    blockFor,
    mailCountsAsAction,
    callLaterGate,
    callLaterWindow,
    clientClock,
    countNoAnswers,
    formatClock,
    dayProgressOf,
    heldOrderId,
    takenTodayOrderIds,
    closedBySelf,
    carriesOver,
    isDone,
    missingParts,
    partialNext,
    PART_LABELS,
    taskTouchedToday,
    moscowMinutes,
    orderQueue,
    parseClock,
    pickCurrent,
    takenState,
    waitingAfterNoAnswer,
    noAnswerGate,
    type DialedCall,
    waitingCallBack,
    whyHere,
    type ClientClock,
    type DayProgress,
    type DoneParts,
    type NowBlock,
    type NowSettings,
    type QueueItem,
} from '@/lib/sales-rop/now-rules';

export type NowCard = QueueItem & {
    orderId: number;
    orderNumber: string;
    client: string;
    clientCardId: number | null;
    statusName: string;
    blockTitle: string;
    reason: string;
    /** Откуда взялась задача: кто назначил, кто передал, последняя запись, совет ИИ-РОПа. */
    origin?: string[];
    advice: { action: string; why: string | null; offer: string | null } | null;
    /** Резюме для утреннего списка: что сделать и почему. */
    brief?: PlanBrief | null;
    phone: string | null;
    /** Почта заказа — можно ли передать Семёну. */
    email?: string | null;
    /** Передан Семёну или Василисе сегодня: где дело и чем кончилось. */
    delegation?: Delegation | null;
    contactDate: string | null;
    deferReason: string | null;
    why: string | null;
    docWhat: string | null;
    /** Задача делается письмом: клиент написал, а ответа нет. */
    byMail: boolean;
    done: boolean;
    /** Чем закрыт: «недозвон ×3», «разговор + итог + шаг», «письмо». */
    doneBy: string | null;
    /** Действия совершены — можно нажать «Дальше». */
    ready?: boolean;
    /** «Дальше» открыто неполной отработкой (2 из 3) — заказ вернётся в конец дня. */
    partial?: boolean;
    /** «Перезвонить позже»: можно ли нажать и какие номера уже набраны сегодня. */
    callLater?: {
        allowed: boolean;
        phones: Array<{ number: string; dialed: boolean }>;
        hint: string | null;
        /** Когда можно назначить звонок, по Москве «ЧЧ:ММ»: наш рабочий день ∩ рабочие часы клиента. */
        from: string;
        to: string;
    };
    /** «Не дозвонились»: активна, только если был исходящий звонок клиенту без разговора. Только у текущей карточки. */
    noAnswerGate?: { allowed: boolean; hint: string | null };
    readyText?: string | null;
    /**
     * Задачи из карточки заказа, с которыми работает менеджер (только у
     * карточки вида «задача»): несделанные со сроком по сегодня и тронутые сегодня.
     */
    tasks?: NowTask[];
};

export type NowTask = { id: string; title: string; dueDate: string | null; dueTime: string | null; done: boolean };

export type NowDay = {
    date: string;
    managerId: number;
    managerName: string;
    preview: boolean;
    clock: string;
    phase: 'calls' | 'docs';
    callsUntil: string;
    planRead: boolean;
    current: NowCard | null;
    queue: NowCard[];
    done: NowCard[];
    excluded: Array<{ orderNumber: string; client: string; statusName: string }>;
    rule: string;
    /** Кому можно передать заказы из утреннего списка — выключатели в настройках. */
    delegate: Record<DelegateAgent, boolean>;
    /** Что пока не подключено — показываем в интерфейсе (ЗАКОН о заглушках). */
    stubs: string[];
};

const EVENT_KINDS = [
    'plan_read', 'take', 'next', 'carry_over', 'no_answer', 'cant_now', 'call_later', 'doc_needed', 'doc_sent',
    'sim_call', 'sim_note', 'sim_step', 'sim_email',
] as const;
export type NowEventKind = (typeof EVENT_KINDS)[number];
export const isEventKind = (v: unknown): v is NowEventKind => EVENT_KINDS.includes(v as any);

/** Дата по московскому календарю. */
export function moscowDate(now: Date): string {
    return new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
}

/** Таблица «статус → блок дня» с поправкой из настроек — без галочки «Рабочий». */
export async function loadStatusBlocks(): Promise<Record<string, NowBlock>> {
    const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', 'now_status_blocks').maybeSingle();
    return statusBlocksFrom((data as any)?.value);
}

function statusBlocksFrom(value: unknown): Record<string, NowBlock> {
    try {
        if (value) return { ...DEFAULT_STATUS_BLOCKS, ...JSON.parse(String(value)) };
    } catch {
        // Битый JSON в настройке — работаем по умолчанию, а не падаем.
    }
    return DEFAULT_STATUS_BLOCKS;
}

async function loadNowSettings(managerId: number): Promise<{ s: NowSettings; blocks: Record<string, NowBlock>; delegate: Record<DelegateAgent, boolean> }> {
    // Два независимых чтения — разом, а не друг за другом.
    const [{ data }, { data: working, error: workingError }] = await Promise.all([
        supabase.from('sales_rop_settings').select('key, value').or('key.like.now_%,key.eq.voicebot_enabled'),
        supabase.from('status_settings').select('code').eq('is_working', true),
    ]);
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '')]));
    const num = (k: string, d: number) => (map.has(k) && Number.isFinite(Number(map.get(k))) ? Number(map.get(k)) : d);

    const table = statusBlocksFrom(map.get('now_status_blocks'));
    // Какие статусы рабочие — галочка «Рабочий» на доске статусов (владелец 13.12.2026).
    if (workingError) throw new Error(`рабочие статусы не загрузились: ${workingError.message}`);
    const blocks = blocksForWorking(((working ?? []) as any[]).map((r) => String(r.code)), table);

    return {
        blocks,
        delegate: {
            semen: map.get(DELEGATE_SETTINGS.semen) === 'true',
            vasilisa: map.get(DELEGATE_SETTINGS.vasilisa) === 'true' && map.get('voicebot_enabled') === 'true',
        },
        s: {
            callsUntil: map.get('now_calls_until') || DEFAULT_NOW_SETTINGS.callsUntil,
            clientFrom: num('now_client_from', DEFAULT_NOW_SETTINGS.clientFrom),
            clientTo: num('now_client_to', DEFAULT_NOW_SETTINGS.clientTo),
            noAnswerReturnMinutes: num('now_no_answer_return_minutes', DEFAULT_NOW_SETTINGS.noAnswerReturnMinutes),
            noAnswerLimit: num('now_no_answer_limit', DEFAULT_NOW_SETTINGS.noAnswerLimit),
            dayEnd: map.get('now_day_end') || DEFAULT_NOW_SETTINGS.dayEnd,
            // Выключатель — для менеджеров ОП. У менеджера развития это вся его
            // работа: 15.12.2026 план у него был, а экран показывал пустой день.
            developmentEnabled: (map.has('now_development_enabled')
                ? map.get('now_development_enabled') === 'true'
                : DEFAULT_NOW_SETTINGS.developmentEnabled) || await isClientDevManager(managerId),
            dayMax: num('now_day_max', DEFAULT_NOW_SETTINGS.dayMax),
            partialNextMin: num('now_partial_next_min', DEFAULT_NOW_SETTINGS.partialNextMin),
        },
    };
}

type OrderRow = {
    order_id: number;
    number: string;
    status: string;
    manager_id: number | null;
    totalsumm: number | null;
    phone: string | null;
    email: string | null;
    region: string | null;
    legal_address: string | null;
    contact_date: string | null;
    legal_name: string | null;
    nick_name: string | null;
    first_name: string | null;
    created_at: string | null;
    payload_phone: string | null;
    additional_phone: string | null;
    contact_phones: unknown;
    customer_phones: unknown;
    dop2: string | null;
    dop3: string | null;
};

const ORDER_COLUMNS = [
    'order_id', 'number', 'status', 'manager_id', 'totalsumm', 'phone', 'email', 'created_at',
    'region:raw_payload->delivery->address->>region',
    // Юридический адрес из реквизитов — пояс клиента с мобильным номером.
    'legal_address:raw_payload->contragent->>legalAddress',
    'contact_date:raw_payload->customFields->>data_kontakta',
    'legal_name:raw_payload->contragent->>legalName',
    'nick_name:raw_payload->customer->>nickName',
    'first_name:raw_payload->>firstName',
    // Все телефоны заказа — для «Перезвонить позже» (см. orderPhonesOf).
    'customer_phones',
    'payload_phone:raw_payload->>phone',
    'additional_phone:raw_payload->>additionalPhone',
    'contact_phones:raw_payload->contact->phones',
    'dop2:raw_payload->customFields->>dop_telefon2',
    'dop3:raw_payload->customFields->>dop_telefon3',
].join(', ');

export async function loadNow(params: {
    managerId: number;
    preview: boolean;
    now?: Date;
    actor?: string | null;
    /** Только посмотреть: взятый заказ не запоминать (проверка «день отработан»). */
    peek?: boolean;
}): Promise<NowDay> {
    const now = params.now ?? new Date();
    const date = moscowDate(now);
    const from = new Date(`${date}T00:00:00+03:00`).toISOString();
    const to = new Date(`${date}T23:59:59+03:00`).toISOString();
    const { s, blocks, delegate } = await loadNowSettings(params.managerId);
    // В выходные и праздники план дня не формируется (владелец 13.12.2026).
    if (!params.peek && !params.preview && isWorkingDay(date, await loadWorkCalendar())) {
        await ensureCarryOver(params.managerId, date);
    }
    // Только что закончил разговор — забрать его из Телфина и привязать сейчас,
    // а не ждать опроса: иначе «Дальше» появлялась через 1,5–3 минуты
    // (Матвеева, 14.12.2026). Подробно — lib/calls/fresh-calls.ts.
    if (!params.peek) await catchUpFreshCalls(params.managerId, now);

    /**
     * Пропущенные звонки и письма клиентов от остального расчёта не зависят —
     * запускаем их сразу, результат забираем ниже, где он нужен. Иначе их
     * полтора десятка запросов вставали в общую очередь друг за другом.
     * Пропущенные заранее — только при просмотре (peek): в рабочем режиме они
     * пишут в базу, и порядок с остальным чтением дня не меняем.
     */
    const loadMissed = () => loadMissedForManager({
        managerId: params.managerId,
        dayFrom: from,
        dayTo: to,
        refresh: !params.peek,
        now,
    }).catch(() => ({ tasks: [] as MissedTask[], awaitingOrderIds: [] as number[] }));
    const missedEarly = params.peek ? loadMissed() : null;
    const mailedEarly = loadWorkCalendar()
        .then((calendar) => loadMailTasks({ managerId: params.managerId, date, dayFrom: from, now, calendar, orderColumns: ORDER_COLUMNS }))
        .catch((e) => { console.error('[now] письма клиентов:', e?.message || e); return [] as Awaited<ReturnType<typeof loadMailTasks>>; });

    /**
     * Состав дня (владелец 10.12.2026): три источника, больше ничего.
     *   1. Заказы, где дата следующего контакта — сегодня (живая, включая
     *      поставленную днём) или уже прошла: просроченный — обязательно.
     *   2. Задачи в карточках заказов со сроком на сегодня.
     *   3. То, что решил добавить ИИ-РОП (`sales_rop_task`).
     */
    const [{ data: manager }, { data: events }, { data: tasks }, { data: datedToday }, { data: overdue }, { data: statuses }, { data: dueTasks }] =
        await Promise.all([
            supabase.from('managers').select('first_name, last_name').eq('id', params.managerId).maybeSingle(),
            supabase
                .from('sales_rop_now_event')
                .select('id, order_id, kind, payload, created_at')
                .eq('manager_id', params.managerId)
                .eq('plan_date', date)
                .eq('preview', params.preview)
                .order('created_at', { ascending: true }),
            supabase
                .from('sales_rop_task')
                .select('order_id, order_number, client, amount, reason_text, reason_code, status_name, client_card_id')
                .eq('plan_date', date)
                .eq('manager_id', params.managerId),
            supabase
                .from('orders')
                .select(ORDER_COLUMNS)
                .eq('manager_id', params.managerId)
                .is('crm_deleted_at', null)
                .eq('data_kontakta', date)
                .limit(500),
            // Просроченные — только в рабочих статусах: прошедшая дата —
            // обязательно в план (владелец 10.12.2026). Отменённых с забытой
            // датой у одного менеджера сотни, общая выборка с лимитом их бы
            // и вернула вместо живых.
            supabase
                .from('orders')
                .select(ORDER_COLUMNS)
                .eq('manager_id', params.managerId)
                .is('crm_deleted_at', null)
                .lt('data_kontakta', date)
                .in('status', Object.keys(blocks).filter((k) => blocks[k] !== 'off'))
                .order('data_kontakta', { ascending: true })
                .limit(2000),
            supabase.from('crm_statuses').select('code, external_code, name'),
            supabase
                .from('order_tasks')
                .select('id, order_number, title, due_date, due_time, done, created_at, updated_at')
                // Несделанная задача из карточки не сгорает: просроченная
                // остаётся в плане, пока её не отметят (владелец 11.12.2026).
                .lte('due_date', date)
                .eq('done', false)
                .limit(2000),
        ]);

    // Просроченные — только живая работа менеджера. Заказы не для менеджера
    // (отгружен, производство, отмена, тендер) с забытой датой в выборку дальше
    // не идут: иначе каждый пересчёт тащил бы по ним историю и звонки.
    const dated = [...((datedToday ?? []) as any[]), ...((overdue ?? []) as any[])];
    const datedRows = dated.filter((o) => {
        const contact = String(o.contact_date ?? '').slice(0, 10);
        if (contact === date) return true;
        return blockFor({ statusCode: o.status, map: blocks }) !== 'off';
    });

    // Задачи в карточках — только по заказам этого менеджера.
    const dueByNumber = new Map<string, string[]>();
    for (const t of ((dueTasks ?? []) as any[])) {
        const n = String(t.order_number ?? '');
        if (!n) continue;
        const due = String(t.due_date ?? '').slice(0, 10);
        const late = due && due < date ? `просрочена с ${due.split('-').reverse().slice(0, 2).join('.')}: ` : '';
        dueByNumber.set(n, [...(dueByNumber.get(n) ?? []), `${late}${t.due_time && !late ? `${String(t.due_time).slice(0, 5)} ` : ''}${t.title ?? 'задача'}`]);
    }
    const { data: taskedOrders } = dueByNumber.size
        ? await supabase
            .from('orders')
            .select(ORDER_COLUMNS)
            .eq('manager_id', params.managerId)
            .is('crm_deleted_at', null)
            .in('number', Array.from(dueByNumber.keys()))
        : { data: [] as any[] };

    const statusName = byStatusCode((statuses ?? []) as any[], (r) => String(r.name ?? ''));
    const ev = ((events ?? []) as any[]);

    /**
     * Взятый заказ держится на экране, пока не отработан или не нажато
     * «Дальше» — откуда бы он ни пришёл (владелец 11.12.2026: «одно правило»).
     *
     * Раньше заказ, попавший в день по дате контакта, пропадал из выборки, как
     * только менеджер переносил дату вперёд, — и карточка сама перескакивала
     * на следующий заказ без разговора. Заказ из утреннего плана при том же
     * переносе оставался. Теперь взятый заказ подтягиваем отдельно.
     */
    const { takenKey, takenAt, nextPressed } = takenState(ev);
    // Чем был взятый заказ: задача из карточки после действия с ней уходит из
    // выборки, но на экране должна остаться задачей, а не стать звонком.
    const takenKind = String([...ev].reverse().find((e) => e.kind === 'take')?.payload?.kind ?? '');
    const dayIds = new Set<number>([
        ...((tasks ?? []) as any[]).map((t) => Number(t.order_id)),
        ...datedRows.map((o) => Number(o.order_id)),
        ...((taskedOrders ?? []) as any[]).map((o) => Number(o.order_id)),
    ]);
    const heldId = heldOrderId(ev, dayIds);
    // Взятые сегодня заказы, выпавшие из выборки (дату перенесли вперёд), —
    // в дне остаются и считаются по итогу (Гордеева 14.12.2026, «5 из 50»).
    // Отработанный и переданный коллеге — уже не в его дне; тот, что сейчас
    // на экране, держим, чей бы он ни был (как и раньше).
    const takenGone = new Set(takenTodayOrderIds(ev, dayIds).filter((id) => id !== heldId));
    const pulledIds = Array.from(new Set([...(heldId ? [heldId] : []), ...Array.from(takenGone)]));
    const { data: heldRows } = pulledIds.length
        ? await supabase
            .from('orders')
            .select(ORDER_COLUMNS)
            .in('order_id', pulledIds)
            .is('crm_deleted_at', null)
            .limit(pulledIds.length)
        : { data: [] as any[] };
    // Заказ ушёл в статус не для менеджера (отказ, производство) — это и есть
    // шаг: держать его незачем.
    const held = ((heldRows ?? []) as any[])
        .filter((o) => Number(o.order_id) === heldId || Number(o.manager_id) === params.managerId)
        .filter((o) => blockFor({ statusCode: o.status, map: blocks }) !== 'off');

    /**
     * Взятые сегодня заказы, которые менеджер сам отменил или передал коллеге:
     * из дня они уходят, но работа сделана — место им в «Сделано» (Лена
     * 15.12.2026: две разобранные заявки, а на экране «сделано 0»). Взятый
     * сейчас и переданный держит на экране общее правило, см. handedOver.
     */
    const takenToday = new Set(takenTodayOrderIds(ev, new Set()));
    const isOffStatus = (code: string) => blockFor({ statusCode: code, map: blocks }) === 'off';
    const closedRows = new Map<number, OrderRow>();
    const closedHow = new Map<number, 'status' | 'handover'>();
    const collectClosed = async (rows: any[]) => {
        const candidates = new Map<number, OrderRow>();
        for (const o of rows) {
            const id = Number(o.order_id);
            if (!takenToday.has(id)) continue;
            const foreign = id !== heldId && Number(o.manager_id) !== params.managerId;
            if (isOffStatus(String(o.status ?? '')) || foreign) candidates.set(id, o as OrderRow);
        }
        if (!candidates.size) return;
        const { data: edits } = await supabase
            .from('order_history_log')
            .select('retailcrm_order_id, field, new_value')
            .in('retailcrm_order_id', Array.from(candidates.keys()))
            .in('field', ['status', 'manager'])
            .eq('user_data->>id', String(params.managerId))
            .gte('occurred_at', from)
            .lte('occurred_at', to);
        const own = ((edits ?? []) as any[]).map((h) => ({
            orderId: Number(h.retailcrm_order_id), field: String(h.field), newValue: h.new_value ?? null,
        }));
        for (const [id, o] of Array.from(candidates)) {
            const how = closedBySelf(own, id, params.managerId, isOffStatus);
            if (!how) continue;
            closedRows.set(id, o);
            closedHow.set(id, how);
        }
    };

    // Все заказы дня одной выборкой: живой статус, телефон, регион, дата контакта.
    const taskRows = ((tasks ?? []) as any[]);
    const taskOrderIds = taskRows.map((t) => Number(t.order_id)).filter(Boolean);

    /**
     * Пропущенные звонки (владелец 13.12.2026): открытые — переходят изо дня в
     * день, пока с человеком не поговорили; закрытые сегодня — в сделанном.
     * Сверх нормы дня: план ИИ-РОПа они не трогают.
     */
    const { tasks: missedTasks, awaitingOrderIds }: { tasks: MissedTask[]; awaitingOrderIds: number[] } = await (missedEarly ?? loadMissed());
    const lookupIds = Array.from(new Set([...taskOrderIds, ...missedTasks.map((m) => Number(m.orderId)).filter(Boolean)]));
    const { data: taskOrders } = lookupIds.length
        ? await supabase.from('orders').select(ORDER_COLUMNS).in('order_id', lookupIds)
        : { data: [] as any[] };

    await collectClosed([
        ...((taskOrders ?? []) as any[]), ...datedRows, ...((taskedOrders ?? []) as any[]), ...((heldRows ?? []) as any[]),
    ]);

    const orderById = new Map<number, OrderRow>();
    for (const row of [...((taskOrders ?? []) as any[]), ...datedRows, ...((taskedOrders ?? []) as any[]), ...held]) {
        orderById.set(Number(row.order_id), row as OrderRow);
    }
    const allIds = Array.from(orderById.keys());

    // Что сегодня было по этим заказам: комментарий, статус, дата, письма, разговоры.
    const [{ data: history }, { data: emails }, { data: calls }, { data: advices }, { data: dialedRows }] = await Promise.all([
        allIds.length
            ? supabase
                .from('order_history_log')
                .select('retailcrm_order_id, field')
                .in('retailcrm_order_id', allIds)
                .gte('occurred_at', from)
                .lte('occurred_at', to)
                .is('user_data->>bot', null)
            : Promise.resolve({ data: [] as any[] }),
        allIds.length
            ? supabase
                .from('order_email_sends')
                .select('order_id, created_at')
                .in('order_id', allIds)
                .gte('created_at', from)
                .lte('created_at', to)
            : Promise.resolve({ data: [] as any[] }),
        allIds.length ? supabase.rpc('call_order_links_for_day', { p_date: date }) : Promise.resolve({ data: [] as any[] }),
        taskOrderIds.length
            ? supabase.from('sales_task_advice').select('order_id, reason_code, action, why, offer').in('order_id', taskOrderIds)
            : Promise.resolve({ data: [] as any[] }),
        // Какие номера сегодня набирали — «Перезвонить позже» только после
        // попытки по каждому номеру клиента. Исходящих за день — около сотни.
        allIds.length
            ? supabase
                .from('raw_telphin_calls')
                .select('to_number_normalized')
                .eq('direction', 'outgoing')
                .gte('started_at', from)
                .lte('started_at', to)
                .limit(5000)
            : Promise.resolve({ data: [] as any[] }),
    ]);
    const dialedKeys = new Set<string>(((dialedRows ?? []) as any[])
        .map((r) => String(r.to_number_normalized ?? '').replace(/\D/g, '').slice(-10))
        .filter((k) => k.length >= 6));

    /**
     * Итог по развитию клиента (владелец 10.12.2026) — одно из трёх, сегодня:
     *   • создана задача с датой следующего контакта;
     *   • создан новый заказ;
     *   • в старом заказе поставлена дата следующего контакта.
     * Плюс разговор — по любому заказу этого клиента.
     */
    const devCards = Array.from(new Set(taskRows
        .filter((t) => ['development', 'reactivation', 'client_touch'].includes(String(t.reason_code)) && t.client_card_id)
        .map((t) => String(t.client_card_id))));
    const devDone = new Set<number>();
    const devTalked = new Set<number>();
    /** «Перенести без звонка»: карточка → дата, на которую перенесли. */
    const devPostponed = new Map<number, string>();
    if (devCards.length) {
        const { data: clientOrders } = await supabase
            .from('orders')
            .select('order_id, number, created_at, data_kontakta, card:customer->>id')
            .in('customer->>id', devCards)
            .is('crm_deleted_at', null);
        const rows = (clientOrders ?? []) as any[];
        const ids = rows.map((o) => Number(o.order_id));
        const [{ data: dateEdits }, { data: newTasks }] = await Promise.all([
            ids.length
                ? supabase.from('order_history_log').select('retailcrm_order_id').in('retailcrm_order_id', ids)
                    .eq('field', 'custom_data_kontakta').gte('occurred_at', from).lte('occurred_at', to).is('user_data->>bot', null)
                : Promise.resolve({ data: [] as any[] }),
            rows.length
                ? supabase.from('order_tasks').select('order_number, due_date').in('order_number', rows.map((o) => String(o.number)))
                    .gte('created_at', from).lte('created_at', to).gt('due_date', date)
                : Promise.resolve({ data: [] as any[] }),
        ]);
        // Звонки дня уже получены выше — тот же список, без второго запроса.
        const devCalls = calls;
        const edited = new Set(((dateEdits ?? []) as any[]).map((h) => Number(h.retailcrm_order_id)));
        const tasked = new Set(((newTasks ?? []) as any[]).map((t) => String(t.order_number)));
        const spoke = new Set(((devCalls ?? []) as any[]).filter((c) => c.answered).map((c) => Number(c.order_id)));
        for (const o of rows) {
            const card = Number(o.card);
            const createdToday = String(o.created_at ?? '') >= from;
            const dateSet = edited.has(Number(o.order_id)) && String(o.data_kontakta ?? '') > date;
            if (createdToday || dateSet || tasked.has(String(o.number))) devDone.add(card);
            if (spoke.has(Number(o.order_id))) devTalked.add(card);
        }

        /**
         * Контакт из самой карточки клиента (Андрей 11.12.2026): звонок с
         * разговором или письмо оттуда — это разговор; итог там же
         * (комментарий + дата следующего контакта) — это и итог, и шаг.
         * Привязка к клиенту, не к заказу: см. lib/client-contact.ts.
         */
        const cardIds = devCards.map(Number);
        const [{ data: boundCalls }, { data: cardLetters }, { data: cardNotes }] = await Promise.all([
            supabase.from('client_call_bindings').select('call_key, client_id').in('client_id', cardIds).gte('bound_at', from).lte('bound_at', to),
            supabase.from('client_email_sends').select('client_id').in('client_id', cardIds).gte('created_at', from).lte('created_at', to),
            supabase.from('client_contact_notes').select('client_id, next_contact_at, without_call').in('client_id', cardIds).gte('created_at', from).lte('created_at', to),
        ]);
        for (const l of (cardLetters ?? []) as any[]) devTalked.add(Number(l.client_id));
        for (const n of (cardNotes ?? []) as any[]) {
            if (String(n.next_contact_at ?? '') > date) {
                devDone.add(Number(n.client_id));
                if (n.without_call) devPostponed.set(Number(n.client_id), String(n.next_contact_at).slice(0, 10));
            }
        }
        const bound = (boundCalls ?? []) as any[];
        if (bound.length) {
            const answeredKeys = new Set(((devCalls ?? []) as any[])
                .filter((c) => c.answered)
                .map((c) => String(c.telphin_call_id).toUpperCase()));
            // Звонок из карточки клиента не привязан к заказу, поэтому в
            // списке дня по заказам его нет — спрашиваем разговор отдельно.
            const keys = bound.map((b) => String(b.call_key));
            const { data: raw } = await supabase
                .from('raw_telphin_calls')
                .select('telphin_call_id, recording_url, raw_payload')
                .in('telphin_call_id', [...keys, ...keys.map((k) => k.toLowerCase())]);
            for (const r of (raw ?? []) as any[]) {
                const cdr = Array.isArray(r.raw_payload?.cdr) ? r.raw_payload.cdr : [];
                if (r.recording_url || cdr.some((c: any) => Number(c?.duration ?? 0) > 0)) {
                    answeredKeys.add(String(r.telphin_call_id).toUpperCase());
                }
            }
            for (const b of bound) if (answeredKeys.has(String(b.call_key))) devTalked.add(Number(b.client_id));
        }
    }

    const noted = new Set<number>();
    const stepped = new Set<number>();
    for (const h of ((history ?? []) as any[])) {
        const id = Number(h.retailcrm_order_id);
        const field = String(h.field ?? '');
        if (field.includes('manager_comment')) noted.add(id);
        if (field === 'status') stepped.add(id);
    }
    const emailed = new Map<number, string[]>();
    for (const e of ((emails ?? []) as any[])) {
        const id = Number(e.order_id);
        emailed.set(id, [...(emailed.get(id) ?? []), String(e.created_at)]);
    }
    // Звонок Василисы по переданному заказу — не разговор и не недозвон менеджера: его итог берём из поручения.
    const botCalls = ev.filter((e) => e.kind === EV_DELEGATE_CALL).map((e) => {
        const res = ev.find((r) => (r.kind === EV_DELEGATE_RESULT || r.kind === EV_DELEGATE_REDIAL) && Number(r.payload?.task_id) === Number(e.id));
        return {
            orderId: Number(e.order_id),
            ...botWindow({ claimedAt: String(e.payload?.claimed_at ?? e.created_at), endedAt: res ? String(res.payload?.ended_at ?? res.created_at) : null, outcome: res?.payload?.outcome ?? null }),
        };
    });
    const byBot = (c: any) => {
        const at = Date.parse(String(c.started_at));
        return String(c.direction ?? '') === 'outgoing' && botCalls.some((b) => b.orderId === Number(c.order_id) && at >= b.from && at <= b.to);
    };
    const callRows = ((calls ?? []) as any[]).filter((c) => allIds.includes(Number(c.order_id)) && !byBot(c));
    const talked = new Set<number>(callRows.filter((c) => c.answered).map((c) => Number(c.order_id)));
    // Исходящий без ответа — недозвон. Кнопки «недозвон» нет: ОКК видит его сам.
    const unanswered = new Map<number, string[]>();
    for (const c of callRows) {
        if (c.answered || String(c.direction ?? '') !== 'outgoing') continue;
        const id = Number(c.order_id);
        unanswered.set(id, [...(unanswered.get(id) ?? []), String(c.started_at)]);
    }
    const adviceBy = new Map<string, any>();
    for (const a of ((advices ?? []) as any[])) {
        if (a.action) adviceBy.set(`${Number(a.order_id)}:${a.reason_code}`, a);
    }

    // События по заказу.
    const evBy = (kind: NowEventKind, orderId: number) => ev.filter((e) => e.kind === kind && Number(e.order_id) === orderId);
    const nowMsk = moscowMinutes(now);

    const clockFor = (o: OrderRow | undefined): ClientClock => {
        const shift = o ? (moscowShift(String(o.phone ?? '')) ?? moscowShiftByRegion(o.region) ?? moscowShiftByAddress(o.legal_address)) : null;
        return clientClock(shift, nowMsk, s);
    };

    const clientOf = (o: OrderRow | undefined, fallback?: string | null) =>
        fallback || o?.legal_name || o?.nick_name || o?.first_name || 'Покупатель не указан';

    const cards: NowCard[] = [];
    const excluded: NowDay['excluded'] = [];
    const seen = new Set<number>();
    // Заказ с открытым пропущенным звонком стоит в дне один раз — в блоке
    // «Пропущенные». Иначе заявка, заведённая по звонку с нового номера,
    // встаёт ещё и в «Новые» (дата контакта у неё — сегодня). Поговорили —
    // задача закрыта, и заказ возвращается в свой блок обычным порядком.
    for (const m of missedTasks) if (m.state === 'open' && m.orderId) seen.add(Number(m.orderId));
    // Заказ ждёт звонка Василисы — менеджеру его пока нет совсем (владелец
    // 13.12.2026: «новые номера — менеджеру только после Василисы»).
    for (const id of awaitingOrderIds) seen.add(id);

    for (const [orderId, o] of Array.from(closedRows)) {
        if (seen.has(orderId)) continue;
        seen.add(orderId);
        const sName = statusName.get(String(o.status)) || '';
        cards.push({
            key: `order:${orderId}`,
            kind: 'call',
            block: 'work',
            blockTitle: 'Закрытые и переданные',
            amount: Number(o.totalsumm ?? 0),
            parts: { action: true, note: true, step: true },
            noAnswers: 0,
            lastNoAnswerAt: null,
            deferred: false,
            deferReason: null,
            callBackAt: null,
            createdDate: o.created_at ? String(o.created_at).slice(0, 10) : null,
            clock: clockFor(o),
            orderId,
            orderNumber: String(o.number ?? orderId),
            client: clientOf(o),
            clientCardId: null,
            statusName: sName,
            reason: closedHow.get(orderId) === 'handover' ? 'Передан другому менеджеру' : `Закрыт: ${sName}`,
            advice: null,
            phone: o.phone ? String(o.phone) : null,
            contactDate: o.contact_date ? String(o.contact_date).slice(0, 10) : null,
            why: null,
            docWhat: null,
            byMail: false,
            done: true,
            doneBy: closedHow.get(orderId) === 'handover' ? 'передан другому менеджеру' : `статус «${sName}»`,
        });
    }

    const callCard = (p: {
        orderId: number;
        o: OrderRow | undefined;
        orderNumber: string;
        client: string;
        clientCardId: number | null;
        amount: number;
        reasonCode: string | null;
        reason: string;
        fallbackStatusName: string;
    }) => {
        const block = blockFor({ statusCode: p.o?.status, reasonCode: p.reasonCode, map: blocks });
        // У развития «статус» — это статус последнего заказа клиента («Заказ
        // отгружен»), он сбивает с толку: работа идёт с клиентом, а не с заказом.
        const sName = block === 'development'
            ? (p.fallbackStatusName || 'Развитие клиента')
            : (p.o ? statusName.get(p.o.status) : null) || p.fallbackStatusName || '';
        if (block === 'off') {
            excluded.push({ orderNumber: p.orderNumber, client: p.client, statusName: sName || 'статус не известен' });
            return;
        }
        const contactDate = p.o?.contact_date ? String(p.o.contact_date).slice(0, 10) : null;
        /**
         * Тендеры отрабатываются одним письмом сразу по нескольким заказам из
         * «Моего дня» (владелец 14.12.2026). Письмо и есть действие, и оно же
         * лежит в переписке заказа — отдельный комментарий не нужен. Следующий
         * шаг — по-прежнему дата контакта: её ставит то же окно письма.
         */
        const tenderMailed = block === 'tender' && emailed.has(p.orderId);
        /**
         * Передан Семёну или Василисе (владелец 23.12.2026): поговорили или
         * письмо ушло — действие и комментарий уже есть, менеджеру остаётся
         * следующий шаг. Из дня заказ не уходит.
         */
        const delegation = delegationOf(ev, p.orderId, now);
        const delegated = delegation?.state === 'done' ? delegation : null;
        const parts: DoneParts = {
            // Задача «клиент написал, ответа нет» делается письмом, а не звонком.
            // После новой заявки письмо по заказу засчитывается как звонок.
            action: talked.has(p.orderId)
                || (delegated !== null && (delegated.agent === 'vasilisa' || mailCountsAsAction(block)))
                || ((p.reasonCode === 'mail_unanswered' || mailCountsAsAction(block)) && emailed.has(p.orderId))
                || tenderMailed
                || evBy('sim_call', p.orderId).length > 0,
            note: noted.has(p.orderId) || delegated !== null || tenderMailed || evBy('sim_note', p.orderId).length > 0,
            step: stepped.has(p.orderId) || (contactDate !== null && contactDate > date) || evBy('sim_step', p.orderId).length > 0,
        };
        /**
         * Заказ передан другому менеджеру — это и есть шаг: у прежнего он
         * отработан и уходит по «Дальше» (Матвеева, заказ 900911, 14.12.2026:
         * перевела постоянного клиента на Елену, а заказ держал её день).
         * Развитие ведётся по клиенту, а не по владельцу заказа, — не трогаем.
         */
        const handedOver = block !== 'development' && p.o?.manager_id != null
            && Number(p.o.manager_id) !== params.managerId;
        if (handedOver) {
            parts.action = true;
            parts.note = true;
            parts.step = true;
        }
        // Недозвон: звонок без ответа; в режиме проверки — имитация.
        // Развитие — по клиенту, а не по одному заказу (см. devDone выше).
        if (block === 'development' && p.clientCardId) {
            const done = devDone.has(p.clientCardId) || evBy('sim_step', p.orderId).length > 0;
            parts.action = parts.action || devTalked.has(p.clientCardId) || devPostponed.has(p.clientCardId);
            parts.note = done || evBy('sim_note', p.orderId).length > 0;
            parts.step = done;
        }
        const noAns = countNoAnswers(
            [...(unanswered.get(p.orderId) ?? []), ...evBy('no_answer', p.orderId).map((e) => String(e.created_at))],
            s,
            evBy('take', p.orderId).map((e) => String(e.created_at)),
        );
        const cant = evBy('cant_now', p.orderId);
        // «Не могу сейчас» действует, пока после него с заказом ничего не случилось.
        const lastCant = cant[cant.length - 1] ?? null;
        // «Перезвонить позже»: действует последнее назначенное время.
        const later = evBy('call_later', p.orderId);
        const callBackAt = later.length ? String(later[later.length - 1].payload?.at ?? '') || null : null;
        const cardKey = `order:${p.orderId}`;
        const card: NowCard = {
            key: cardKey,
            rework: ev.some((e) => e.kind === 'next' && e.payload?.partial === true && String(e.payload?.key ?? '') === cardKey),
            kind: 'call',
            dueByDate: p.reason.startsWith(DUE_PREFIX),
            block: block as Exclude<NowBlock, 'off'>,
            blockTitle: BLOCK_TITLES[block],
            amount: p.amount,
            parts,
            noAnswers: noAns.count,
            lastNoAnswerAt: noAns.last,
            deferred: Boolean(lastCant),
            deferReason: lastCant ? String(lastCant.payload?.reason ?? '') : null,
            callBackAt,
            createdDate: p.o?.created_at ? String(p.o.created_at).slice(0, 10) : null,
            callLater: (() => {
                const w = callLaterWindow(clockFor(p.o).shift, s);
                return { ...callLaterGate({
                phones: p.o ? orderPhonesOf({
                    payloadPhone: p.o.payload_phone,
                    additionalPhone: p.o.additional_phone,
                    phone: p.o.phone,
                    contactPhones: p.o.contact_phones,
                    customerPhones: p.o.customer_phones,
                    dop2: p.o.dop2,
                    dop3: p.o.dop3,
                }) : [],
                dialedKeys,
                talked: parts.action,
            }), from: formatClock(w.from), to: formatClock(w.to) };
            })(),
            clock: clockFor(p.o),
            orderId: p.orderId,
            orderNumber: p.orderNumber,
            client: p.client,
            clientCardId: p.clientCardId,
            statusName: sName,
            reason: p.reason,
            email: p.o?.email ? String(p.o.email) : null,
            delegation,
            delegatedWait: delegation?.state === 'waiting' && !(parts.action && parts.note && parts.step)
                ? `Передан: ${AGENT_NAMES[delegation.agent]} ${delegation.agent === 'semen' ? 'готовит письмо' : 'звонит клиенту'}`
                : null,
            advice: p.reasonCode ? adviceBy.get(`${p.orderId}:${p.reasonCode}`) ?? null : null,
            phone: p.o?.phone ? String(p.o.phone) : null,
            contactDate,
            why: null,
            docWhat: null,
            byMail: p.reasonCode === 'mail_unanswered',
            done: false,
            doneBy: null,
        };
        card.done = isDone(card, s);
        const postponedTo = block === 'development' && p.clientCardId && !devTalked.has(p.clientCardId)
            ? devPostponed.get(p.clientCardId) : undefined;
        card.doneBy = handedOver
            ? 'передан другому менеджеру'
            : card.done && postponedTo
            ? `перенесён без звонка на ${postponedTo.split('-').reverse().join('.')}`
            : card.done
                ? (card.noAnswers >= s.noAnswerLimit
                    ? `недозвон ×${card.noAnswers}`
                    : `${talked.has(p.orderId) ? 'разговор' : delegated ? (delegated.agent === 'vasilisa' ? 'звонок Василисы' : 'письмо Семёна') : emailed.has(p.orderId) ? 'письмо' : 'разговор'}, итог и следующий шаг`)
                : null;
        cards.push(card);
    };

    for (const t of taskRows) {
        const orderId = Number(t.order_id);
        if (!orderId || seen.has(orderId)) continue;
        seen.add(orderId);
        const o = orderById.get(orderId);
        callCard({
            orderId,
            o,
            orderNumber: String(t.order_number ?? o?.number ?? orderId),
            client: clientOf(o, t.client),
            clientCardId: t.client_card_id ? Number(t.client_card_id) : null,
            amount: Number(t.amount ?? o?.totalsumm ?? 0),
            reasonCode: t.reason_code ? String(t.reason_code) : null,
            reason: [
                String(t.reason_text ?? ''),
                (dueByNumber.get(String(t.order_number ?? o?.number ?? '')) ?? []).length
                    ? `Задача в карточке: ${(dueByNumber.get(String(t.order_number ?? o?.number ?? '')) ?? []).join('; ')}`
                    : null,
            ].filter(Boolean).join('\n'),
            fallbackStatusName: String(t.status_name ?? ''),
        });
    }

    /**
     * Заказ встал в день только из-за задачи в карточке (нет ни даты контакта
     * сегодня, ни просрочки, ни задачи ИИ-РОПа) — это дело с задачей, а не
     * звонок (владелец 14.12.2026, заказ 53399: дата контакта 17.02, а задача
     * «набрать» от 24.11 не отмечена). Менеджер видит задачу и сам решает:
     * выполнил, перенёс или поправил. Любое действие с ней открывает «Дальше».
     */
    const restRows = ([...datedRows, ...((taskedOrders ?? []) as any[]), ...held] as OrderRow[])
        .filter((o) => !seen.has(Number(o.order_id)));
    const isTaskOnly = (o: OrderRow) => {
        const contact = String(o.contact_date ?? '').slice(0, 10);
        if (contact && contact <= date) return false;
        if (dueByNumber.has(String(o.number))) return true;
        return heldId === Number(o.order_id) && takenKind === 'task';
    };
    const taskOnlyNumbers = Array.from(new Set(restRows.filter(isTaskOnly).map((o) => String(o.number))));
    const { data: orderTaskRows } = taskOnlyNumbers.length
        ? await supabase
            .from('order_tasks')
            .select('id, order_number, title, due_date, due_time, done, created_at, updated_at')
            .in('order_number', taskOnlyNumbers)
            .or(`and(done.eq.false,due_date.lte.${date}),updated_at.gte."${from}"`)
            .order('due_date', { ascending: true, nullsFirst: false })
            .limit(500)
        : { data: [] as any[] };
    const tasksByNumber = new Map<string, any[]>();
    for (const t of (orderTaskRows ?? []) as any[]) {
        const n = String(t.order_number);
        tasksByNumber.set(n, [...(tasksByNumber.get(n) ?? []), t]);
    }

    for (const o of restRows) {
        const orderId = Number(o.order_id);
        if (seen.has(orderId)) continue;
        seen.add(orderId);
        const due = dueByNumber.get(String(o.number)) ?? [];
        const contact = String(o.contact_date ?? '').slice(0, 10);
        if (isTaskOnly(o)) {
            const rows = tasksByNumber.get(String(o.number)) ?? [];
            const touched = rows.some((t) => taskTouchedToday(t, from)) || evBy('sim_step', orderId).length > 0;
            const block = blockFor({ statusCode: o.status, map: blocks });
            // Заказ не для менеджера (производство, отгружен, отмена) — в день
            // не идёт, как и раньше.
            if (block === 'off') {
                excluded.push({ orderNumber: String(o.number ?? orderId), client: clientOf(o), statusName: statusName.get(o.status) || 'статус не известен' });
                continue;
            }
            const cardKey = `order:${orderId}`;
            const card: NowCard = {
                key: cardKey,
                kind: 'task',
                block,
                blockTitle: BLOCK_TITLES[block],
                amount: Number(o.totalsumm ?? 0),
                parts: { action: touched, note: true, step: true },
                noAnswers: 0,
                lastNoAnswerAt: null,
                deferred: false,
                deferReason: null,
                callBackAt: null,
                createdDate: o.created_at ? String(o.created_at).slice(0, 10) : null,
                clock: clockFor(o),
                orderId,
                orderNumber: String(o.number ?? orderId),
                client: clientOf(o),
                clientCardId: null,
                statusName: statusName.get(o.status) || '',
                reason: due.length ? `Задача в карточке: ${due.join('; ')}` : 'Задача в карточке',
                advice: null,
                phone: o.phone ? String(o.phone) : null,
                contactDate: contact || null,
                why: null,
                docWhat: null,
                byMail: false,
                done: false,
                doneBy: null,
                tasks: rows.map((t) => ({
                    id: String(t.id),
                    title: String(t.title ?? 'задача'),
                    dueDate: t.due_date ? String(t.due_date).slice(0, 10) : null,
                    dueTime: t.due_time ? String(t.due_time).slice(0, 5) : null,
                    done: Boolean(t.done),
                })),
            };
            card.done = isDone(card, s);
            card.doneBy = card.done ? 'действие с задачей' : null;
            cards.push(card);
            continue;
        }
        callCard({
            orderId,
            o,
            orderNumber: String(o.number ?? orderId),
            client: clientOf(o),
            clientCardId: null,
            amount: Number(o.totalsumm ?? 0),
            reasonCode: null,
            reason: datedReason({
                block: blockFor({ statusCode: o.status, map: blocks }),
                createdDate: o.created_at ? moscowDate(new Date(String(o.created_at))) : null,
                contactDate: contact || null,
                date,
                dueTasks: due,
            }),
            fallbackStatusName: '',
        });
    }

    /**
     * Пропущенный звонок — первой строкой (владелец 13.12.2026): менеджер
     * заканчивает то, что делает сейчас, и следующим делом перезванивает.
     * Отработку решает сам звонок: разговор с номером закрывает задачу, попытки
     * без ответа идут по шагам дозвона (`missed-calls.ts`).
     */
    for (const m of missedTasks) {
        const o = m.orderId ? orderById.get(m.orderId) : undefined;
        const talkedNow = m.state === 'talked';
        // «Не дозвонились» нажата после настоящего звонка (кнопка проверяет его
        // по Телфину): это попытка, даже если Телфин склеил её с прошлой.
        // Задача вернётся не раньше, чем через время возврата после недозвона.
        const manual = ev
            .filter((e) => e.kind === 'no_answer' && String(e.payload?.key ?? '') === `missed:${m.id}`)
            .map((e) => String(e.created_at))
            .sort()
            .pop() ?? null;
        const lastAttemptAt = [m.lastAttemptAt, manual].filter(Boolean).sort().pop() ?? null;
        const manualBack = manual ? new Date(new Date(manual).getTime() + s.noAnswerReturnMinutes * 60e3).toISOString() : null;
        const nextAt = m.state !== 'open'
            ? null
            : [m.nextAttemptAt, manualBack].filter(Boolean).sort().pop() ?? null;
        const card: NowCard = {
            key: `missed:${m.id}`,
            kind: 'call',
            block: 'missed',
            blockTitle: BLOCK_TITLES.missed,
            amount: Number(o?.totalsumm ?? 0),
            parts: { action: talkedNow, note: true, step: true },
            noAnswers: 0,
            lastNoAnswerAt: null,
            deferred: false,
            deferReason: null,
            callBackAt: nextAt,
            createdDate: null,
            clock: clockFor(o),
            missed: {
                state: m.state,
                missedAt: m.lastMissedAt,
                phone: formatPhone(m.phone),
                attempts: m.attempts,
                lastAttemptAt,
            },
            orderId: m.orderId ?? 0,
            orderNumber: m.orderNumber ?? '—',
            client: o ? clientOf(o) : m.client || formatPhone(m.phone),
            clientCardId: m.clientCardId,
            statusName: o ? statusName.get(o.status) || '' : '',
            reason: missedReason({
                phone: m.phone,
                firstMissedAt: m.firstMissedAt,
                lastMissedAt: m.lastMissedAt,
                missedCount: m.missedCount,
                attempts: m.attempts,
                orderCreated: m.orderCreated,
                clientKnown: m.clientKnown,
                hasOrder: Boolean(m.orderId),
            }, date),
            // Что узнал голосовой помощник, если он звонил первым.
            advice: (() => {
                const said = botSummary(m.bot);
                return said ? { action: said, why: null, offer: null } : null;
            })(),
            phone: m.phone,
            contactDate: null,
            why: null,
            docWhat: null,
            byMail: false,
            done: false,
            doneBy: null,
        };
        card.done = isDone(card, s);
        card.doneBy = m.state === 'talked' ? 'разговор с клиентом' : m.state === 'gave_up' ? (m.closeReason ?? 'не дозвонились').toLowerCase() : m.state === 'skipped' ? (m.closeReason ?? 'задача снята').toLowerCase() : null;
        cards.push(card);
    }

    /**
     * Письма клиентов без ответа — сразу, как пришли (Гордеева, 15.12.2026).
     * Своя карточка, отдельно от работы по заказу: у отгруженного или
     * отменённого заказа другой работы в дне и нет. ИИ-РОП утром уже поставил
     * по заказу «письмо без ответа» — второй задачей не дублируем.
     */
    const mailed = await mailedEarly;
    for (const { task, order } of mailed) {
        const o = order as OrderRow;
        const orderId = Number(o.order_id);
        if (cards.some((c) => c.orderId === orderId && c.byMail && !c.done)) continue;
        const key = `mail:${orderId}`;
        // «Отвечу позже» действует, пока клиент не написал снова.
        const later = ev.filter((e) => e.kind === 'call_later' && String(e.payload?.key ?? '') === key && new Date(String(e.created_at)) > new Date(task.receivedAt)).pop();
        const received = new Date(task.receivedAt);
        const day = moscowDate(received);
        const card: NowCard = {
            key,
            kind: 'call',
            block: 'mail',
            blockTitle: BLOCK_TITLES.mail,
            amount: Number(o.totalsumm ?? 0),
            parts: { action: Boolean(task.answeredAt), note: true, step: true },
            noAnswers: 0,
            lastNoAnswerAt: null,
            deferred: false,
            deferReason: null,
            callBackAt: later ? String(later.payload?.at ?? '') || null : null,
            createdDate: null,
            clock: clockFor(o),
            mail: { receivedAt: task.receivedAt },
            orderId,
            orderNumber: String(o.number ?? orderId),
            client: clientOf(o),
            clientCardId: null,
            statusName: statusName.get(o.status) || '',
            reason: `Клиент написал ${day === date ? 'сегодня' : day.split('-').reverse().slice(0, 2).join('.')} в ${moscowClock(task.receivedAt)}${task.subject ? ` («${task.subject.slice(0, 80)}»)` : ''} — ответьте письмом`,
            advice: null,
            phone: o.phone ? String(o.phone) : null,
            contactDate: o.contact_date ? String(o.contact_date).slice(0, 10) : null,
            why: null,
            docWhat: null,
            byMail: true,
            done: false,
            doneBy: null,
        };
        card.done = isDone(card, s);
        card.doneBy = card.done ? 'ответ письмом' : null;
        cards.push(card);
    }

    // Документы: появляются после звонка, когда менеджер отметил «нужен документ».
    for (const d of ev.filter((e) => e.kind === 'doc_needed')) {
        const orderId = Number(d.order_id);
        const base = cards.find((c) => c.orderId === orderId && !c.mail);
        const sentByEmail = (emailed.get(orderId) ?? []).some((at) => at >= String(d.created_at));
        const sentByHand = ev.some((e) => (e.kind === 'doc_sent' || e.kind === 'sim_email') && Number(e.payload?.docEventId) === Number(d.id));
        const what = String(d.payload?.what ?? 'документ');
        const card: NowCard = {
            ...(base ?? ({} as NowCard)),
            key: `doc:${d.id}`,
            kind: 'doc',
            block: base?.block ?? 'work',
            blockTitle: base?.blockTitle ?? BLOCK_TITLES.work,
            amount: base?.amount ?? 0,
            parts: { action: sentByEmail || sentByHand, note: true, step: true },
            noAnswers: 0,
            lastNoAnswerAt: null,
            deferred: false,
            deferReason: null,
            // Перезвон — про звонок; документ живёт своим временем.
            callBackAt: null,
            delegatedWait: null,
            clock: base?.clock ?? clientClock(null, nowMsk, s),
            urgentDoc: Boolean(d.payload?.urgent),
            orderId,
            orderNumber: base?.orderNumber ?? String(orderId),
            client: base?.client ?? '',
            clientCardId: base?.clientCardId ?? null,
            statusName: base?.statusName ?? '',
            reason: d.payload?.urgent
                ? `Отправить ${what} сразу — типовой товар, считать не нужно`
                : `Подготовить и отправить ${what}`,
            advice: null,
            phone: base?.phone ?? null,
            contactDate: base?.contactDate ?? null,
            why: null,
            docWhat: what,
            byMail: true,
            done: false,
            doneBy: null,
        };
        card.done = isDone(card, s);
        card.doneBy = card.done ? (sentByEmail ? 'письмо клиенту' : 'отмечено отправленным') : null;
        cards.push(card);
    }

    /**
     * Взятый сегодня и выпавший из выборки заказ возвращается в день, только
     * если он отработан (в сделанное) или «Дальше» нажато недоделанным (на
     * доработку). Остальные — дата перенесена на завтра и позже, звонок сегодня
     * не нужен (Гордеева 14.12.2026, заказ 48884), — в день не возвращаем.
     */
    const kept = cards.filter((c) => Boolean(c.mail) || !takenGone.has(c.orderId) || c.done || Boolean(c.rework));
    // Письма — сверх нормы дня: тендеры из-за них не отрезаем.
    const dayCards = [...kept.filter((c) => c.mail), ...fitDay(kept.filter((c) => !c.mail), s, date, takenKey)];
    // Менеджер развития прозвонил вчерашний остаток — выдаём сегодняшних
    // (владелец 15.12.2026). Проверка — по уже загруженному дню, в базу
    // ходим только в момент выдачи.
    if (!params.peek && !params.preview
        && shouldIssueAfterLeftovers(taskRows, dayCards.filter((c) => c.block === 'development' && !c.done).length)
        && await isClientDevManager(params.managerId)
        && (await issueClientDevDay(params.managerId, date)) > 0) {
        return loadNow(params);
    }
    const ordered = orderQueue(dayCards, now, s);

    for (const c of ordered) c.why = whyHere(c, now, s);

    const planRead = ev.some((e) => e.kind === 'plan_read');

    /**
     * Кнопка одна — «Дальше», и появляется только после действий (решение
     * владельца 10.12.2026). Поэтому взятый заказ, который уже отработан или
     * получил недозвон, остаётся на экране, пока человек не нажал «Дальше».
     */
    // Закрытый статусом или переданный раньше уже посчитан — на экран не возвращаем.
    const taken = takenKey ? dayCards.find((c) => c.key === takenKey && (Boolean(c.mail) || !closedRows.has(c.orderId))) ?? null : null;
    let current: NowCard | null = null;
    if (planRead) {
        // Недозвон делает заказ готовым к «Дальше», только если звонили после
        // того, как заказ выдан: взятый из круга отложенных раньше времени
        // ждёт нового звонка, а не открывает «Дальше» сразу.
        const freshNoAnswer = waitingAfterNoAnswer(taken ?? { noAnswers: 0, lastNoAnswerAt: null }, now, s)
            && (!takenAt || new Date(String(taken?.lastNoAnswerAt ?? 0)).getTime() >= new Date(takenAt).getTime());
        // Пропущенный: набрали — не ответили, задача ждёт следующей попытки.
        const missedTried = Boolean(taken?.missed?.lastAttemptAt && waitingCallBack(taken, now)
            && (!takenAt || new Date(String(taken.missed.lastAttemptAt)).getTime() >= new Date(takenAt).getTime()));
        const partial = Boolean(taken && !taken.done && !freshNoAnswer && !missedTried && partialNext(taken, s));
        if (taken && !nextPressed && (taken.done || freshNoAnswer || missedTried || partial)) {
            current = {
                ...taken,
                ready: true,
                partial,
                readyText: partial
                    ? `Сделано 2 из 3, не хватает: ${missingParts(taken.parts).map((k) => PART_LABELS[k]).join(', ')}. После «Дальше» заказ вернётся в конец дня на доработку.`
                    : taken.done
                    ? (taken.missed ? `Задача закрыта: ${taken.doneBy}.` : taken.mail ? 'Клиенту ответили — можно дальше.' : taken.kind === 'task' ? 'С задачей поработали — можно дальше.' : `Заказ отработан: ${taken.doneBy}.`)
                    : missedTried
                        ? `Не дозвонились. Следующая попытка в ${moscowClock(taken.callBackAt)} по Москве — задача вернётся сама.`
                        : `Недозвон. Заказ вернётся в ${formatClock(moscowMinutes(new Date(new Date(taken.lastNoAnswerAt as string).getTime() + s.noAnswerReturnMinutes * 60e3)))}.`,
            };
        } else {
            const picked = pickCurrent(ordered, nextPressed ? null : takenKey, now, s);
            current = picked ? { ...picked, ready: false, readyText: null } : null;
        }
    }

    /**
     * Кнопка «Не дозвонились» у текущей карточки: был ли исходящий звонок на
     * номер клиента после того, как карточка открылась. Один запрос по индексу
     * номера и только для карточки на экране — экран опрашивает раз в 20 с.
     */
    if (current && !current.ready && current.kind === 'call' && !current.byMail) {
        const phones = current.missed
            ? [current.missed.phone]
            : (current.callLater?.phones.map((p) => p.number) ?? (current.phone ? [current.phone] : []));
        const keys = Array.from(new Set(phones.map((p) => phoneKey(p)).filter((k): k is string => Boolean(k))));
        const since = takenKey === current.key && takenAt ? takenAt : now.toISOString();
        let dialed: DialedCall[] = [];
        if (keys.length) {
            const { data: rows } = await supabase
                .from('raw_telphin_calls')
                .select('telphin_call_id, direction, to_number_normalized, started_at, recording_url, raw_payload, transcription_status')
                .eq('direction', 'outgoing')
                .in('to_number_normalized', keys)
                .gte('started_at', since)
                .limit(50);
            dialed = ((rows ?? []) as any[]).map((c) => ({
                key: String(c.to_number_normalized ?? ''),
                startedAt: String(c.started_at),
                talk: isTalk(c),
            }));
        }
        current = { ...current, noAnswerGate: noAnswerGate({ phones, calls: dialed, since }) };
    }

    // «Почему это в плане»: утром — всему списку, дальше — только карточке на экране.
    await Promise.all([
        attachOrigins(planRead ? (current ? [current] : []) : ordered, params.managerId, date),
        planRead ? null : attachBriefs(ordered),
    ]);

    // Взятый заказ запоминаем: карточка не должна прыгать при обновлении.
    if (!params.peek && current && takenKey !== current.key) {
        await supabase.from('sales_rop_now_event').insert({
            manager_id: params.managerId,
            plan_date: date,
            order_id: current.orderId,
            kind: 'take',
            payload: { key: current.key, kind: current.kind },
            preview: params.preview,
            created_by: params.actor ?? null,
        });
    }

    const m = manager as any;
    return {
        date,
        managerId: params.managerId,
        managerName: [m?.first_name, m?.last_name].filter(Boolean).join(' ') || `Менеджер ${params.managerId}`,
        preview: params.preview,
        clock: formatClock(nowMsk),
        phase: nowMsk >= parseClock(s.callsUntil) ? 'docs' : 'calls',
        callsUntil: s.callsUntil,
        planRead,
        current,
        queue: ordered,
        done: dayCards.filter((c) => c.done),
        excluded,
        rule: NOW_DONE_RULE,
        delegate,
        stubs: [
            'Третий недозвон пока не отправляет клиенту письмо и не ставит дату на завтра — только закрывает заказ на сегодня.',
            'Документ после разговора (счёт, КП, договор) пока отдельной задачей не встаёт.',
            'Предварительный разбор новой заявки ОКК и письмо клиенту «заявка в работе» пока не подключены.',
            'Входящий звонок по рекламации и срокам пока не переводится на Нану и Симонову.',
            'Пропущенный звонок встаёт в план с задержкой подкачки звонков Телфина — обычно 1–3 минуты, а не мгновенно.',
        ],
    };
}

/** Что осталось несделанным в последнем рабочем дне с планом до `date`. */
async function lastPlanLeft(managerId: number, date: string): Promise<{ prev: string | null; prevTasks: any[]; left: Set<number> }> {
    // Берём последний РАБОЧИЙ день с планом: планы, успевшие появиться в
    // выходные до 13.12.2026, — копии пятницы, и перенос с них писал бы
    // «Перенесено с 13.12» вместо настоящей даты.
    const [{ data: last }, calendar] = await Promise.all([
        supabase
            .from('sales_rop_task')
            .select('plan_date')
            .eq('manager_id', managerId)
            .lt('plan_date', date)
            .gte('plan_date', new Date(new Date(`${date}T12:00:00Z`).getTime() - 30 * 86_400_000).toISOString().slice(0, 10))
            .order('plan_date', { ascending: false })
            .limit(200),
        loadWorkCalendar(),
    ]);
    const prev =
        ((last ?? []) as any[])
            .map((r) => String(r.plan_date).slice(0, 10))
            .find((d) => isWorkingDay(d, calendar)) ?? null;

    if (!prev) return { prev: null, prevTasks: [], left: new Set() };
    const [{ data: prevTasks }, prevDay] = await Promise.all([
        supabase
            .from('sales_rop_task')
            .select('order_id, order_number, client, status_code, status_name, amount, reason_code, reason_text, weight, task_key, client_card_id')
            .eq('manager_id', managerId)
            .eq('plan_date', prev),
        loadNow({ managerId, preview: false, now: new Date(`${prev}T23:00:00+03:00`), peek: true }),
    ]);
    // Пропущенные звонки переносить не нужно: открытая задача сама идёт изо дня в день.
    const left = new Set(prevDay.queue.filter((c) => c.kind === 'call' && !c.missed && !c.mail).map((c) => c.orderId));
    // Дата следующего контакта сегодня или позже — заказ встанет в день
    // по ней сам, переносить задачу не нужно (владелец 14.12.2026: «дата
    // в заказе на 15 — ставить в „Мой день“ на 15»).
    if (left.size) {
        const { data: dated } = await supabase
            .from('orders')
            .select('order_id, data_kontakta')
            .in('order_id', Array.from(left));
        for (const o of (dated ?? []) as any[]) {
            if (!carriesOver(o.data_kontakta, date)) left.delete(Number(o.order_id));
        }
        // В развитии дату ставят клиенту, а не заказу. Она в будущем — клиент
        // вернётся в свой день сам (`sales_client_dev_due`). На сегодня —
        // остаётся остатком: он и так не прозвонен.
        const devOf = new Map<number, number[]>();
        for (const t of (prevTasks ?? []) as any[]) {
            if (!t.client_card_id || !left.has(Number(t.order_id))) continue;
            const card = Number(t.client_card_id);
            devOf.set(card, [...(devOf.get(card) ?? []), Number(t.order_id)]);
        }
        if (devOf.size) {
            const { data: notes } = await supabase
                .from('client_contact_notes')
                .select('client_id, next_contact_at')
                .in('client_id', Array.from(devOf.keys()))
                .order('created_at', { ascending: false })
                .limit(1000);
            const seenCards = new Set<number>();
            for (const n of (notes ?? []) as any[]) {
                const card = Number(n.client_id);
                if (seenCards.has(card)) continue; // решает последний итог
                seenCards.add(card);
                if (String(n.next_contact_at ?? '') > date) for (const id of devOf.get(card) ?? []) left.delete(id);
            }
        }
    }
    return { prev, prevTasks: (prevTasks ?? []) as any[], left };
}

/** Сколько клиентов развития менеджер не прозвонил с прошлого рабочего дня. */
export async function loadDevLeftovers(managerId: number, date: string): Promise<number> {
    const { prevTasks, left } = await lastPlanLeft(managerId, date);
    return prevTasks.filter((t) => t.reason_code === 'development' && left.has(Number(t.order_id))).length;
}

/**
 * Несделанные задачи ИИ-РОПа переносятся на следующий рабочий день (владелец
 * 11.12.2026: «переносить всё»). Раз в день, при первом открытии дня: берём
 * последний день с планом, считаем его тем же правилом, что «Мой день» (что
 * осталось в очереди — не сделано), и кладём в сегодняшний план. Задача уже
 * в плане ИИ-РОПа на сегодня — не дублируем. Заказ ушёл в статус не для
 * менеджера — в очереди его нет, и он не переносится.
 *
 * Заказы с датой контакта и задачи в карточках переносить не нужно: прошедшая
 * дата и просроченная задача сами попадают в план.
 */
async function ensureCarryOver(managerId: number, date: string): Promise<void> {
    const { data: mark } = await supabase
        .from('sales_rop_now_event')
        .select('id')
        .eq('manager_id', managerId)
        .eq('plan_date', date)
        .eq('preview', false)
        .eq('kind', 'carry_over')
        .limit(1);
    if ((mark ?? []).length) return;

    let carried = 0;
    const { prev, prevTasks, left } = await lastPlanLeft(managerId, date);
    if (prev) {
        const ddmm = prev.split('-').reverse().slice(0, 2).join('.');
        const rows = prevTasks
            .filter((t) => t.task_key && left.has(Number(t.order_id)))
            .map((t) => ({
                plan_date: date,
                manager_id: managerId,
                order_id: t.order_id,
                order_number: t.order_number,
                client: t.client,
                status_code: t.status_code,
                status_name: t.status_name,
                amount: t.amount,
                reason_code: t.reason_code,
                reason_text: `${CARRIED_PREFIX}${ddmm}, не сделано. ${String(t.reason_text ?? '').replace(/^Перенесено с \d\d\.\d\d, не сделано\. /, '')}`,
                weight: t.weight,
                task_key: t.task_key,
                client_card_id: t.client_card_id,
            }));
        if (rows.length) {
            const { error } = await supabase
                .from('sales_rop_task')
                .upsert(rows, { onConflict: 'plan_date,task_key', ignoreDuplicates: true });
            if (error) throw new Error(error.message);
            carried = rows.length;
        }
    }
    await supabase.from('sales_rop_now_event').insert({
        manager_id: managerId, plan_date: date, kind: 'carry_over',
        payload: { from: prev, carried }, preview: false, created_by: null,
    });
}

export async function addNowEvent(params: {
    managerId: number;
    preview: boolean;
    kind: NowEventKind;
    orderId?: number | null;
    payload?: Record<string, unknown>;
    actor?: string | null;
    now?: Date;
}) {
    const { error } = await supabase.from('sales_rop_now_event').insert({
        manager_id: params.managerId,
        plan_date: moscowDate(params.now ?? new Date()),
        order_id: params.orderId ?? null,
        kind: params.kind,
        payload: params.payload ?? {},
        preview: params.preview,
        created_by: params.actor ?? null,
    });
    if (error) throw new Error(error.message);
}

/** Сброс проверки: удаляются только строки режима проверки. День менеджера не трогается. */
export async function resetPreview(managerId: number, now = new Date()) {
    const { error } = await supabase
        .from('sales_rop_now_event')
        .delete()
        .eq('manager_id', managerId)
        .eq('plan_date', moscowDate(now))
        .eq('preview', true);
    if (error) throw new Error(error.message);
}

/**
 * Все задачи дня отработаны? В «Работе по Моему дню» до этого раздел «Заказы»
 * закрыт (владелец 10.12.2026). Заказ, ждущий возврата после недозвона, —
 * не отработан.
 */
export async function loadDayProgress(managerId: number, now = new Date()): Promise<DayProgress> {
    return dayProgressOf(await loadNow({ managerId, preview: false, now, peek: true }));
}

/** День отработан: план прочитан и в нём ничего не осталось. */
export function isDayDoneBy(p: DayProgress): boolean {
    return p.planRead && p.left === 0;
}

export async function isDayDone(managerId: number, now = new Date()): Promise<boolean> {
    return isDayDoneBy(await loadDayProgress(managerId, now));
}
