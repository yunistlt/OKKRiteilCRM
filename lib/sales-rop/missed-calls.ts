/**
 * Неотвеченный входящий → задача «перезвонить» в плане дня (ТЗ владельца
 * 13.12.2026, docs/sales-rop/MISSED_CALLS_TZ.md).
 *
 * Путь одного звонка:
 *   1. Подкачка звонков Телфина (`lib/sync/telphin.ts`, раз в две минуты)
 *      принесла входящий, где никто не взял трубку.
 *   2. Звонок разбирается один раз (событие `missed_seen`): мусор (внутренний,
 *      скрытый, спам, поставщик, автообзвон) отсеивается с причиной.
 *   3. По номеру уже открыта задача — добавляем попытку и поднимаем срочность.
 *      Нет — заводим: известный клиент — менеджеру его заказа, новый номер —
 *      заявка «Новая» с источником «неотвеченный звонок» на того, кому шёл
 *      звонок, а если это общая линия — по общему правилу распределения.
 *   4. Менеджеру — уведомление сразу (в рабочее время).
 *   5. Каждый следующий звонок с этим номером пересчитывает задачу: разговор
 *      закрывает её сам, исходящий без ответа — попытка, кончились попытки —
 *      итог «не дозвонились» в отчёт.
 *
 * Клиенту автоматически ничего не уходит — только задачи менеджерам.
 *
 * ГДЕ ХРАНИТСЯ. Своих таблиц нет (закон владельца 13.12.2026: новые таблицы —
 * только с согласования). Факты — события в журнале «Моего дня»
 * `sales_rop_now_event` (его читатели берут только свои виды событий):
 *   • missed_seen  — звонок разобран: решение и причина (manager_id = 0, если
 *                    задачи нет — ни у кого в «Моём дне» не всплывёт);
 *   • missed_task  — задача заведена: кому, какой заказ, как выбран менеджер;
 *   • missed_close — задача закрыта: поговорили / не дозвонились / автообзвон.
 * Попытки, срок следующего звонка, число пропущенных — не хранятся, а каждый
 * раз считаются по звонкам Телфина (evaluateTask): это и так их источник.
 *
 * Нагрузка: работа идёт в подкачке звонков (раз в две минуты, десятки звонков
 * в день) и при открытии «Моего дня» — фонового опроса не добавляет.
 */
import { supabase } from '@/utils/supabase';
import { sendNotification } from '@/lib/notify/send';
import { findClientOrdersByPhone, findOrdersByPhones, orderIdsByPastCalls, phoneKey10 } from '@/lib/orders-by-phone';
import { assignManagerForNewOrder } from '@/lib/own-crm/assign-manager';
import { isClientDevManager } from '@/lib/client-dev-managers';
import { clientCardIdForOrder } from '@/lib/own-crm/clients';
import { findOrCreateOwnClient } from '@/lib/own-crm/own-client';
import { plural } from '@/lib/sales-rop/rules';
import { byStatusCode } from '@/lib/own-crm/status-code';
import {
    calledExtensions,
    clientNumberOf,
    closedByOrderStatus,
    evaluateTask,
    formatPhone,
    isMissedIncoming,
    isNeighbour,
    isTalk,
    isWorkTime,
    mergeClientOrders,
    talkingAt,
    moscowClock,
    parsePhoneList,
    parseRetrySteps,
    phoneKey,
    pickMissedOrder,
    previousOwner,
    skipReason,
    type MissedState,
    type RawCallLite,
    type RetryStep,
    type WorkHours,
} from '@/lib/sales-rop/missed-calls-rules';
import { awaitingBot, isBotTask, transferTalk, withoutBotCalls, type BotCallInfo, type BotFacts, type BotOutcome, type ServiceKind } from '@/lib/sales-rop/voicebot-rules';

export type MissedSettings = {
    enabled: boolean;
    steps: RetryStep[];
    graceSeconds: number;
    autodialPrefix: number;
    autodialWindowMinutes: number;
    ignoreKeys: Set<string>;
    hours: WorkHours;
    /**
     * Рабочие статусы продаж — галочка «Рабочий» на доске статусов
     * (Настройки → Статусы → Доска, status_settings.is_working). Заказ в таком
     * статусе — живая сделка: пропущенный идёт её менеджеру (владелец 13.12.2026).
     */
    workingStatuses: Set<string>;
    /** Голосовой помощник Василиса: пока она может позвонить, задача ждёт её, а не менеджера. */
    bot: {
        enabled: boolean;
        /** Коды статусов: заказ в рекламации → Василиса соединяет со специалистом по рекламациям. */
        complaintStatuses: Set<string>;
        /** Коды статусов: заказ в производстве / доставке → Василиса соединяет с логистом. */
        shippingStatuses: Set<string>;
        /** Из них «уже отгружен»: новая живая сделка важнее такого заказа. */
        shippedStatuses: Set<string>;
    };
};

const codeList = (raw: string | undefined) => new Set(String(raw ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean));

/** Старые звонки (догрузка истории за прошлые дни) задач не ставят — для этого есть разовая проверка назад. */
const LIVE_LOOKBACK_HOURS = 24;

const RAW_COLUMNS = [
    'telphin_call_id', 'direction', 'from_number', 'to_number', 'from_number_normalized', 'to_number_normalized',
    'started_at', 'recording_url', 'raw_payload', 'transcription_status', 'duration_sec',
].join(', ');

export async function loadMissedSettings(): Promise<MissedSettings> {
    const { data } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .or('key.like.missed_call_%,key.like.voicebot_%');
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '')]));
    const num = (k: string, d: number) => {
        const v = Number(map.get(k));
        return map.has(k) && map.get(k) !== '' && Number.isFinite(v) && v >= 0 ? v : d;
    };
    const { data: working, error: workingError } = await supabase.from('status_settings').select('code').eq('is_working', true);
    // Без списка рабочих статусов не отличить живую сделку — пусть подкачка повторит позже.
    if (workingError) throw new Error(`рабочие статусы не загрузились: ${workingError.message}`);
    const workingStatuses = new Set(((working ?? []) as any[]).map((r) => String(r.code)));
    return {
        enabled: String(map.get('missed_call_enabled') ?? 'false') === 'true',
        steps: parseRetrySteps(map.get('missed_call_retry_steps')),
        graceSeconds: num('missed_call_grace_seconds', 60),
        autodialPrefix: num('missed_call_autodial_prefix', 8),
        autodialWindowMinutes: num('missed_call_autodial_window_minutes', 240),
        ignoreKeys: parsePhoneList(map.get('missed_call_ignore_phones')),
        // Рабочее время — то же окно, что у автодозвона (lib/callback-hours.ts).
        hours: {
            startHour: parseInt(process.env.TELPHIN_CALLBACK_START_HOUR || '9', 10),
            endHour: parseInt(process.env.TELPHIN_CALLBACK_END_HOUR || '21', 10),
        },
        workingStatuses,
        bot: {
            enabled: map.get('voicebot_enabled') === 'true',
            complaintStatuses: codeList(map.get('voicebot_complaint_statuses')),
            shippingStatuses: codeList(map.get('voicebot_shipping_statuses')),
            shippedStatuses: codeList(map.get('voicebot_shipped_statuses')),
        },
    };
}

