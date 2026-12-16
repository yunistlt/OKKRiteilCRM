/**
 * Разговор с клиентом, сделанный мимо его карточки.
 *
 * 16.12.2026, «Сиблес»: номер в карточке не существовал, менеджер набрал новый
 * (с телефона, не из карточки), поговорил 79 секунд — а ОКК звонка у клиента не
 * видела: письмо по заявке не ушло, задача висела.
 *
 * Правило: звонок менеджера за последние дни, номер которого записан в карточке
 * клиента, привязывается к этому клиенту. Привязанный к другому клиенту или к
 * заказу не трогаем. Момента два:
 *   • менеджер сам работает с карточкой: добавил номер, записал итог, оставил
 *     заявку на письмо (`bindLooseCalls`);
 *   • разговор только что пришёл из Телфина, а клиент стоит в сегодняшнем плане
 *     менеджера (`bindFreshCallsToPlan`, зовёт `lib/calls/fresh-calls.ts`).
 *
 * Время привязки — время разговора, а не нажатия: по нему считается день.
 */
import { supabase } from '@/utils/supabase';
import { phoneKey } from '@/lib/own-crm/phones';

/** За сколько дней ищем звонок — столько же живёт заявка на письмо. */
const LOOSE_DAYS = 3;

type RawCall = {
    telphin_call_id: string;
    started_at: string;
    direction?: string | null;
    from_number?: string | null;
    to_number?: string | null;
};

const CALL_COLUMNS = 'telphin_call_id, started_at, direction, from_number, to_number';
const callKeyOf = (id: unknown) => String(id).toUpperCase();
const clientNumber = (c: RawCall) => String((c.direction === 'incoming' ? c.from_number : c.to_number) ?? '');

/** Звонок → клиент по номеру. Номер есть у двух клиентов — не угадываем. */
export function matchCallsToClients(calls: RawCall[], phones: Map<number, string[]>): Array<{ call: RawCall; clientId: number }> {
    const owner = new Map<string, Set<number>>();
    phones.forEach((list, clientId) => {
        for (const p of list) {
            const key = phoneKey(p);
            if (key.length === 10) owner.set(key, (owner.get(key) ?? new Set<number>()).add(clientId));
        }
    });
    const out: Array<{ call: RawCall; clientId: number }> = [];
    for (const call of calls) {
        const ids = owner.get(phoneKey(clientNumber(call)));
        if (ids?.size === 1) out.push({ call, clientId: Array.from(ids)[0] });
    }
    return out;
}

/** Телефоны карточек: компании, контактных лиц и из заказов клиента. */
async function phonesOfClients(clientIds: number[]): Promise<Map<number, string[]>> {
    const out = new Map<number, string[]>(clientIds.map((id) => [id, []]));
    const add = (id: unknown, list: unknown) => {
        const phones = out.get(Number(id));
        if (phones) for (const p of Array.isArray(list) ? list : [list]) if (p) phones.push(String(p));
    };
    const [{ data: clients }, { data: links }, { data: orders }] = await Promise.all([
        supabase.from('clients').select('id, phones').in('id', clientIds),
        supabase.from('client_contacts').select('client_id, contact_id').in('client_id', clientIds).limit(1000),
        supabase.from('orders').select('customer_id, phone').in('customer_id', clientIds).is('crm_deleted_at', null).limit(1000),
    ]);
    for (const c of (clients ?? []) as any[]) add(c.id, c.phones);
    for (const o of (orders ?? []) as any[]) add(o.customer_id, o.phone);
    const contactIds = Array.from(new Set(((links ?? []) as any[]).map((l) => Number(l.contact_id))));
    if (contactIds.length) {
        const { data: people } = await supabase.from('customers').select('id, phones').in('id', contactIds);
        const byId = new Map(((people ?? []) as any[]).map((p) => [Number(p.id), p.phones]));
        for (const l of (links ?? []) as any[]) add(l.client_id, byId.get(Number(l.contact_id)));
    }
    return out;
}

