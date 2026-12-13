/**
 * Неотвеченный входящий → задача «перезвонить» в плане дня (ТЗ владельца
 * 13.12.2026, docs/sales-rop/MISSED_CALLS_TZ.md).
 *
 * Путь одного звонка:
 *   1. Подкачка звонков Телфина (`lib/sync/telphin.ts`, раз в две минуты)
 *      принесла входящий, где никто не взял трубку.
 *   2. Звонок разбирается один раз (`missed_call_seen`): мусор (внутренний,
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
 * Нагрузка: работа идёт в подкачке звонков (раз в две минуты, десятки звонков
 * в день) и при открытии «Моего дня» — фонового опроса не добавляет.
 */
import { supabase } from '@/utils/supabase';
import { sendNotification } from '@/lib/notify/send';
import { findOrdersByPhone } from '@/lib/orders-by-phone';
import { assignManagerForNewOrder } from '@/lib/own-crm/assign-manager';
import { isClientDevManager } from '@/lib/client-dev-managers';
import { createMissedCallLead } from '@/lib/retailcrm/leads';
import { DEFAULT_STATUS_BLOCKS, type NowBlock } from '@/lib/sales-rop/now-rules';
import { plural } from '@/lib/sales-rop/rules';
import {
    calledExtensions,
    clientNumberOf,
    evaluateTask,
    formatPhone,
    isMissedIncoming,
    isNeighbour,
    isTalk,
    isWorkTime,
    moscowClock,
    parsePhoneList,
    parseRetrySteps,
    phoneKey,
    skipReason,
    nextAttemptAt,
    type MissedState,
    type RawCallLite,
    type RetryStep,
    type WorkHours,
} from '@/lib/sales-rop/missed-calls-rules';

export type MissedSettings = {
    enabled: boolean;
    steps: RetryStep[];
    graceSeconds: number;
    autodialPrefix: number;
    autodialWindowMinutes: number;
    ignoreKeys: Set<string>;
    hours: WorkHours;
    statusBlocks: Record<string, NowBlock>;
};

/** Старые звонки (догрузка истории за прошлые дни) задач не ставят — для этого есть разовая проверка назад. */
const LIVE_LOOKBACK_HOURS = 24;

const RAW_COLUMNS = [
    'telphin_call_id', 'direction', 'from_number', 'to_number', 'from_number_normalized', 'to_number_normalized',
    'started_at', 'recording_url', 'raw_payload', 'transcription_status',
].join(', ');

export async function loadMissedSettings(): Promise<MissedSettings> {
    const { data } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .or('key.like.missed_call_%,key.eq.now_status_blocks');
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '')]));
    const num = (k: string, d: number) => {
        const v = Number(map.get(k));
        return map.has(k) && map.get(k) !== '' && Number.isFinite(v) && v >= 0 ? v : d;
    };
    let statusBlocks = DEFAULT_STATUS_BLOCKS;
    try {
        if (map.get('now_status_blocks')) statusBlocks = { ...DEFAULT_STATUS_BLOCKS, ...JSON.parse(map.get('now_status_blocks') as string) };
    } catch {
        // Битый JSON — работаем по умолчанию, как и «Мой день».
    }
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
        statusBlocks,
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

async function markSeen(callId: string, patch: Record<string, unknown>) {
    await supabase.from('missed_call_seen').update(patch).eq('telphin_call_id', callId);
}

