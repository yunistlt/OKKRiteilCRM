/**
 * «Передать в работу»: менеджер по развитию клиентов отдаёт разбуженного
 * клиента менеджеру ОП (решение владельца 13.12.2026 — сделку до оплаты он не
 * ведёт).
 *
 * Как устроено:
 *   1. Менеджер развития заводит заказ на клиента и заполняет его продукцией,
 *      которую клиент назвал (конкретная потребность — товар или категория).
 *   2. «Передать в работу»: заказ уходит менеджеру ОП, которого ставит ОКК, —
 *      менеджеру, за которым закреплён клиент; не работает — по общему правилу
 *      распределения. Выбрать менеджера руками нельзя (владелец 13.12.2026).
 *   3. Менеджер ОП принимает заявку или отклоняет её как пустую (с причиной).
 *   4. Отклонение можно оспорить — его разбирает ИИ-РОП (lib/own-crm/dev-handoff-arbiter.ts).
 *
 * ГДЕ ХРАНИТСЯ. Отдельной таблицы нет (закон владельца 13.12.2026: новые
 * таблицы — только с согласования, база и так большая). Каждый шаг — запись
 * истории заказа (`order_history_log`, поле `dev_handoff`): её видно в ленте
 * заказа, и из неё же считаются премия и отчёт. В значении — JSON
 * `{code, name, …}`: `code` — шаг, `name` — человеческая строка для ленты.
 * Текущее состояние — последний шаг (foldHandoff).
 *
 * Клиентам и сотрудникам ничего не отправляется.
 */
import { supabase } from '@/utils/supabase';
import { editOrder } from './edit-order';
import { assignManagerForNewOrder } from './assign-manager';
import { insertOwnHistory } from './history-write';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';

export const HANDOFF_FIELD = 'dev_handoff';

export type HandoffState = 'handed' | 'accepted' | 'rejected' | 'disputed';

export type Handoff = {
    orderId: number;
    orderNumber: string | null;
    clientId: number | null;
    wokenBy: number;
    toManagerId: number;
    need: string | null;
    state: HandoffState;
    createdAt: string;
    decidedAt: string | null;
    /** Когда заявка стала принятой (менеджером ОП или арбитром) — для премии. */
    acceptedAt: string | null;
    rejectReason: string | null;
    disputeNote: string | null;
    arbiterVerdict: 'accepted' | 'rejected' | null;
    arbiterReason: string | null;
};

/** Шаг передачи в значении записи истории. */
export type HandoffEvent = {
    code: HandoffState;
    name: string;
    woken_by?: number;
    to?: number;
    need?: string;
    client_id?: number | null;
    order_number?: string | null;
    reason?: string;
    note?: string;
    verdict?: 'accepted' | 'rejected';
    by?: string;
};

type Actor = { managerId: number | null; name: string | null; role: string | null };

/** Минимальная длина «что нужно клиенту»: «что-нибудь надо» не потребность. */
export const MIN_NEED = 8;

/** Слова, которые потребностью не являются (правило владельца). */
const EMPTY_NEED = /^(что[- ]?нибудь|что[- ]?то|всё|все|надо|нужно|посмотрим|подумают)[\s.!]*$/i;

export function needProblem(need: string): string | null {
    const text = need.trim();
    if (text.length < MIN_NEED || EMPTY_NEED.test(text)) {
        return 'Напишите, что именно нужно клиенту: товар или категорию. «Что-нибудь надо» не считается.';
    }
    return null;
}

function parseEvent(value: unknown): HandoffEvent | null {
    try {
        const v = typeof value === 'string' ? JSON.parse(value) : value;
        return v && typeof v === 'object' && typeof (v as any).code === 'string' ? (v as HandoffEvent) : null;
    } catch {
        return null;
    }
}

/**
 * Свернуть шаги одного заказа в состояние. Строки — записи истории
 * `{new_value, occurred_at}` поля dev_handoff в любом порядке.
 */
