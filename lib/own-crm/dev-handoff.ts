/**
 * «Передать в работу»: менеджер по развитию клиентов отдаёт разбуженного
 * клиента менеджеру ОП (решение владельца 13.12.2026 — сделку до оплаты он не
 * ведёт).
 *
 * Как устроено:
 *   1. Менеджер развития заводит заказ на клиента и заполняет его продукцией,
 *      которую клиент назвал (конкретная потребность — товар или категория).
 *   2. «Передать в работу»: заказ уходит менеджеру ОП — тому, кого выбрали, или
 *      по общему правилу распределения (менеджеров развития там нет).
 *      Строка client_dev_handoffs — атрибуция: кто разбудил, кому отдал.
 *   3. Менеджер ОП принимает заявку или отклоняет её как пустую (с причиной).
 *   4. Отклонение можно оспорить — его разбирает ИИ-РОП (lib/own-crm/dev-handoff-arbiter.ts).
 *
 * Деньги за это считает зарплата (блоки dev_handoff_bonus и dev_handoff_sale_bonus)
 * по этой же таблице. Клиентам и сотрудникам ничего не отправляется.
 */
import { supabase } from '@/utils/supabase';
import { editOrder } from './edit-order';
import { assignManagerForNewOrder } from './assign-manager';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';

export type HandoffState = 'handed' | 'accepted' | 'rejected' | 'disputed';