/**
 * Точка входа из подкачки звонков: новые пропущенные — в задачи, остальные
 * звонки — пересчёт открытых задач по их номерам. Ошибка здесь не должна
 * ронять подкачку: звонки важнее задач, задачи догонят следующим проходом.
 */
export async function processCallsForMissed(rows: RawCallLite[], now = new Date()): Promise<{ created: number; bumped: number; skipped: number; closed: number }> {
    const out = { created: 0, bumped: 0, skipped: 0, closed: 0 };
    if (!rows.length) return out;
    const settings = await loadMissedSettings();
    if (!settings.enabled) return out;

    const since = now.getTime() - LIVE_LOOKBACK_HOURS * 3600e3;
    const missed = rows
        .filter(isMissedIncoming)
        .filter((r) => r.started_at && new Date(r.started_at).getTime() >= since)
        .sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));

    for (const call of missed) {
        const res = await registerMissedCall(call, settings, { now });
        if (res === 'task') out.created += 1;
        else if (res === 'bump') out.bumped += 1;
        else if (res === 'skip') out.skipped += 1;
    }

    const keys = Array.from(new Set(rows.map((r) => phoneKey(clientNumberOf(r))).filter((k): k is string => Boolean(k))));
    if (keys.length) out.closed = await refreshOpenTasks({ keys }, settings, now);
    return out;
}

type Decision = 'task' | 'bump' | 'skip' | 'seen';

const EV_SEEN = 'missed_seen';
const EV_TASK = 'missed_task';
const EV_CLOSE = 'missed_close';
/** Карточка клиента, которую открывает задача без заказа (владелец 14.12.2026). */
const EV_CARD = 'missed_card';
/** Голосовой бот взял задачу и звонит / вернул итог (ops/voicebot, lib/sales-rop/voicebot.ts). */
export const EV_BOT_CALL = 'missed_bot_call';
export const EV_BOT_RESULT = 'missed_bot_result';
/**
 * Пометка «номер — спам» (владелец 14.12.2026): ставит Василиса, когда
 * выяснила, что звонили с рекламой, или менеджер, переведя заявку по
 * пропущенному в «Спам-заявку». С помеченного номера задачи больше нет.
 */
const EV_SPAM_MARK = 'phone_spam_mark';
const SPAM_STATUS = 'spam-zayavka';
/** Задачи старше — в разборе не участвуют: дозвон столько не живёт. */
const TASK_LOOKBACK_DAYS = 30;
/** manager_id события, у которого нет менеджера (журнал требует число). */
const NO_MANAGER = 0;

/** Время одним форматом (…Z): в журнале строки сравниваются как текст. */
const iso = (v: unknown): string => {
    const t = Date.parse(String(v ?? ''));
    return Number.isFinite(t) ? new Date(t).toISOString() : String(v ?? '');
};

const mskDate = (iso: string | Date) => new Date(new Date(iso).getTime() + 3 * 3600e3).toISOString().slice(0, 10);

export async function addEvent(kind: string, managerId: number | null, at: string, orderId: number | null, payload: Record<string, unknown>): Promise<number> {
    const { data, error } = await supabase
        .from('sales_rop_now_event')
        .insert({ manager_id: managerId ?? NO_MANAGER, plan_date: mskDate(at), order_id: orderId, kind, payload, created_by: 'missed-calls' })
        .select('id')
        .single();
    if (error) throw new Error(error.message);
    return Number((data as any).id);
}

async function isSeen(callId: string): Promise<boolean> {
    const { data } = await supabase
        .from('sales_rop_now_event')
        .select('id')
        .eq('kind', EV_SEEN)
        .eq('payload->>call_id', callId)
        .limit(1);
    return (data ?? []).length > 0;
}

async function markSeen(callId: string, key: string | null, startedAt: string, decision: Exclude<Decision, 'seen'>, reason: string, taskId?: number, managerId?: number | null) {
    await addEvent(EV_SEEN, managerId ?? null, startedAt, null, {
        call_id: callId, phone_key: key, started_at: iso(startedAt), decision, reason, ...(taskId ? { task_id: taskId } : {}),
    });
}

export type SpamMark = { source: 'voicebot' | 'manager'; reason: string; markedAt: string };

/** Пометка номера, если есть. */
export async function spamMarkOf(key: string): Promise<SpamMark | null> {
    const { data } = await supabase
        .from('sales_rop_now_event')
        .select('payload, created_at')
        .eq('kind', EV_SPAM_MARK)
        .eq('payload->>phone_key', key)
        .order('created_at', { ascending: false })
        .limit(1);
    const row = ((data ?? []) as any[])[0];
    if (!row) return null;
    return { source: row.payload?.source === 'voicebot' ? 'voicebot' : 'manager', reason: String(row.payload?.reason ?? ''), markedAt: String(row.created_at) };
}

/** Пометить номер спамом. Повторная пометка ничего не добавляет. */
export async function markPhoneSpam(p: { key: string; phone: string; source: SpamMark['source']; reason: string; orderId?: number | null; taskId?: number | null }): Promise<void> {
    if (!p.key || (await spamMarkOf(p.key))) return;
    await addEvent(EV_SPAM_MARK, null, new Date().toISOString(), p.orderId ?? null, {
        phone_key: p.key,
        phone: p.phone,
        source: p.source,
        reason: p.reason,
        ...(p.taskId ? { task_id: p.taskId } : {}),
    });
}

/** Задача — как её видят «Мой день» и отчёт: событие заведения + закрытие + звонки. */
export type StoredTask = {
    id: number;
    managerId: number | null;
    orderId: number | null;
    phone: string;
    phoneKey: string;
    firstMissedAt: string;
    evalFrom: string;
    orderNumber: string | null;
    orderCreated: boolean;
    clientKnown: boolean;
    /** Название клиента, если номер известен. */
    client: string | null;
    /** Последний заказ клиента, даже не живой: по нему ищем карточку клиента. */
    lastOrderId: number | null;
    /** Карточка клиента задачи без заказа — её открывает «Мой день». */
    clientCardId: number | null;
    /** Рекламация / производство: звонит Василиса и соединяет со специалистом. */
    service: ServiceKind | null;
    state: MissedState;
    closeReason: string | null;
    closedAt: string | null;
};