export function foldHandoff(orderId: number, rows: Array<{ new_value: unknown; occurred_at: string }>): Handoff | null {
    const steps = rows
        .map((r) => ({ at: r.occurred_at, e: parseEvent(r.new_value) }))
        .filter((s): s is { at: string; e: HandoffEvent } => s.e !== null)
        .sort((a, b) => a.at.localeCompare(b.at));
    const first = steps.find((s) => s.e.code === 'handed');
    if (!first) return null;

    const h: Handoff = {
        orderId,
        orderNumber: first.e.order_number ?? null,
        clientId: first.e.client_id ?? null,
        wokenBy: Number(first.e.woken_by),
        toManagerId: Number(first.e.to),
        need: first.e.need ?? null,
        state: 'handed',
        createdAt: first.at,
        decidedAt: null,
        acceptedAt: null,
        rejectReason: null,
        disputeNote: null,
        arbiterVerdict: null,
        arbiterReason: null,
    };
    for (const { at, e } of steps) {
        if (at < first.at) continue;
        if (e.code === 'accepted' || e.code === 'rejected') {
            if (e.verdict) {
                h.arbiterVerdict = e.verdict;
                h.arbiterReason = e.by ? `${e.by}: ${e.reason ?? ''}` : e.reason ?? null;
            } else {
                h.decidedAt = at;
                h.rejectReason = e.code === 'rejected' ? e.reason ?? null : null;
            }
            h.state = e.code;
            h.acceptedAt = e.code === 'accepted' ? at : null;
        } else if (e.code === 'disputed') {
            h.state = 'disputed';
            h.disputeNote = e.note ?? null;
            h.acceptedAt = null;
        }
    }
    return h;
}

/** Все шаги передачи по списку заказов (индекс по номеру заказа в истории). */
export async function loadHandoffs(orderIds: number[]): Promise<Map<number, Handoff>> {
    const out = new Map<number, Handoff>();
    const ids = Array.from(new Set(orderIds.filter((id) => Number.isFinite(id) && id > 0)));
    for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const { data, error } = await supabase
            .from('order_history_log')
            .select('retailcrm_order_id, new_value, occurred_at')
            .in('retailcrm_order_id', chunk)
            .eq('field', HANDOFF_FIELD);
        if (error) throw new Error(`история передач: ${error.message}`);
        const byOrder = new Map<number, any[]>();
        for (const r of (data ?? []) as any[]) {
            const id = Number(r.retailcrm_order_id);
            byOrder.set(id, [...(byOrder.get(id) ?? []), r]);
        }
        for (const [id, rows] of Array.from(byOrder.entries())) {
            const h = foldHandoff(id, rows);
            if (h) out.set(id, h);
        }
    }
    return out;
}

/** Заказы, у которых в периоде был шаг передачи (для премии и отчёта). */
export async function handoffOrderIdsBetween(fromIso: string, toIso: string): Promise<number[]> {
    const { data, error } = await supabase
        .from('order_history_log')
        .select('retailcrm_order_id')
        .gte('occurred_at', fromIso)
        .lt('occurred_at', toIso)
        .eq('field', HANDOFF_FIELD);
    if (error) throw new Error(`история передач: ${error.message}`);
    return Array.from(new Set(((data ?? []) as any[]).map((r) => Number(r.retailcrm_order_id))));
}

export async function handoffForOrder(orderId: number): Promise<Handoff | null> {
    return (await loadHandoffs([orderId])).get(orderId) ?? null;
}

async function writeStep(orderId: number, prev: HandoffEvent | null, step: HandoffEvent, actor: { id?: number | null; bot?: string | null; name?: string | null }) {
    await insertOwnHistory(
        orderId,
        [{ field: HANDOFF_FIELD, oldValue: prev ? JSON.stringify(prev) : null, newValue: JSON.stringify(step) }],
        actor.id ?? null,
        actor.bot ?? null,
        actor.name ?? null,
    );
}

function stepOf(h: Handoff): HandoffEvent {
    return { code: h.state, name: STATE_NAMES[h.state] };
}

const STATE_NAMES: Record<HandoffState, string> = {
    handed: 'Передана в работу',
    accepted: 'Принята в работу',
    rejected: 'Отклонена',
    disputed: 'Отклонение оспорено',
};

async function cooldownDays(): Promise<number> {
    const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', 'client_dev_handoff_cooldown_days').maybeSingle();
    const n = Number((data as any)?.value);
    return Number.isFinite(n) && n >= 0 ? n : 30;
}