export type Handoff = {
    id: number;
    orderId: number;
    orderNumber: string | null;
    clientKey: string;
    wokenBy: number;
    toManagerId: number;
    need: string | null;
    state: HandoffState;
    createdAt: string;
    decidedAt: string | null;
    rejectReason: string | null;
    disputeNote: string | null;
    arbiterVerdict: 'accepted' | 'rejected' | null;
    arbiterReason: string | null;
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

function mapRow(r: any): Handoff {
    return {
        id: Number(r.id),
        orderId: Number(r.order_id),
        orderNumber: r.order_number ?? null,
        clientKey: String(r.client_key),
        wokenBy: Number(r.woken_by),
        toManagerId: Number(r.to_manager_id),
        need: r.need ?? null,
        state: r.state,
        createdAt: r.created_at,
        decidedAt: r.decided_at ?? null,
        rejectReason: r.reject_reason ?? null,
        disputeNote: r.dispute_note ?? null,
        arbiterVerdict: r.arbiter_verdict ?? null,
        arbiterReason: r.arbiter_reason ?? null,
    };
}

export async function handoffForOrder(orderId: number): Promise<Handoff | null> {
    const { data } = await supabase.from('client_dev_handoffs').select('*').eq('order_id', orderId).maybeSingle();
    return data ? mapRow(data) : null;
}

/** Ключ клиента — как в снимке отношений: ИНН карточки либо «cust:<id>». */
async function clientKeyOf(customerId: number | null): Promise<{ key: string | null; cardId: number | null }> {
    if (!customerId) return { key: null, cardId: null };
    const { data } = await supabase.from('clients').select('id, inn').eq('id', customerId).maybeSingle();
    if (!data) return { key: `cust:${customerId}`, cardId: customerId };
    const inn = String((data as any).inn ?? '').trim();
    return { key: inn || `cust:${customerId}`, cardId: customerId };
}

async function cooldownDays(): Promise<number> {
    const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', 'client_dev_handoff_cooldown_days').maybeSingle();
    const n = Number((data as any)?.value);
    return Number.isFinite(n) && n >= 0 ? n : 30;
}

export type HandoffResult = { ok: true; handoff: Handoff; toManagerName: string } | { ok: false; reason: string };

export async function handOffOrder(params: {
    orderId: number;
    need: string;
    toManagerId?: number | null;
    actor: Actor;
}): Promise<HandoffResult> {
    const devId = Number(params.actor.managerId);
    if (!devId || !(await getClientDevManagerIds({ fresh: true })).has(devId)) {
        return { ok: false, reason: 'Передать в работу может менеджер по развитию клиентов' };
    }
    const problem = needProblem(params.need);
    if (problem) return { ok: false, reason: problem };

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

    const { key: clientKey, cardId } = await clientKeyOf(o.customer_id ? Number(o.customer_id) : null);
    if (!clientKey) return { ok: false, reason: 'В заказе не выбран клиент' };

    // Защита от накруток: одна переданная заявка на клиента за период дозвона.
    const days = await cooldownDays();
    if (days > 0) {
        const since = new Date(Date.now() - days * 864e5).toISOString();
        const { data: recent } = await supabase
            .from('client_dev_handoffs')
            .select('id, order_number')
            .eq('client_key', clientKey)
            .in('state', ['handed', 'accepted', 'disputed'])
            .gte('created_at', since)
            .limit(1);
        if ((recent ?? []).length) {
            return {
                ok: false,
                reason: `По этому клиенту уже передана заявка${(recent as any[])[0].order_number ? ` №${(recent as any[])[0].order_number}` : ''} за последние ${days} дн. — допишите потребность в неё.`,
            };
        }
    }

    let toManagerId = params.toManagerId ? Number(params.toManagerId) : null;
    let reason = 'выбран менеджером развития';
    if (toManagerId) {
        if ((await getClientDevManagerIds()).has(toManagerId)) {
            return { ok: false, reason: 'Передавать нужно менеджеру ОП' };
        }
    } else {
        try {
            const a = await assignManagerForNewOrder({ phone: o.phone, email: o.email });
            toManagerId = a.managerId;
            reason = a.reason;
        } catch (e: any) {
            return { ok: false, reason: String(e?.message ?? e) };
        }
    }

    const { data: target } = await supabase.from('managers').select('id, first_name, last_name, active').eq('id', toManagerId).maybeSingle();
    if (!target || (target as any).active === false) return { ok: false, reason: 'Этот менеджер не работает — выберите другого' };
    const toName = [(target as any).last_name, (target as any).first_name].filter(Boolean).join(' ') || `Менеджер ${toManagerId}`;

    const edit = await editOrder(orderId, {
        managerId: toManagerId,
        actorId: devId,
        actorName: params.actor.name,
        managerComment: `Разбуженный клиент развития. Потребность: ${params.need.trim()}`,
    });
    if (!edit.ok) return { ok: false, reason: edit.reason };

    const { data: row, error } = await supabase
        .from('client_dev_handoffs')
        .insert({
            client_key: clientKey,
            client_id: cardId,
            order_id: orderId,
            order_number: o.number ?? null,
            woken_by: devId,
            to_manager_id: toManagerId,
            need: params.need.trim(),
            note: reason,
            state: 'handed',
            created_by: { name: params.actor.name, role: params.actor.role },
        })
        .select('*')
        .single();
    if (error) return { ok: false, reason: `Заказ передан, но отметка не записалась: ${error.message}` };

    await supabase.from('order_manager_transfers').insert({
        order_id: orderId,
        order_number: o.number ?? null,
        from_manager_id: devId,
        to_manager_id: toManagerId,
        reason: `Передан в работу менеджером развития. Потребность: ${params.need.trim()}`,
        actor: params.actor.name,
    });

    return { ok: true, handoff: mapRow(row), toManagerName: toName };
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
    const { data, error } = await supabase
        .from('client_dev_handoffs')
        .update({
            state: params.accept ? 'accepted' : 'rejected',
            decided_at: new Date().toISOString(),
            decided_by: { managerId: params.actor.managerId, name: params.actor.name, role: params.actor.role },
            reject_reason: params.accept ? null : why,
        })
        .eq('id', h.id)
        .eq('state', 'handed')
        .select('*')
        .single();
    if (error) return { ok: false, reason: error.message };
    return { ok: true, handoff: mapRow(data) };
}

/** Менеджер развития оспаривает отклонение — заявка уходит арбитру. */
export async function disputeHandoff(params: { orderId: number; note: string; actor: Actor }) {
    const h = await handoffForOrder(params.orderId);
    if (!h) return { ok: false as const, reason: 'Заказ не передавался менеджером развития' };
    if (Number(params.actor.managerId) !== h.wokenBy) return { ok: false as const, reason: 'Оспорить может тот, кто передал заявку' };
    if (h.state !== 'rejected') return { ok: false as const, reason: 'Оспорить можно только отклонённую заявку' };
    const note = params.note.trim();
    if (note.length < 10) return { ok: false as const, reason: 'Напишите, почему отклонение неверно' };
    const { data, error } = await supabase
        .from('client_dev_handoffs')
        .update({ state: 'disputed', disputed_at: new Date().toISOString(), dispute_note: note })
        .eq('id', h.id)
        .eq('state', 'rejected')
        .select('*')
        .single();
    if (error) return { ok: false as const, reason: error.message };
    return { ok: true as const, handoff: mapRow(data) };
}