/** Задачи из журнала: последние TASK_LOOKBACK_DAYS дней, с отметками закрытия. */
export async function loadStoredTasks(by: { keys?: string[]; managerId?: number; ids?: number[]; since?: string } = {}): Promise<StoredTask[]> {
    const since = by.since ?? new Date(Date.now() - TASK_LOOKBACK_DAYS * 864e5).toISOString();
    let q = supabase
        .from('sales_rop_now_event')
        .select('id, manager_id, order_id, payload, created_at')
        .eq('kind', EV_TASK)
        .gte('created_at', since);
    if (by.managerId) q = q.eq('manager_id', by.managerId);
    if (by.keys?.length) q = q.in('payload->>phone_key', by.keys);
    if (by.ids?.length) q = q.in('id', by.ids);
    const { data: tasks, error } = await q.order('created_at', { ascending: true }).limit(500);
    if (error) throw new Error(error.message);
    const list = (tasks ?? []) as any[];
    if (!list.length) return [];

    const { data: closes } = await supabase
        .from('sales_rop_now_event')
        .select('kind, payload, created_at')
        .in('kind', [EV_CLOSE, EV_CARD])
        .gte('created_at', since)
        .in('payload->>task_id', list.map((t) => String(t.id)));
    const closeBy = new Map<number, any>();
    const cardBy = new Map<number, number>();
    for (const c of (closes ?? []) as any[]) {
        if (c.kind === EV_CARD) cardBy.set(Number(c.payload?.task_id), Number(c.payload?.client_card_id));
        else closeBy.set(Number(c.payload?.task_id), c.payload);
    }

    const stored = list.map((t) => {
        const p = t.payload ?? {};
        const c = closeBy.get(Number(t.id));
        return {
            id: Number(t.id),
            managerId: Number(t.manager_id) || null,
            orderId: t.order_id == null ? null : Number(t.order_id),
            phone: String(p.phone ?? ''),
            phoneKey: String(p.phone_key ?? ''),
            firstMissedAt: String(p.first_missed_at ?? t.created_at),
            evalFrom: String(p.eval_from ?? p.first_missed_at ?? t.created_at),
            orderNumber: p.order_number ?? null,
            orderCreated: Boolean(p.order_created),
            clientKnown: Boolean(p.client_known),
            client: p.client ? String(p.client) : null,
            lastOrderId: Number(p.last_order_id ?? t.order_id) || null,
            clientCardId: cardBy.get(Number(t.id)) || null,
            service: p.service === 'complaint' || p.service === 'shipping' ? p.service : null,
            state: (c?.state ?? 'open') as MissedState,
            closeReason: c?.reason ?? null,
            closedAt: c?.closed_at ?? null,
        } as StoredTask;
    });
    return withCurrentService(stored);
}

/**
 * Заказ задачи — по статусу СЕЙЧАС, а не на момент звонка. Рекламация /
 * производство — звонит Василиса (владелец 13.12.2026: такие звонки
 * менеджерам не идут). Заказ не живой (отменён, выполнен) — задача остаётся
 * «перезвонить», но без заказа (владелец 14.12.2026). Иначе задача, заведённая
 * до правила или до смены статуса, так и висела бы с этим заказом.
 * Задачи без заказа сверяем так же: разговор с номером могли привязать к
 * заказу уже после звонка (Матвеева, 15.12.2026, 51834 → 54791).
 * Закрытые не трогаем — это история.
 */
async function withCurrentService(list: StoredTask[]): Promise<StoredTask[]> {
    const open = list.filter((t) => t.state === 'open');
    if (!open.length) return list;
    const columns = 'id, number, status, created_at, customer_id, phone_tail7, additional_phone_tail7, search_text';
    const keyOf = (t: StoredTask) => phoneKey10(t.phone || t.phoneKey);
    const keys = Array.from(new Set(open.map(keyOf).filter((k): k is string => Boolean(k))));
    const [byPhone, byCalls, s] = await Promise.all([
        findOrdersByPhones(keys, { columns, limit: 300 }),
        orderIdsByPastCalls(keys),
        loadMissedSettings(),
    ]);
    const ids = Array.from(new Set([
        ...open.map((t) => Number(t.orderId)).filter(Boolean),
        ...Array.from(byCalls.values()).flat(),
    ]));
    let named: any[] = [];
    if (ids.length) {
        const { data, error } = await supabase.from('orders').select(columns).in('id', ids).is('crm_deleted_at', null);
        if (error) throw new Error(`заказы задач не загрузились: ${error.message}`);
        named = (data ?? []) as any[];
    }
    // Статус смотрим по ВСЕМ заказам клиента, а не только по заказу задачи:
    // задача могла встать на старый отменённый заказ, а клиент звонит про
    // заказ в производстве (Матвеева, 14.12.2026, 47608 → 54791).
    const customerIds = Array.from(new Set([...byPhone, ...named].map((o) => o.customer_id).filter((v) => v != null)));
    let siblings: any[] = [];
    if (customerIds.length) {
        const { data, error } = await supabase
            .from('orders')
            .select('id, number, status, created_at, customer_id')
            .in('customer_id', customerIds)
            .is('crm_deleted_at', null)
            .order('created_at', { ascending: false })
            .limit(500);
        if (error) throw new Error(`заказы клиентов не загрузились: ${error.message}`);
        siblings = (data ?? []) as any[];
    }
    const sets = { working: s.workingStatuses, complaint: s.bot.complaintStatuses, shipping: s.bot.shippingStatuses, shipped: s.bot.shippedStatuses };
    return list.map((t) => {
        if (t.state !== 'open') return t;
        const key = keyOf(t);
        const linked = new Set([Number(t.orderId) || 0, ...((key && byCalls.get(key)) || [])]);
        const mine = mergeClientOrders(
            key ? byPhone.filter((o) => orderHasPhone(o, key)) : [],
            named.filter((o) => linked.has(Number(o.id))),
        );
        if (!mine.length) return t;
        const owners = new Set(mine.map((o) => o.customer_id).filter((v) => v != null));
        const picked = pickMissedOrder(mergeClientOrders(mine, siblings.filter((o) => owners.has(o.customer_id))), sets);
        if (!picked) return t;
        const service: ServiceKind | null = picked.service;
        const onPicked = { orderId: Number(picked.order.id), orderNumber: String(picked.order.number ?? picked.order.id) };
        // Рекламация / производство — показываем тот заказ, о котором звонок.
        if (service) return { ...t, service, ...onPicked };
        // Номер был новым — заказ к задаче привязывает Василиса или менеджер.
        if (!t.clientKnown) return t;
        // Живой заказ — к нему. Живого нет (отмена, выполнен) — задача без
        // заказа, «Мой день» откроет карточку клиента (владелец 14.12.2026).
        if (s.workingStatuses.has(String(picked.order.status ?? ''))) return { ...t, service: null, ...onPicked };
        return { ...t, service: null, orderId: null, orderNumber: null };
    });
}

/** Записан ли номер (10 цифр) в заказе: основной, дополнительный или «Доп. телефон (2)/(3)». */
function orderHasPhone(o: any, key: string): boolean {
    const tail = key.slice(-7);
    return o.phone_tail7 === tail || o.additional_phone_tail7 === tail || String(o.search_text ?? '').includes(key);
}

async function openTaskFor(key: string): Promise<StoredTask | null> {
    return (await loadStoredTasks({ keys: [key] })).find((t) => t.state === 'open') ?? null;
}