/**
 * Разобрать один пропущенный звонок. Разбирается ровно один раз: подкачка
 * присылает одни и те же звонки много раз, журнал `missed_call_seen` это гасит.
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

    const { error: seenError } = await supabase.from('missed_call_seen').insert({
        telphin_call_id: callId,
        phone_key: key,
        started_at: startedAt,
        decision: 'skip',
        reason: 'в работе',
    });
    if (seenError) {
        if ((seenError as any).code === '23505') return 'seen';
        throw new Error(seenError.message);
    }

    try {
        // — Отсев мусора —
        const notClient = key ? await notClientKeys([key]) : new Set<string>();
        const skip = skipReason({ phone, ignoreKeys: settings.ignoreKeys, notClientKeys: notClient });
        if (skip || !key) {
            await markSeen(callId, { decision: 'skip', reason: skip ?? 'Номер не определился' });
            return 'skip';
        }

        // — Автообзвон: соседние номера рядом по времени —
        const neighbours = await autodialNeighbours(key, startedAt, settings);
        if (neighbours.length) {
            await markSeen(callId, { decision: 'skip', reason: 'autodial' });
            // Соседние, по которым задачи уже стоят, — тоже автообзвон: снимаем.
            await supabase
                .from('missed_call_tasks')
                .update({ state: 'skipped', close_reason: 'Автообзвон: соседние номера подряд', closed_at: now.toISOString(), updated_at: now.toISOString() })
                .in('phone_key', neighbours)
                .eq('state', 'open')
                .eq('attempts', 0);
            await supabase
                .from('missed_call_seen')
                .update({ decision: 'skip', reason: 'autodial' })
                .in('phone_key', neighbours)
                .gte('started_at', new Date(new Date(startedAt).getTime() - settings.autodialWindowMinutes * 60e3).toISOString());
            return 'skip';
        }

        // — По номеру уже идёт дозвон — добавляем попытку, поднимаем срочность —
        const { data: open } = await supabase
            .from('missed_call_tasks')
            .select('id, missed_count, last_missed_at, next_attempt_at')
            .eq('phone_key', key)
            .eq('state', 'open')
            .maybeSingle();
        if (open) {
            await bumpTask(open as any, startedAt, now);
            await markSeen(callId, { decision: 'bump', reason: 'Повторный звонок — добавлен к открытой задаче', task_id: (open as any).id });
            return 'bump';
        }

        // — Разговор с этим номером уже был после звонка — задача не нужна —
        const { data: later } = await supabase
            .from('raw_telphin_calls')
            .select(RAW_COLUMNS)
            .or(`from_number_normalized.eq.${key},to_number_normalized.eq.${key}`)
            .gte('started_at', startedAt)
            .limit(50);
        const state = evaluateTask({
            firstMissedAt: startedAt,
            calls: (later ?? []) as unknown as RawCallLite[],
            graceSeconds: settings.graceSeconds,
            steps: settings.steps,
            hours: settings.hours,
        });
        if (state.state === 'talked' && !opts.backfill) {
            await markSeen(callId, { decision: 'skip', reason: 'Поговорили до того, как задача понадобилась' });
            return 'skip';
        }

        // — Кому и к какому заказу —
        const target = await resolveTarget({ phone, call, settings });

        const row = {
            phone_key: key,
            phone,
            first_call_id: callId,
            first_missed_at: startedAt,
            last_missed_at: startedAt,
            missed_count: 1,
            manager_id: target.managerId,
            manager_reason: target.reason,
            order_id: target.orderId,
            order_number: target.orderNumber,
            order_created: target.orderCreated,
            client_known: target.clientKnown,
            state: state.state === 'talked' ? 'talked' : state.state,
            close_reason: state.state === 'talked' ? 'Поговорили' : state.state === 'gave_up' ? 'Не дозвонились' : null,
            closed_at: state.state === 'open' ? null : (state.talkCall?.started_at ?? now.toISOString()),
            closed_by_call_id: state.talkCall?.telphin_call_id ?? null,
            attempts: state.attempts,
            last_attempt_at: state.lastAttemptAt,
            next_attempt_at: state.nextAttemptAt,
            first_callback_at: state.firstCallbackAt,
        };

        const { data: inserted, error } = await supabase.from('missed_call_tasks').insert(row).select('id').single();
        if (error) {
            // Две подкачки разом: задачу по номеру уже завела соседняя — добавляемся к ней.
            if ((error as any).code === '23505') {
                const { data: raced } = await supabase
                    .from('missed_call_tasks')
                    .select('id, missed_count, last_missed_at, next_attempt_at')
                    .eq('phone_key', key)
                    .eq('state', 'open')
                    .maybeSingle();
                if (raced) {
                    await bumpTask(raced as any, startedAt, now);
                    await markSeen(callId, { decision: 'bump', reason: 'Повторный звонок — добавлен к открытой задаче', task_id: (raced as any).id });
                    return 'bump';
                }
            }
            throw new Error(error.message);
        }
        const taskId = Number((inserted as any).id);
        await markSeen(callId, { decision: 'task', reason: target.reason, task_id: taskId });

        if (row.state === 'open' && !opts.backfill && target.managerId && isWorkTime(now, settings.hours)) {
            await notifyManager({ taskId, managerId: target.managerId, phone, startedAt, orderNumber: target.orderNumber, client: target.client, orderCreated: target.orderCreated, now });
        }
        return 'task';
    } catch (e) {
        // Сбой не должен навсегда занять звонок: снимаем отметку — следующая
        // подкачка разберёт его снова.
        await supabase.from('missed_call_seen').delete().eq('telphin_call_id', callId);
        throw e;
    }
}

/** Повторный пропущенный: ещё одна попытка клиента, задача снова «сейчас». */
async function bumpTask(open: { id: number; missed_count: number; last_missed_at: string; next_attempt_at: string | null }, startedAt: string, now: Date) {
    const patch: Record<string, unknown> = {
        missed_count: Number(open.missed_count ?? 1) + 1,
        last_missed_at: String(open.last_missed_at) > startedAt ? open.last_missed_at : startedAt,
        updated_at: now.toISOString(),
    };
    // Человек перезвонил сам — ждать следующего шага дозвона нельзя.
    if (open.next_attempt_at && new Date(open.next_attempt_at).getTime() > now.getTime()) {
        patch.next_attempt_at = now.toISOString();
    }
    await supabase.from('missed_call_tasks').update(patch).eq('id', open.id);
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
        .from('missed_call_seen')
        .select('phone_key')
        .like('phone_key', `${prefix}%`)
        .neq('phone_key', key)
        .gte('started_at', new Date(at - win).toISOString())
        .lte('started_at', new Date(at + win).toISOString())
        .limit(50);
    return Array.from(new Set(((data ?? []) as any[])
        .map((r) => String(r.phone_key ?? ''))
        .filter((k) => isNeighbour(key, k, settings.autodialPrefix))));
}