export type HandoffResult = { ok: true; handoff: Handoff; toManagerName: string } | { ok: false; reason: string };

/** Менеджер карточки клиента, если он работает и не менеджер развития. */
async function clientCardManager(clientId: number): Promise<number | null> {
    const { data: card } = await supabase.from('clients').select('manager_id').eq('id', clientId).maybeSingle();
    const id = Number(String((card as any)?.manager_id ?? '').replace(/[^0-9]/g, ''));
    if (!id) return null;
    if ((await getClientDevManagerIds()).has(id)) return null;
    const { data: m } = await supabase.from('managers').select('active').eq('id', id).maybeSingle();
    return m && (m as any).active !== false ? id : null;
}

export async function handOffOrder(params: {
    orderId: number;
    need: string;
    actor: Actor;
}): Promise<HandoffResult> {
    const devId = Number(params.actor.managerId);
    if (!devId || !(await getClientDevManagerIds({ fresh: true })).has(devId)) {
        return { ok: false, reason: 'Передать в работу может менеджер по развитию клиентов' };
    }
    const problem = needProblem(params.need);
    if (problem) return { ok: false, reason: problem };
    const need = params.need.trim();

    const { data: order } = await supabase
        .from('orders')
        .select('id, order_id, number, manager_id, customer_id, phone, email, items:raw_payload->items')
        .or(`order_id.eq.${params.orderId},id.eq.${params.orderId}`)
        .maybeSingle();
    if (!order) return { ok: false, reason: 'Заказ не найден' };
    const o = order as any;
    const orderId = Number(o.order_id ?? o.id);
    if (Number(o.manager_id) !== devId) return { ok: false, reason: 'Передать можно только свой заказ' };
    const items = Array.isArray(o.items) ? o.items : [];
    if (!items.length) {
        return { ok: false, reason: 'Сначала заполните заказ продукцией, которую назвал клиент' };
    }
    if (await handoffForOrder(orderId)) return { ok: false, reason: 'Этот заказ уже передан' };

    const clientId = o.customer_id ? Number(o.customer_id) : null;
    if (!clientId) return { ok: false, reason: 'В заказе не выбран клиент' };

    // Защита от накруток: одна переданная заявка на клиента за период дозвона.
    // Заказы клиента — по карточке; передачи — по истории этих заказов.
    const days = await cooldownDays();
    if (days > 0) {
        const since = new Date(Date.now() - days * 864e5).toISOString();
        const { data: siblings } = await supabase
            .from('orders')
            .select('order_id')
            .eq('customer_id', clientId)
            .gte('created_at', since)
            .neq('order_id', orderId)
            .limit(200);
        const recent = Array.from((await loadHandoffs(((siblings ?? []) as any[]).map((r) => Number(r.order_id)))).values())
            .find((h) => h.createdAt >= since && h.state !== 'rejected');
        if (recent) {
            return {
                ok: false,
                reason: `По этому клиенту уже передана заявка${recent.orderNumber ? ` №${recent.orderNumber}` : ''} за последние ${days} дн. — допишите потребность в неё.`,
            };
        }
    }

    // Кому — решает ОКК, а не менеджер развития (владелец 13.12.2026):
    // менеджер, за которым закреплён клиент; не работает или сам менеджер
    // развития — по общему правилу распределения.
    let toManagerId = await clientCardManager(clientId);
    if (!toManagerId) {
        try {
            toManagerId = (await assignManagerForNewOrder({ phone: o.phone, email: o.email })).managerId;
        } catch (e: any) {
            return { ok: false, reason: String(e?.message ?? e) };
        }
    }

    const { data: target } = await supabase.from('managers').select('id, first_name, last_name, active').eq('id', toManagerId).maybeSingle();
    if (!target || (target as any).active === false) return { ok: false, reason: 'Менеджер клиента не работает — сообщите РОПу' };
    const toName = [(target as any).last_name, (target as any).first_name].filter(Boolean).join(' ') || `Менеджер ${toManagerId}`;

    const edit = await editOrder(orderId, {
        managerId: toManagerId,
        actorId: devId,
        actorName: params.actor.name,
        managerComment: `Разбуженный клиент развития. Потребность: ${need}`,
    });
    if (!edit.ok) return { ok: false, reason: edit.reason };

    const step: HandoffEvent = {
        code: 'handed',
        name: `Передана в работу: ${toName}. Потребность: ${need}`,
        woken_by: devId,
        to: Number(toManagerId),
        need,
        client_id: clientId,
        order_number: o.number ?? null,
    };
    try {
        await writeStep(orderId, null, step, { id: devId });
    } catch (e: any) {
        return { ok: false, reason: `Заказ передан, но отметка не записалась: ${e.message}` };
    }

    const handoff = await handoffForOrder(orderId);
    if (!handoff) return { ok: false, reason: 'Заказ передан, но отметка не читается — сообщите РОПу' };
    return { ok: true, handoff, toManagerName: toName };
}