export async function closeTask(t: StoredTask, state: Exclude<MissedState, 'open'>, reason: string, closedAt: string, callId?: string | null) {
    await addEvent(EV_CLOSE, t.managerId, closedAt, t.orderId, {
        task_id: t.id, phone_key: t.phoneKey, state, reason, closed_at: iso(closedAt), ...(callId ? { call_id: callId } : {}),
    });
}

/** Звонки с номерами — с момента самой ранней задачи. */
async function callsByKey(keys: string[], since: string): Promise<Map<string, RawCallLite[]>> {
    const byKey = new Map<string, RawCallLite[]>();
    if (!keys.length) return byKey;
    const { data: calls } = await supabase
        .from('raw_telphin_calls')
        .select(RAW_COLUMNS)
        .or(`from_number_normalized.in.(${keys.join(',')}),to_number_normalized.in.(${keys.join(',')})`)
        .gte('started_at', since)
        .limit(1000);
    for (const c of (calls ?? []) as unknown as RawCallLite[]) {
        const k = phoneKey(clientNumberOf(c));
        if (!k) continue;
        byKey.set(k, [...(byKey.get(k) ?? []), c]);
    }
    return byKey;
}

/** Пропущенные от клиента с начала задачи: сколько раз звонил и когда последний. */
function missedFromClient(calls: RawCallLite[], from: string): { count: number; last: string } {
    const list = calls
        .filter((c) => iso(c.started_at) >= from && isMissedIncoming(c))
        .map((c) => iso(c.started_at))
        .sort();
    return { count: Math.max(1, list.length), last: list[list.length - 1] ?? from };
}

/**
 * Разобрать один пропущенный звонок. Разбирается ровно один раз: подкачка
 * присылает одни и те же звонки много раз, событие missed_seen это гасит.
 */
export async function registerMissedCall(
    call: RawCallLite,
    settings: MissedSettings,
    opts: { now?: Date; backfill?: boolean } = {},
): Promise<Decision> {
    const now = opts.now ?? new Date();
    const callId = String(call.telphin_call_id);
    const phone = String(call.from_number_normalized || call.from_number || '');
    const key = phoneKey(phone);
    const startedAt = String(call.started_at);

    if (await isSeen(callId)) return 'seen';

    // — Отсев мусора —
    const notClient = key ? await notClientKeys([key]) : new Set<string>();
    const skip = skipReason({ phone, ignoreKeys: settings.ignoreKeys, notClientKeys: notClient });
    if (skip || !key) {
        await markSeen(callId, key, startedAt, 'skip', skip ?? 'Номер не определился');
        return 'skip';
    }

    // — Номер помечен спамом (Василиса или менеджер) — задачи нет —
    const mark = await spamMarkOf(key);
    if (mark) {
        await markSeen(callId, key, startedAt, 'skip', `Номер помечен спамом: ${mark.reason}`);
        return 'skip';
    }

    // — Автообзвон: соседние номера рядом по времени —
    const neighbours = await autodialNeighbours(key, startedAt, settings);
    if (neighbours.length) {
        await markSeen(callId, key, startedAt, 'skip', 'autodial');
        // Соседние, по которым задачи уже стоят и никто ещё не звонил, — тоже автообзвон: снимаем.
        const open = (await loadStoredTasks({ keys: neighbours })).filter((t) => t.state === 'open');
        if (open.length) {
            const calls = await callsByKey(open.map((t) => t.phoneKey), open.map((t) => t.evalFrom).sort()[0]);
            for (const t of open) {
                const untouched = !(calls.get(t.phoneKey) ?? []).some((c) => String(c.direction) === 'outgoing' && iso(c.started_at) >= t.evalFrom);
                if (untouched) await closeTask(t, 'skipped', 'Автообзвон: соседние номера подряд', now.toISOString());
            }
        }
        return 'skip';
    }

    // — По номеру уже идёт дозвон — звонок добавляется к задаче сам: число
    //   пропущенных и срочность считаются по звонкам —
    const open = await openTaskFor(key);
    if (open) {
        await markSeen(callId, key, startedAt, 'bump', 'Повторный звонок — добавлен к открытой задаче', open.id, open.managerId);
        return 'bump';
    }

    // — Разговор с этим номером уже был после звонка или шёл в ту минуту — задача не нужна —
    const { data: later } = await supabase
        .from('raw_telphin_calls')
        .select(RAW_COLUMNS)
        .or(`from_number_normalized.eq.${key},to_number_normalized.eq.${key}`)
        .gte('started_at', new Date(new Date(startedAt).getTime() - 3600e3).toISOString())
        .limit(50);
    if (talkingAt(startedAt, (later ?? []) as unknown as RawCallLite[])) {
        await markSeen(callId, key, startedAt, 'skip', 'Звонил во время разговора с менеджером');
        return 'skip';
    }
    const state = evaluateTask({
        firstMissedAt: startedAt,
        calls: (later ?? []) as unknown as RawCallLite[],
        graceSeconds: settings.graceSeconds,
        steps: settings.steps,
        hours: settings.hours,
    });
    if (state.state === 'talked' && !opts.backfill) {
        await markSeen(callId, key, startedAt, 'skip', 'Поговорили до того, как задача понадобилась');
        return 'skip';
    }

    // — Кому и к какому заказу —
    const target = await resolveTarget({ phone, call, settings });

    // Проверка назад ставит задачу «на сейчас»: попытки и срок — от момента разбора.
    const evalFrom = opts.backfill ? now.toISOString() : startedAt;
    const taskId = await addEvent(EV_TASK, target.managerId, startedAt, target.orderId, {
        phone,
        phone_key: key,
        call_id: callId,
        first_missed_at: iso(startedAt),
        eval_from: iso(evalFrom),
        reason: target.reason,
        order_number: target.orderNumber,
        ...(target.lastOrderId ? { last_order_id: target.lastOrderId } : {}),
        order_created: target.orderCreated,
        client_known: target.clientKnown,
        client: target.client,
        ...(target.service ? { service: target.service } : {}),
    });
    await markSeen(callId, key, startedAt, 'task', target.reason, taskId, target.managerId);

    if (state.state !== 'open') {
        const stored = (await loadStoredTasks({ ids: [taskId] }))[0];
        if (stored) {
            await closeTask(
                stored,
                state.state === 'talked' ? 'talked' : 'gave_up',
                state.state === 'talked' ? 'Поговорили' : 'Не дозвонились',
                state.talkCall?.started_at ?? now.toISOString(),
                state.talkCall?.telphin_call_id ?? null,
            );
        }
    } else if (target.service) {
        // Рекламация / производство — не продажи: менеджеру не пишем (владелец 13.12.2026).
    } else if (settings.bot.enabled && isBotTask(target)) {
        // Сначала звонит Василиса; менеджер узнает о задаче из её итога.
    } else if (!opts.backfill && target.managerId && isWorkTime(now, settings.hours)) {
        await notifyManager({ managerId: target.managerId, phone, startedAt, orderNumber: target.orderNumber, client: target.client, orderCreated: target.orderCreated });
    }
    return 'task';
}