type Target = {
    managerId: number | null;
    reason: string;
    orderId: number | null;
    orderNumber: string | null;
    orderCreated: boolean;
    clientKnown: boolean;
    client: string | null;
};

/**
 * Кому и к какому заказу.
 *
 *   • Номер известен — менеджеру его последнего живого заказа (живой — в
 *     статусе, который идёт в «Мой день»); живых нет — последнего заказа.
 *     Менеджер уволен или выключен — общее правило распределения.
 *   • Номер новый — заявка «Новая»; менеджер — тот, кому шёл звонок (один
 *     добавочный менеджера в ногах звонка), иначе это общая линия —
 *     распределение по общему правилу всех потоков заявок.
 */
async function resolveTarget(params: { phone: string; call: RawCallLite; settings: MissedSettings }): Promise<Target> {
    const orders = await findOrdersByPhone(params.phone, {
        columns: 'id, number, manager_id, status, created_at, legal_name:raw_payload->contragent->>legalName, nick_name:raw_payload->customer->>nickName, first_name:raw_payload->>firstName',
        limit: 20,
    });

    if (orders.length) {
        const live = orders.find((o: any) => (params.settings.statusBlocks[String(o.status)] ?? 'off') !== 'off');
        const order = live ?? orders[0];
        // Клиент, закреплённый за менеджером развития, — его клиент: перезванивает
        // он сам (ТЗ «Менеджер по развитию клиентов», 13.12.2026). Новые номера
        // ему не идут — это держит запрет в assignManagerForNewOrder.
        const allowClientDev = order.manager_id != null && (await isClientDevManager(Number(order.manager_id)));
        const assignment = await assignManagerForNewOrder({ managerId: order.manager_id ?? null, phone: params.phone, allowClientDev });
        const sameManager = Number(order.manager_id) === Number(assignment.managerId);
        return {
            managerId: assignment.managerId,
            reason: sameManager ? `Менеджер заказа №${order.number}` : `Менеджер заказа №${order.number} не работает — ${assignment.reason}`,
            orderId: Number(order.id),
            orderNumber: String(order.number ?? order.id),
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

    try {
        const lead = await createMissedCallLead({ phone: params.phone, managerId: candidate, callStartedAt: String(params.call.started_at) });
        return {
            managerId: lead.managerId,
            reason: candidate && lead.managerId === candidate ? 'Новый номер — тому, кому шёл звонок' : 'Новый номер, общая линия — по правилу распределения заявок',
            orderId: lead.id,
            orderNumber: lead.number,
            orderCreated: true,
            clientKnown: false,
            client: null,
        };
    } catch (e: any) {
        // Заявка не завелась — задачу всё равно ставим: номер терять нельзя.
        const assignment = await assignManagerForNewOrder({ managerId: candidate, phone: params.phone }).catch(() => null);
        return {
            managerId: assignment?.managerId ?? candidate,
            reason: `Заявка не завелась (${String(e?.message ?? e).slice(0, 120)}) — задача без заказа`,
            orderId: null,
            orderNumber: null,
            orderCreated: false,
            clientKnown: false,
            client: null,
        };
    }
}

async function notifyManager(p: {
    taskId: number;
    managerId: number;
    phone: string;
    startedAt: string;
    orderNumber: string | null;
    client: string | null;
    orderCreated: boolean;
    now: Date;
}) {
    const order = p.orderNumber
        ? p.orderCreated
            ? `Номер новый — заведена заявка №${p.orderNumber}.`
            : `Заказ №${p.orderNumber}${p.client ? ` — ${p.client}` : ''}.`
        : '';
    const text = [
        `📞 Пропущенный звонок в ${moscowClock(p.startedAt)} с ${formatPhone(p.phone)}.`,
        order,
        'Закончите текущий разговор и перезвоните следующим делом — задача стоит первой в «Моём дне».',
    ].filter(Boolean).join('\n');
    try {
        await sendNotification('sales.missed_call_dm', text, { managerId: p.managerId, fallbackToGroup: true });
        await supabase.from('missed_call_tasks').update({ notified_at: p.now.toISOString() }).eq('id', p.taskId);
    } catch (e: any) {
        console.warn('[missed-calls] уведомление не ушло:', e?.message);
    }
}

/**
 * Пересчитать открытые задачи по звонкам с их номерами: разговор закрывает,
 * исходящие без ответа — попытки, кончились попытки — «не дозвонились».
 * Возвращает, сколько задач закрылось.
 */
export async function refreshOpenTasks(
    by: { keys?: string[]; managerId?: number },
    settings?: MissedSettings,
    now = new Date(),
): Promise<number> {
    const s = settings ?? (await loadMissedSettings());
    let q = supabase
        .from('missed_call_tasks')
        .select('id, phone_key, first_missed_at, attempts, last_attempt_at, next_attempt_at, first_callback_at, last_missed_at')
        .eq('state', 'open');
    if (by.keys) q = q.in('phone_key', by.keys);
    if (by.managerId) q = q.eq('manager_id', by.managerId);
    const { data: tasks } = await q.limit(200);
    const list = (tasks ?? []) as any[];
    if (!list.length) return 0;

    const keys = Array.from(new Set(list.map((t) => String(t.phone_key))));
    const since = list.map((t) => String(t.first_missed_at)).sort()[0];
    const { data: calls } = await supabase
        .from('raw_telphin_calls')
        .select(RAW_COLUMNS)
        .or(`from_number_normalized.in.(${keys.join(',')}),to_number_normalized.in.(${keys.join(',')})`)
        .gte('started_at', since)
        .limit(1000);
    const byKey = new Map<string, RawCallLite[]>();
    for (const c of (calls ?? []) as unknown as RawCallLite[]) {
        const k = phoneKey(clientNumberOf(c));
        if (!k) continue;
        byKey.set(k, [...(byKey.get(k) ?? []), c]);
    }

    let closed = 0;
    for (const t of list) {
        const ev = evaluateTask({
            firstMissedAt: String(t.first_missed_at),
            lastMissedAt: t.last_missed_at ? String(t.last_missed_at) : null,
            calls: byKey.get(String(t.phone_key)) ?? [],
            graceSeconds: s.graceSeconds,
            steps: s.steps,
            hours: s.hours,
        });
        const next = ev.state === 'open' ? ev.nextAttemptAt : null;
        const patch: Record<string, unknown> = {
            attempts: ev.attempts,
            last_attempt_at: ev.lastAttemptAt,
            first_callback_at: ev.firstCallbackAt ?? t.first_callback_at ?? null,
            next_attempt_at: next,
        };
        if (ev.state !== 'open') {
            patch.state = ev.state;
            patch.closed_at = ev.talkCall?.started_at ?? now.toISOString();
            patch.closed_by_call_id = ev.talkCall?.telphin_call_id ?? null;
            patch.close_reason = ev.state === 'talked' ? 'Поговорили' : `Не дозвонились: ${ev.attempts} ${plural(ev.attempts, 'попытка', 'попытки', 'попыток')}`;
            closed += 1;
        }
        const changed = Object.entries(patch).some(([k, v]) => String(t[k] ?? '') !== String(v ?? ''))
            || ev.state !== 'open';
        if (!changed) continue;
        patch.updated_at = now.toISOString();
        await supabase.from('missed_call_tasks').update(patch).eq('id', t.id).eq('state', 'open');
    }
    return closed;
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
    state: MissedState;
    closeReason: string | null;
    closedAt: string | null;
    attempts: number;
    lastAttemptAt: string | null;
    nextAttemptAt: string | null;
};

function toTask(r: any): MissedTask {
    return {
        id: Number(r.id),
        phone: String(r.phone ?? ''),
        firstMissedAt: String(r.first_missed_at),
        lastMissedAt: String(r.last_missed_at ?? r.first_missed_at),
        missedCount: Number(r.missed_count ?? 1),
        managerId: r.manager_id === null ? null : Number(r.manager_id),
        orderId: r.order_id === null ? null : Number(r.order_id),
        orderNumber: r.order_number ?? null,
        orderCreated: Boolean(r.order_created),
        clientKnown: Boolean(r.client_known),
        state: String(r.state) as MissedState,
        closeReason: r.close_reason ?? null,
        closedAt: r.closed_at ?? null,
        attempts: Number(r.attempts ?? 0),
        lastAttemptAt: r.last_attempt_at ?? null,
        nextAttemptAt: r.next_attempt_at ?? null,
    };
}

const TASK_COLUMNS = 'id, phone, first_missed_at, last_missed_at, missed_count, manager_id, order_id, order_number, order_created, client_known, state, close_reason, closed_at, attempts, last_attempt_at, next_attempt_at';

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
}): Promise<MissedTask[]> {
    const settings = await loadMissedSettings();
    if (!settings.enabled) return [];
    if (params.refresh) await refreshOpenTasks({ managerId: params.managerId }, settings, params.now ?? new Date()).catch(() => 0);
    const [{ data: open }, { data: closed }] = await Promise.all([
        supabase.from('missed_call_tasks').select(TASK_COLUMNS).eq('manager_id', params.managerId).eq('state', 'open').limit(100),
        supabase
            .from('missed_call_tasks')
            .select(TASK_COLUMNS)
            .eq('manager_id', params.managerId)
            .in('state', ['talked', 'gave_up'])
            .gte('closed_at', params.dayFrom)
            .lte('closed_at', params.dayTo)
            .limit(100),
    ]);
    return [...((open ?? []) as any[]), ...((closed ?? []) as any[])].map(toTask);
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
    const [{ data: seen }, { data: created }, { data: closedToday }, { count: inDial }] = await Promise.all([
        supabase.from('missed_call_seen').select('phone_key, decision, reason').gte('started_at', from).lte('started_at', to).limit(5000),
        supabase.from('missed_call_tasks').select('id, state, first_missed_at, first_callback_at').gte('first_missed_at', from).lte('first_missed_at', to).limit(2000),
        supabase.from('missed_call_tasks').select('id, state').in('state', ['talked', 'gave_up']).gte('closed_at', from).lte('closed_at', to).limit(2000),
        supabase.from('missed_call_tasks').select('id', { count: 'exact', head: true }).eq('state', 'open'),
    ]);
    const seenRows = (seen ?? []) as any[];
    const tasks = (created ?? []) as any[];
    const closed = (closedToday ?? []) as any[];
    const waits = tasks
        .filter((t) => t.first_callback_at)
        .map((t) => (new Date(t.first_callback_at).getTime() - new Date(t.first_missed_at).getTime()) / 60e3)
        .filter((m) => Number.isFinite(m) && m >= 0);
    return {
        calls: seenRows.length,
        numbers: new Set(seenRows.filter((r) => r.decision !== 'skip').map((r) => r.phone_key)).size,
        talked: closed.filter((t) => t.state === 'talked').length,
        inDial: Number(inDial ?? 0),
        gaveUp: closed.filter((t) => t.state === 'gave_up').length,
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
 * обзвонили. Уже разобранные звонки пропускаются (журнал `missed_call_seen`).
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
    // Попытки и срок — от «сейчас»: задача встаёт в план немедленно.
    if (!params.dryRun) {
        await supabase
            .from('missed_call_tasks')
            .update({ next_attempt_at: nextAttemptAt({ attempts: 0, lastAttemptAt: null, firstMissedAt: now.toISOString(), graceSeconds: 0, steps: settings.steps, hours: settings.hours })?.toISOString() ?? now.toISOString() })
            .eq('state', 'open')
            .eq('attempts', 0)
            .gte('first_missed_at', params.from)
            .lte('first_missed_at', params.to);
    }
    return out;
}