/** Убрать звонки, у которых уже есть клиент или заказ. */
async function onlyLoose(calls: RawCall[]): Promise<RawCall[]> {
    if (!calls.length) return [];
    const keys = calls.map((c) => callKeyOf(c.telphin_call_id));
    const both = [...keys, ...keys.map((k) => k.toLowerCase())];
    const [client, order] = await Promise.all([
        supabase.from('client_call_bindings').select('call_key').in('call_key', keys),
        supabase.from('call_order_matches').select('telphin_call_id').in('telphin_call_id', both).neq('match_type', 'ai_suggested'),
    ]);
    if (client.error) throw new Error(client.error.message);
    if (order.error) throw new Error(order.error.message);
    const taken = new Set([
        ...((client.data ?? []) as any[]).map((b) => callKeyOf(b.call_key)),
        ...((order.data ?? []) as any[]).map((m) => callKeyOf(m.telphin_call_id)),
    ]);
    return calls.filter((c) => !taken.has(callKeyOf(c.telphin_call_id)));
}

async function bind(pairs: Array<{ call: RawCall; clientId: number }>, managerId: number, by: string | null): Promise<number> {
    if (!pairs.length) return 0;
    const { error } = await supabase.from('client_call_bindings').upsert(
        pairs.map(({ call, clientId }) => ({
            call_key: callKeyOf(call.telphin_call_id),
            client_id: clientId,
            manager_id: managerId,
            phone: clientNumber(call),
            bound_by: by,
            bound_at: call.started_at,
        })),
        // Привязку, сделанную при наборе из карточки, не перетираем.
        { onConflict: 'call_key', ignoreDuplicates: true },
    );
    if (error) throw new Error(error.message);
    return pairs.length;
}

/**
 * Менеджер работает с карточкой — привязать его недавние звонки на номера этого
 * клиента. Сбой действие менеджера не роняет. Возвращает, сколько привязано.
 */
export async function bindLooseCalls(clientId: number, managerId: number | null, by: string | null): Promise<number> {
    if (!managerId) return 0;
    try {
        const { data: manager } = await supabase.from('managers').select('telphin_extension').eq('id', managerId).maybeSingle();
        const extension = String((manager as any)?.telphin_extension ?? '').trim();
        if (!extension) return 0;
        const [{ data: calls, error }, phones] = await Promise.all([
            supabase.from('raw_telphin_calls').select(CALL_COLUMNS)
                .eq('manager_extension', extension)
                .gte('started_at', new Date(Date.now() - LOOSE_DAYS * 864e5).toISOString())
                .order('started_at', { ascending: false })
                .limit(500),
            phonesOfClients([clientId]),
        ]);
        if (error) throw new Error(error.message);
        const mine = matchCallsToClients((calls ?? []) as RawCall[], phones).map((m) => m.call);
        return await bind((await onlyLoose(mine)).map((call) => ({ call, clientId })), managerId, by);
    } catch (e: any) {
        console.error('[client-loose-calls] звонки мимо карточки не привязались:', e?.message);
        return 0;
    }
}

/**
 * Только что пришедшие разговоры менеджера развития — к клиентам его
 * сегодняшнего плана. Возвращает ключи звонков, у которых клиент есть.
 * Нагрузка: в базу ходим, только пока есть свежий непривязанный разговор.
 */
export async function bindFreshCallsToPlan(calls: RawCall[], managerId: number, date: string): Promise<Set<string>> {
    const loose = await onlyLoose(calls);
    const looseKeys = new Set(loose.map((c) => callKeyOf(c.telphin_call_id)));
    const known = new Set(calls.map((c) => callKeyOf(c.telphin_call_id)).filter((k) => !looseKeys.has(k)));
    if (!loose.length) return known;

    const { data: tasks } = await supabase.from('sales_rop_task').select('client_card_id')
        .eq('manager_id', managerId).eq('plan_date', date).not('client_card_id', 'is', null);
    const cards = Array.from(new Set(((tasks ?? []) as any[]).map((t) => Number(t.client_card_id))));
    if (!cards.length) return known;

    const pairs = matchCallsToClients(loose, await phonesOfClients(cards));
    await bind(pairs, managerId, null);
    for (const p of pairs) known.add(callKeyOf(p.call.telphin_call_id));
    return known;
}