/** Номера, которые ИИ-РОП по разбору прошлого разговора отнёс к поставщикам и перевозчикам. */
async function notClientKeys(keys: string[]): Promise<Set<string>> {
    const { data } = await supabase
        .from('call_lead_reviews')
        .select('phone')
        .in('category', ['supplier', 'logistics'])
        .order('created_at', { ascending: false })
        .limit(500);
    const out = new Set<string>();
    for (const r of (data ?? []) as any[]) {
        const k = phoneKey(r.phone);
        if (k && keys.includes(k)) out.add(k);
    }
    return out;
}

/** Соседние номера (автообзвон), звонившие рядом по времени. */
async function autodialNeighbours(key: string, startedAt: string, settings: MissedSettings): Promise<string[]> {
    if (settings.autodialPrefix <= 0) return [];
    const prefix = key.slice(0, Math.min(9, settings.autodialPrefix));
    const at = new Date(startedAt).getTime();
    const win = settings.autodialWindowMinutes * 60e3;
    const { data } = await supabase
        .from('sales_rop_now_event')
        .select('payload')
        .eq('kind', EV_SEEN)
        .like('payload->>phone_key', `${prefix}%`)
        .neq('payload->>phone_key', key)
        .gte('payload->>started_at', new Date(at - win).toISOString())
        .lte('payload->>started_at', new Date(at + win).toISOString())
        .limit(50);
    return Array.from(new Set(((data ?? []) as any[])
        .map((r) => String(r.payload?.phone_key ?? ''))
        .filter((k) => isNeighbour(key, k, settings.autodialPrefix))));
}

type Target = {
    service?: ServiceKind | null;
    managerId: number | null;
    reason: string;
    orderId: number | null;
    orderNumber: string | null;
    /** Последний заказ клиента, когда живого нет: по нему найдётся карточка клиента. */
    lastOrderId?: number | null;
    orderCreated: boolean;
    clientKnown: boolean;
    client: string | null;
};

/**
 * Кому и к какому заказу.
 *
 *   • Номер известен — смотрим ВСЕ заказы клиента (не только где номер
 *     основной): рекламация / производство — сначала Василиса со
 *     специалистом, иначе живой заказ, иначе последний (см. pickMissedOrder).
 *     Задача — менеджеру выбранного заказа; уволен или выключен — общее
 *     правило распределения.
 *     Живого нет и не рекламация / производство — задача БЕЗ заказа
 *     (владелец 14.12.2026: отменённый заказ в день не ставим), «Мой день»
 *     откроет карточку клиента.
 *   • Номер новый — только задача «перезвонить», заказа нет (владелец
 *     13.12.2026): менеджер — тот, кому шёл звонок (один добавочный
 *     менеджера в ногах звонка); иначе тот, кто вёл этот номер по прошлой
 *     задаче (Гордеева, 23.12.2026); иначе общая линия — общее правило.
 */
async function resolveTarget(params: { phone: string; call: RawCallLite; settings: MissedSettings }): Promise<Target> {
    const columns = 'id, number, manager_id, status, created_at, customer_id, legal_name:raw_payload->contragent->>legalName, nick_name:raw_payload->customer->>nickName, first_name:raw_payload->>firstName';
    // Номер мог быть основным только у старого заказа клиента, а живой заказ
    // заведён с другим телефоном — берём все заказы этих клиентов.
    const orders = await findClientOrdersByPhone(params.phone, columns);

    // Живого заказа продаж нет, а есть рекламация или заказ в производстве /
    // доставке — звонок не про продажу: Василиса перезвонит и соединит со
    // специалистом (владелец 13.12.2026). Задача остаётся за менеджером заказа —
    // он увидит её, если Василиса не дозвонится.
    const picked = pickMissedOrder(orders, {
        working: params.settings.workingStatuses,
        complaint: params.settings.bot.complaintStatuses,
        shipping: params.settings.bot.shippingStatuses,
        shipped: params.settings.bot.shippedStatuses,
    });

    if (picked) {
        const order: any = picked.order;
        const service: ServiceKind | null = picked.service;
        // Живой заказ или рекламация / производство — к нему; иначе (отмена,
        // выполнен) — без заказа, по последнему найдётся карточка клиента.
        const linked = service || params.settings.workingStatuses.has(String(order.status ?? '')) ? order : null;
        // Клиент, закреплённый за менеджером развития, — его клиент: перезванивает
        // он сам (ТЗ «Менеджер по развитию клиентов», 13.12.2026). Новые номера
        // ему не идут — это держит запрет в assignManagerForNewOrder.
        const allowClientDev = order.manager_id != null && (await isClientDevManager(Number(order.manager_id)));
        const assignment = await assignManagerForNewOrder({ managerId: order.manager_id ?? null, phone: params.phone, allowClientDev });
        const sameManager = Number(order.manager_id) === Number(assignment.managerId);
        const noLive = linked ? '' : ` (живых заказов нет, последний №${order.number} — задача без заказа)`;
        const serviceNote = service === 'complaint' ? ` (рекламация по заказу №${order.number} — сначала Василиса)` : service === 'shipping' ? ` (заказ №${order.number} в производстве / доставке — сначала Василиса)` : '';
        return {
            service,
            managerId: assignment.managerId,
            reason: (sameManager ? `Менеджер заказа №${order.number}` : `Менеджер заказа №${order.number} не работает — ${assignment.reason}`) + serviceNote + noLive,
            orderId: linked ? Number(linked.id) : null,
            orderNumber: linked ? String(linked.number ?? linked.id) : null,
            lastOrderId: linked ? null : Number(order.id),
            orderCreated: false,
            clientKnown: true,
            client: order.legal_name || order.nick_name || order.first_name || null,
        };
    }

    const exts = calledExtensions(params.call.raw_payload);
    let candidate: number | null = null;
    if (exts.length) {
        const { data: owners } = await supabase
            .from('managers')
            .select('id')
            .in('telphin_extension', exts)
            .eq('active', true);
        const ids = Array.from(new Set(((owners ?? []) as any[]).map((m) => Number(m.id))));
        if (ids.length === 1) candidate = ids[0];
    }
    // Номер уже вёл менеджер (прошлая задача по нему) — задача снова ему, а не
    // заново по распределению. Уволен или выключен — общее правило ниже.
    let returning = false;
    if (!candidate) {
        const key = phoneKey(params.phone);
        candidate = key ? previousOwner(await loadStoredTasks({ keys: [key] })) : null;
        returning = candidate != null;
    }

    // Номер новый — только задача «перезвонить», без заказа (владелец
    // 13.12.2026, вариант 1): пропущенный может быть спамом. Заказ заводит
    // Василиса, когда выяснила, что нужна продукция, или менеджер после разговора.
    const assignment = await assignManagerForNewOrder({ managerId: candidate, phone: params.phone }).catch(() => null);
    return {
        managerId: assignment?.managerId ?? candidate,
        reason: candidate && assignment?.managerId === candidate
            ? (returning
                ? 'Номер без заказа, но уже звонил — тому, кто вёл его в прошлый раз; заказ заведут после разговора'
                : 'Новый номер — тому, кому шёл звонок; заказ заведут после разговора')
            : `Новый номер, общая линия — ${assignment?.reason ?? 'по правилу распределения'}; заказ заведут после разговора`,
        orderId: null,
        orderNumber: null,
        orderCreated: false,
        clientKnown: false,
        client: null,
    };
}