export async function decideHandoff(params: {
    orderId: number;
    accept: boolean;
    reason?: string | null;
    actor: Actor;
}): Promise<{ ok: true; handoff: Handoff } | { ok: false; reason: string }> {
    const h = await handoffForOrder(params.orderId);
    if (!h) return { ok: false, reason: 'Заказ не передавался менеджером развития' };
    const boss = params.actor.role === 'admin' || params.actor.role === 'rop';
    if (!boss && Number(params.actor.managerId) !== h.toManagerId) {
        return { ok: false, reason: 'Решение по заявке принимает менеджер, которому её передали' };
    }
    if (h.state !== 'handed') return { ok: false, reason: 'Решение по заявке уже принято' };
    const why = String(params.reason ?? '').trim();
    if (!params.accept && why.length < 10) {
        return { ok: false, reason: 'Напишите, почему заявка пустая — одним предложением' };
    }
    const step: HandoffEvent = params.accept
        ? { code: 'accepted', name: STATE_NAMES.accepted }
        : { code: 'rejected', name: `Отклонена: ${why}`, reason: why };
    try {
        await writeStep(h.orderId, stepOf(h), step, { id: params.actor.managerId, name: params.actor.name });
    } catch (e: any) {
        return { ok: false, reason: e.message };
    }
    const next = await handoffForOrder(h.orderId);
    return next ? { ok: true, handoff: next } : { ok: false, reason: 'Решение записано, но не читается' };
}

/** Менеджер развития оспаривает отклонение — заявка уходит арбитру. */
export async function disputeHandoff(params: { orderId: number; note: string; actor: Actor }) {
    const h = await handoffForOrder(params.orderId);
    if (!h) return { ok: false as const, reason: 'Заказ не передавался менеджером развития' };
    if (Number(params.actor.managerId) !== h.wokenBy) return { ok: false as const, reason: 'Оспорить может тот, кто передал заявку' };
    if (h.state !== 'rejected') return { ok: false as const, reason: 'Оспорить можно только отклонённую заявку' };
    const note = params.note.trim();
    if (note.length < 10) return { ok: false as const, reason: 'Напишите, почему отклонение неверно' };
    try {
        await writeStep(h.orderId, stepOf(h), { code: 'disputed', name: `Отклонение оспорено: ${note}`, note }, { id: params.actor.managerId });
    } catch (e: any) {
        return { ok: false as const, reason: e.message };
    }
    const next = await handoffForOrder(h.orderId);
    return next ? { ok: true as const, handoff: next } : { ok: false as const, reason: 'Спор записан, но не читается' };
}

/** Итог разбора спора: арбитр (ИИ-РОП) или владелец/РОП руками. */
export async function settleDispute(params: {
    orderId: number;
    verdict: 'accepted' | 'rejected';
    reason: string;
    by: string;
    actorId?: number | null;
}): Promise<Handoff | null> {
    const h = await handoffForOrder(params.orderId);
    if (!h || h.state !== 'disputed') return h;
    const name = `${params.verdict === 'accepted' ? 'Спор решён: заявка засчитана' : 'Спор решён: отклонение верное'} (${params.by}): ${params.reason}`;
    await writeStep(
        h.orderId,
        stepOf(h),
        { code: params.verdict, name, verdict: params.verdict, reason: params.reason, by: params.by },
        params.by === 'ИИ-РОП' ? { bot: 'ИИ-РОП' } : { id: params.actorId ?? null, name: params.by },
    );
    return handoffForOrder(params.orderId);
}
