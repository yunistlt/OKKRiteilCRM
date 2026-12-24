/**
 * Ключевые заказы экрана «Эффективность»: заказы, звонки и письма — из нашей базы.
 *
 * До 24.12.2026 список спрашивали у RetailCRM: после отвязки там остались только
 * старые заказы, звонков по ним не было, а фильтр по сумме отвечал ошибкой.
 *
 * Нагрузка: звонки и письма берём за сегодня (их сотни) и раскладываем по
 * заказам, а не ищем все звонки каждого заказа.
 */
import { supabase } from '@/utils/supabase';
import { todayMsk } from '@/lib/client-contact';
import { whereCallIds } from '@/lib/call-order-link';
import { hasDialogue, priorityStatus } from '@/lib/okk/priority-status';

/** Сколько карточек отдаём за раз: свежие. Полное число — в `total`. */
export const PRIORITY_LIMIT = 500;
const PAGE = 1000;
const CHUNK = 300;

export type PriorityFilter = {
    /** Все коды выбранных статусов: свой и старый. */
    statusCodes: string[];
    control: 'all' | 'yes' | 'no';
    sumMin: number | null;
    sumMax: number | null;
};

type TodayCall = {
    telphin_call_id: string;
    started_at: string;
    duration_sec: number | null;
    recording_url: string | null;
    transcript: string | null;
    transcription_status: string | null;
};

/** Сегодняшние звонки по заказам, свежие сверху. */
async function callsByOrder(sinceIso: string): Promise<Map<number, TodayCall[]>> {
    const calls: TodayCall[] = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
            .from('raw_telphin_calls')
            .select('telphin_call_id, started_at, duration_sec, recording_url, transcript, transcription_status')
            .gte('started_at', sinceIso)
            .order('started_at', { ascending: false })
            .order('event_id', { ascending: false })
            .range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        calls.push(...((data ?? []) as TodayCall[]));
        if ((data ?? []).length < PAGE) break;
    }

    const ordersOf = new Map<string, Set<number>>();
    const ids = calls.map((c) => c.telphin_call_id);
    for (let i = 0; i < ids.length; i += CHUNK) {
        const { data, error } = await whereCallIds(
            supabase.from('call_order_link').select('order_id, telphin_call_id'),
            ids.slice(i, i + CHUNK),
        );
        if (error) throw new Error(error.message);
        for (const l of (data ?? []) as Array<{ order_id: number; telphin_call_id: string }>) {
            const key = String(l.telphin_call_id);
            ordersOf.set(key, (ordersOf.get(key) ?? new Set<number>()).add(Number(l.order_id)));
        }
    }

    const out = new Map<number, TodayCall[]>();
    for (const c of calls) {
        ordersOf.get(c.telphin_call_id)?.forEach((orderId) => {
            out.set(orderId, [...(out.get(orderId) ?? []), c]);
        });
    }
    return out;
}

/** Номера заказов, по которым сегодня ушло письмо: из карточки или из почты. */
async function emailedOrders(sinceIso: string): Promise<Set<string>> {
    const [sends, outgoing] = await Promise.all([
        supabase.from('order_email_sends').select('order_number').gte('created_at', sinceIso).limit(PAGE),
        supabase.from('outgoing_emails').select('order_number').gte('sent_at', sinceIso)
            .not('order_number', 'is', null).limit(PAGE),
    ]);
    if (sends.error) throw new Error(sends.error.message);
    if (outgoing.error) throw new Error(outgoing.error.message);
    return new Set([...(sends.data ?? []), ...(outgoing.data ?? [])].map((r: any) => String(r.order_number)));
}

export async function loadPriorityOrders(filter: PriorityFilter, now = new Date()) {
    const sinceIso = new Date(`${todayMsk(now)}T00:00:00+03:00`).toISOString();

    let query = supabase
        .from('orders')
        .select('order_id, number, status, manager_id, totalsumm, data_kontakta, items_text', { count: 'exact' })
        .is('crm_deleted_at', null);
    if (filter.statusCodes.length) query = query.in('status', filter.statusCodes);
    // Пустая отметка «Контроль» — это «нет»: у своих заказов её не заполняют.
    if (filter.control === 'yes') query = query.is('control', true);
    if (filter.control === 'no') query = query.not('control', 'is', true);
    if (filter.sumMin != null) query = query.gte('totalsumm', filter.sumMin);
    if (filter.sumMax != null) query = query.lte('totalsumm', filter.sumMax);

    const [found, calls, emailed] = await Promise.all([
        query.order('created_at', { ascending: false }).limit(PRIORITY_LIMIT),
        callsByOrder(sinceIso),
        emailedOrders(sinceIso),
    ]);
    if (found.error) throw new Error(found.error.message);
    const rows = (found.data ?? []) as any[];

    const managerIds = Array.from(new Set(rows.map((o) => o.manager_id).filter(Boolean)));
    const { data: managers } = managerIds.length
        ? await supabase.from('managers').select('id, first_name, last_name').in('id', managerIds)
        : { data: [] };
    const managerName = new Map(((managers ?? []) as any[]).map((m) => [
        Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' '),
    ]));

    const orders = rows.map((o) => {
        const today = calls.get(Number(o.order_id)) ?? [];
        const hasEmail = emailed.has(String(o.number));
        return {
            id: Number(o.order_id),
            number: String(o.number),
            totalSumm: Number(o.totalsumm ?? 0),
            managerId: o.manager_id,
            managerName: managerName.get(Number(o.manager_id)) || null,
            status: o.status as string,
            itemsText: (o.items_text as string | null) || null,
            today_stats: {
                call_count: today.length,
                has_dialogue: hasDialogue(today),
                has_email: hasEmail,
                status: priorityStatus({ calls: today, hasEmail, contactDate: o.data_kontakta, now }),
                calls: today.slice(0, 3),
            },
        };
    }).sort((a, b) => b.totalSumm - a.totalSumm);

    return { orders, total: found.count ?? orders.length };
}