async function notifyManager(p: {
    managerId: number;
    phone: string;
    startedAt: string;
    orderNumber: string | null;
    client: string | null;
    orderCreated: boolean;
}) {
    const order = p.orderNumber
        ? p.orderCreated
            ? `Номер новый — заведена заявка №${p.orderNumber}.`
            : `Заказ №${p.orderNumber}${p.client ? ` — ${p.client}` : ''}.`
        : 'Номер новый — заказа нет: если это заявка, заведите заказ после разговора.';
    const text = [
        `📞 Пропущенный звонок в ${moscowClock(p.startedAt)} с ${formatPhone(p.phone)}.`,
        order,
        'Закончите текущий разговор и перезвоните следующим делом — задача стоит первой в «Моём дне».',
    ].filter(Boolean).join('\n');
    try {
        await sendNotification('sales.missed_call_dm', text, { managerId: p.managerId, fallbackToGroup: true });
    } catch (e: any) {
        console.warn('[missed-calls] уведомление не ушло:', e?.message);
    }
}

/** Звонки бота по задачам: когда взял, когда вернул итог и что узнал. */
export async function loadBotCalls(taskIds: number[]): Promise<Map<number, BotCallInfo>> {
    const out = new Map<number, BotCallInfo>();
    if (!taskIds.length) return out;
    const since = new Date(Date.now() - TASK_LOOKBACK_DAYS * 864e5).toISOString();
    const { data } = await supabase
        .from('sales_rop_now_event')
        .select('kind, payload, created_at')
        .in('kind', [EV_BOT_CALL, EV_BOT_RESULT])
        .gte('created_at', since)
        .in('payload->>task_id', taskIds.map(String))
        .order('created_at', { ascending: true });
    for (const e of (data ?? []) as any[]) {
        const p = e.payload ?? {};
        const id = Number(p.task_id);
        if (e.kind === EV_BOT_CALL) {
            out.set(id, { taskId: id, claimedAt: iso(p.claimed_at ?? e.created_at), endedAt: null, outcome: null, facts: {}, seconds: null });
        } else {
            const prev = out.get(id);
            out.set(id, {
                taskId: id,
                claimedAt: prev?.claimedAt ?? iso(e.created_at),
                endedAt: iso(p.ended_at ?? e.created_at),
                outcome: (p.outcome ?? 'failed') as BotOutcome,
                facts: (p.facts ?? {}) as BotFacts,
                seconds: p.seconds == null ? null : Number(p.seconds),
            });
        }
    }
    return out;
}

/**
 * Заявки, заведённые задачами, которые менеджер уже закрыл (спам, отмена):
 * id заказа → название статуса. Один запрос по id и только если такие
 * открытые задачи есть.
 */
async function closedCreatedOrders(list: StoredTask[], s: MissedSettings): Promise<Map<number, { statusName: string; at: string; spam: boolean }>> {
    const out = new Map<number, { statusName: string; at: string; spam: boolean }>();
    const ids = Array.from(new Set(list.filter((t) => t.state === 'open' && t.orderCreated && t.orderId).map((t) => Number(t.orderId))));
    if (!ids.length) return out;
    const { data, error } = await supabase.from('orders').select('id, status').in('id', ids);
    if (error) throw new Error(`заказы задач не загрузились: ${error.message}`);
    const service = new Set([...Array.from(s.bot.complaintStatuses), ...Array.from(s.bot.shippingStatuses)]);
    const closed = ((data ?? []) as any[]).filter((o) => closedByOrderStatus({ orderCreated: true, status: o.status, working: s.workingStatuses, service }));
    if (!closed.length) return out;
    const { data: names } = await supabase.from('crm_statuses').select('code, external_code, name');
    const nameOf = byStatusCode((names ?? []) as any[], (r) => String(r.name ?? ''));
    const at = new Date().toISOString();
    for (const o of closed) out.set(Number(o.id), { statusName: `«${nameOf.get(String(o.status)) || 'закрыт'}»`, at, spam: String(o.status) === SPAM_STATUS });
    return out;
}

/** Состояние задач по звонкам: попытки, срок, закрытие. Закрытые пишутся событием. */
export async function evaluateStored(list: StoredTask[], s: MissedSettings, now: Date, write: boolean): Promise<{ tasks: MissedTask[]; closed: number }> {
    if (!list.length) return { tasks: [], closed: 0 };
    const calls = await callsByKey(Array.from(new Set(list.map((t) => t.phoneKey))), list.map((t) => t.firstMissedAt).sort()[0]);
    const bots = await loadBotCalls(list.map((t) => t.id));
    const closedOrders = await closedCreatedOrders(list, s);
    let closed = 0;
    const tasks: MissedTask[] = [];
    for (const t of list) {
        const called = bots.get(t.id) ?? null;
        const bot = called && { ...called, talk: transferTalk(called, calls.get(t.phoneKey) ?? [], now) };
        // Бот звонит с добавочного менеджера — его разговор задачу не закрывает.
        const own = withoutBotCalls(calls.get(t.phoneKey) ?? [], bot ? [bot] : []);
        const missed = missedFromClient(own, t.firstMissedAt);
        let state = t.state;
        let closeReason = t.closeReason;
        let closedAt = t.closedAt;
        const ev = evaluateTask({
            firstMissedAt: t.evalFrom,
            lastMissedAt: missed.last,
            calls: own,
            graceSeconds: s.graceSeconds,
            steps: s.steps,
            hours: s.hours,
        });
        const closedOrder = state === 'open' && t.orderId ? closedOrders.get(Number(t.orderId)) : undefined;
        if (closedOrder) {
            state = 'skipped';
            closedAt = closedOrder.at;
            closeReason = `Заявка закрыта: ${closedOrder.statusName}`;
            if (write) {
                await closeTask(t, 'skipped', closeReason, closedAt);
                if (closedOrder.spam) {
                    await markPhoneSpam({ key: t.phoneKey, phone: t.phone, source: 'manager', reason: `менеджер перевёл заявку №${t.orderNumber ?? t.orderId} в «Спам-заявку»`, orderId: t.orderId, taskId: t.id });
                }
                closed += 1;
            }
        } else if (state === 'open' && bot?.talk === 'talked') {
            // Василиса соединила, и менеджер с клиентом поговорили.
            state = 'talked';
            closedAt = iso(bot.endedAt ?? now.toISOString());
            closeReason = 'Василиса соединила с менеджером';
            if (write) {
                await closeTask(t, 'talked', closeReason, closedAt);
                closed += 1;
            }
        } else if (state === 'open' && ev.state !== 'open') {
            state = ev.state;
            closedAt = iso(ev.talkCall?.started_at ?? now.toISOString());
            closeReason = ev.state === 'talked' ? 'Поговорили' : `Не дозвонились: ${ev.attempts} ${plural(ev.attempts, 'попытка', 'попытки', 'попыток')}`;
            if (write) {
                await closeTask(t, ev.state === 'talked' ? 'talked' : 'gave_up', closeReason, closedAt, ev.talkCall?.telphin_call_id ?? null);
                closed += 1;
            }
        }
        tasks.push({
            id: t.id,
            phone: t.phone,
            firstMissedAt: t.firstMissedAt,
            lastMissedAt: missed.last,
            missedCount: missed.count,
            managerId: t.managerId,
            orderId: t.orderId,
            orderNumber: t.orderNumber,
            orderCreated: t.orderCreated,
            clientKnown: t.clientKnown,
            client: t.client,
            clientCardId: t.clientCardId,
            service: t.service,
            state,
            closeReason,
            closedAt,
            attempts: ev.attempts,
            lastAttemptAt: ev.lastAttemptAt,
            nextAttemptAt: state === 'open' ? ev.nextAttemptAt : null,
            firstCallbackAt: ev.firstCallbackAt,
            bot,
        });
    }
    return { tasks, closed };
}

/**
 * Пересчитать открытые задачи по звонкам с их номерами: разговор закрывает,
 * кончились попытки — «не дозвонились». Возвращает, сколько задач закрылось.
 */
export async function refreshOpenTasks(
    by: { keys?: string[]; managerId?: number },
    settings?: MissedSettings,
    now = new Date(),
): Promise<number> {
    const s = settings ?? (await loadMissedSettings());
    const open = (await loadStoredTasks(by)).filter((t) => t.state === 'open');
    return (await evaluateStored(open, s, now, true)).closed;
}

export type MissedTask = {
    id: number;
    phone: string;
    firstMissedAt: string;
    lastMissedAt: string;
    missedCount: number;
    managerId: number | null;
    orderId: number | null;
    orderNumber: string | null;
    orderCreated: boolean;
    clientKnown: boolean;
    client: string | null;
    /** Карточка клиента задачи без заказа. */
    clientCardId: number | null;
    service: ServiceKind | null;
    state: MissedState;
    closeReason: string | null;
    closedAt: string | null;
    attempts: number;
    lastAttemptAt: string | null;
    nextAttemptAt: string | null;
    firstCallbackAt?: string | null;
    /** Звонок голосового бота по задаче, если был. */
    bot?: BotCallInfo | null;
};

/**
 * Задачи менеджера для «Моего дня»: все открытые (переходят изо дня в день,
 * пока не закрыты) и закрытые сегодня — чтобы отработанная оставалась в
 * списке сделанного и держала «Дальше».
 */
export async function loadMissedForManager(params: {
    managerId: number;
    dayFrom: string;
    dayTo: string;
    refresh: boolean;
    now?: Date;
}): Promise<{ tasks: MissedTask[]; awaitingOrderIds: number[] }> {
    const settings = await loadMissedSettings();
    if (!settings.enabled) return { tasks: [], awaitingOrderIds: [] };
    const stored = await loadStoredTasks({ managerId: params.managerId });
    const relevant = stored.filter((t) => t.state === 'open' || (t.closedAt && t.closedAt >= params.dayFrom && t.closedAt <= params.dayTo));
    const now = params.now ?? new Date();
    const { tasks } = await evaluateStored(relevant, settings, now, params.refresh);
    // Пока задачу может взять Василиса, менеджер её не видит.
    // Заказы этих задач менеджеру тоже не показываем: заявка по новому номеру
    // иначе встала бы в «Новые» по дате контакта раньше звонка Василисы.
    const botOpts = { enabled: settings.bot.enabled };
    const awaiting = tasks.filter((t) => awaitingBot(t, now, botOpts));
    const visible = tasks.filter((t) => !t.service && !awaiting.includes(t));
    if (params.refresh) await attachClientCards(visible, relevant);
    return {
        tasks: tasks
            // Рекламация и производство — не продажи: этими заказами занимаются
            // специалист по рекламациям и логист, в «Мой день» менеджеру не идут
            // (владелец 13.12.2026). Звонит Василиса и соединяет с ними.
            .filter((t) => !t.service)
            .filter((t) => !awaiting.includes(t))
            .filter((t) => t.state === 'open' || ((t.state === 'talked' || t.state === 'gave_up') && t.closedAt && t.closedAt >= params.dayFrom && t.closedAt <= params.dayTo)),
        awaitingOrderIds: awaiting.map((t) => Number(t.orderId)).filter(Boolean),
    };
}

export type MissedDayStats = {
    calls: number;
    numbers: number;
    talked: number;
    inDial: number;
    gaveUp: number;
    autodialNumbers: number;
    skipped: number;
    avgFirstCallbackMinutes: number | null;
};

/** Сводка за день (по московскому календарю): для отчёта владельцу. */
export async function missedDayStats(date: string): Promise<MissedDayStats> {
    const from = new Date(`${date}T00:00:00+03:00`).toISOString();
    const to = new Date(`${date}T23:59:59.999+03:00`).toISOString();
    const settings = await loadMissedSettings();
    const { data: seen } = await supabase
        .from('sales_rop_now_event')
        .select('payload')
        .eq('kind', EV_SEEN)
        .gte('payload->>started_at', from)
        .lte('payload->>started_at', to)
        .limit(5000);
    const seenRows = ((seen ?? []) as any[]).map((r) => r.payload ?? {});
    const stored = await loadStoredTasks();
    const { tasks } = await evaluateStored(stored.filter((t) => t.state === 'open' || (t.closedAt && t.closedAt >= from && t.closedAt <= to) || (t.firstMissedAt >= from && t.firstMissedAt <= to)), settings, new Date(), false);
    const createdToday = tasks.filter((t) => t.firstMissedAt >= from && t.firstMissedAt <= to);
    const closedToday = tasks.filter((t) => t.closedAt && t.closedAt >= from && t.closedAt <= to);
    const waits = createdToday
        .filter((t) => t.firstCallbackAt)
        .map((t) => (new Date(String(t.firstCallbackAt)).getTime() - new Date(t.firstMissedAt).getTime()) / 60e3)
        .filter((m) => Number.isFinite(m) && m >= 0);
    return {
        calls: seenRows.length,
        numbers: new Set(seenRows.filter((r) => r.decision !== 'skip').map((r) => r.phone_key)).size,
        talked: closedToday.filter((t) => t.state === 'talked').length,
        inDial: tasks.filter((t) => t.state === 'open').length,
        gaveUp: closedToday.filter((t) => t.state === 'gave_up').length,
        autodialNumbers: new Set(seenRows.filter((r) => r.reason === 'autodial').map((r) => r.phone_key)).size,
        skipped: new Set(seenRows.filter((r) => r.decision === 'skip' && r.reason !== 'autodial').map((r) => r.phone_key)).size,
        avgFirstCallbackMinutes: waits.length ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) : null,
    };
}

/** Блок отчёта владельцу. Пустой день — пустая строка. */
export function formatMissedStats(s: MissedDayStats): string {
    if (!s.calls && !s.inDial) return '';
    const lines = [
        '📞 Пропущенные звонки за день',
        `Не дозвонились до нас: ${s.calls} ${plural(s.calls, 'звонок', 'звонка', 'звонков')}, на перезвон: ${s.numbers} ${plural(s.numbers, 'номер', 'номера', 'номеров')}`,
        `Поговорили: ${s.talked} · в дозвоне сейчас: ${s.inDial} · закрыто «не дозвонились»: ${s.gaveUp}`,
        s.avgFirstCallbackMinutes !== null ? `Среднее время до первого перезвона: ${s.avgFirstCallbackMinutes} мин` : null,
        s.autodialNumbers ? `Автообзвон (без задач): ${s.autodialNumbers} ${plural(s.autodialNumbers, 'номер', 'номера', 'номеров')}` : null,
        s.skipped ? `Отсеяно (внутренние, скрытые, спам, поставщики, перезвонили сами): ${s.skipped}` : null,
    ];
    return lines.filter(Boolean).join('\n');
}

/**
 * Разовая проверка назад: пропущенные за период, после которых с номером «не
 * было ничего» (ни разговора, ни исходящего), — в задачи сейчас, чтобы их
 * обзвонили. Уже разобранные звонки пропускаются (событие missed_seen).
 */
export async function backfillMissed(params: { from: string; to: string; dryRun: boolean; now?: Date }): Promise<Array<{ phone: string; at: string; result: string }>> {
    const now = params.now ?? new Date();
    const settings = await loadMissedSettings();
    const { data } = await supabase
        .from('raw_telphin_calls')
        .select(RAW_COLUMNS)
        .eq('direction', 'incoming')
        .eq('transcription_status', 'no_answer')
        .gte('started_at', params.from)
        .lte('started_at', params.to)
        .order('started_at', { ascending: true })
        .limit(5000);
    const calls = ((data ?? []) as unknown as RawCallLite[]).filter(isMissedIncoming);
    // Последний пропущенный по каждому номеру — по нему и решаем.
    const lastByKey = new Map<string, RawCallLite>();
    for (const c of calls) {
        const k = phoneKey(c.from_number_normalized || c.from_number);
        if (k) lastByKey.set(k, c);
    }
    const out: Array<{ phone: string; at: string; result: string }> = [];
    for (const [key, call] of Array.from(lastByKey.entries())) {
        const { data: after } = await supabase
            .from('raw_telphin_calls')
            .select(RAW_COLUMNS)
            .or(`from_number_normalized.eq.${key},to_number_normalized.eq.${key}`)
            .gte('started_at', String(call.started_at))
            .limit(100);
        const rows = (after ?? []) as unknown as RawCallLite[];
        const talked = rows.some(isTalk);
        const calledBack = rows.some((r) => String(r.direction) === 'outgoing');
        if (talked || calledBack) continue;
        const phone = formatPhone(call.from_number_normalized || call.from_number);
        const skip = skipReason({ phone: String(call.from_number_normalized || call.from_number), ignoreKeys: settings.ignoreKeys });
        if (skip) { out.push({ phone, at: String(call.started_at), result: `пропуск: ${skip}` }); continue; }
        const at = new Date(String(call.started_at)).getTime();
        const neighbours = calls.filter((c) => {
            const k = phoneKey(c.from_number_normalized || c.from_number);
            return k && isNeighbour(key, k, settings.autodialPrefix)
                && Math.abs(new Date(String(c.started_at)).getTime() - at) <= settings.autodialWindowMinutes * 60e3;
        });
        if (neighbours.length) { out.push({ phone, at: String(call.started_at), result: 'пропуск: автообзвон' }); continue; }
        if (params.dryRun) { out.push({ phone, at: String(call.started_at), result: 'будет задача' }); continue; }
        const res = await registerMissedCall(call, settings, { now, backfill: true });
        out.push({ phone, at: String(call.started_at), result: res === 'task' ? 'задача заведена' : res === 'bump' ? 'добавлено к открытой' : res === 'seen' ? 'уже разобран' : 'пропуск' });
    }
    // Попытки и срок — от «сейчас»: задача встаёт в план немедленно (eval_from в событии задачи).
    return out;
}

/**
 * Задача без заказа открывает карточку клиента (владелец 14.12.2026):
 * известный клиент — его карточка (по последнему заказу, иначе по номеру),
 * новый номер — пустая карточка с одним номером: окажется клиентом, а не
 * спамом — менеджер впишет название. Карточку заводим, только когда задача
 * дошла до менеджера: пока звонит Василиса, спам отсеивается без карточек.
 * Найденную карточку запоминаем на задаче — «Мой день» обновляется каждые
 * 20 с, искать её каждый раз незачем.
 */
async function attachClientCards(tasks: MissedTask[], stored: StoredTask[]): Promise<void> {
    const storedBy = new Map(stored.map((t) => [t.id, t]));
    for (const t of tasks) {
        if (t.state !== 'open' || t.orderId || t.clientCardId) continue;
        const st = storedBy.get(t.id);
        try {
            const cardId = await clientCardForTask(t, st?.lastOrderId ?? null);
            if (!cardId) continue;
            await addEvent(EV_CARD, t.managerId, new Date().toISOString(), null, { task_id: t.id, client_card_id: cardId });
            t.clientCardId = cardId;
        } catch (e) {
            // Без карточки задача всё равно видна — с номером, куда звонить.
            console.warn('[missed-calls] карточка клиента не нашлась:', (e as Error).message);
        }
    }
}

async function clientCardForTask(t: MissedTask, lastOrderId: number | null): Promise<number | null> {
    if (lastOrderId) {
        const { data: order } = await supabase
            .from('orders')
            .select('customer_id:raw_payload->customer->>id, own_customer_id:customer->>id')
            .eq('id', lastOrderId)
            .maybeSingle();
        const customerId = (order as any)?.customer_id ?? (order as any)?.own_customer_id ?? null;
        const byOrder = await clientCardIdForOrder(customerId);
        if (byOrder) return byOrder;
    }
    // Карточка с этим номером — даже без названия: пустая, заведённая по
    // прошлому пропущенному, тоже его карточка, вторую не заводим.
    const key = phoneKey(t.phone);
    if (!key) return null;
    const { data: same } = await supabase
        .from('clients')
        .select('id')
        .overlaps('phones', [key, `7${key}`, `8${key}`, `+7${key}`])
        .order('orders_count', { ascending: false, nullsFirst: false })
        .limit(1);
    const found = ((same ?? []) as any[])[0];
    if (found) return Number(found.id);
    // Номер пишем так же, как в карточках из RetailCRM: +79510713174.
    const created = await findOrCreateOwnClient({ phone: `+7${key}`, managerId: t.managerId });
    return created?.id ?? null;
}
