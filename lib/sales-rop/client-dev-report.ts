/**
 * Вечерний отчёт владельцу и РОПу: строка по менеджерам развития клиентов
 * (ТЗ 13.12.2026, п. 6). Сколько обзвонено, сколько ответили, сколько новых
 * сделок и на какую сумму. Деньги — главное: блок вводится ради выручки.
 *
 * Звонки — тот же срез дня, что у остальных строк отчёта (sales_rop_call_day).
 * Сделки — переданные заявки (client_dev_handoffs): переданы сегодня, приняты
 * менеджером ОП за месяц и сумма этих заказов.
 */
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import type { ClientDevReportRow } from '@/lib/sales-rop/format';

export type { ClientDevReportRow };

export async function loadClientDevReport(
    today: string,
    callsById: Map<string, any>,
    nameOf: (id: number) => string | undefined,
): Promise<ClientDevReportRow[]> {
    const ids = Array.from(await getClientDevManagerIds());
    if (ids.length === 0) return [];
    const monthStart = `${today.slice(0, 7)}-01`;

    const { data, error } = await supabase
        .from('client_dev_handoffs')
        .select('order_id, woken_by, state, created_at, decided_at, arbitrated_at, arbiter_verdict')
        .in('woken_by', ids)
        .gte('created_at', `${monthStart}T00:00:00+03:00`);
    if (error) throw new Error(`переданные заявки: ${error.message}`);
    const rows = (data ?? []) as any[];

    const accepted = rows.filter((h) => h.state === 'accepted');
    const orderIds = Array.from(new Set(accepted.map((h) => Number(h.order_id)).filter(Boolean)));
    const sumByOrder = new Map<number, number>();
    if (orderIds.length > 0) {
        const { data: ord } = await supabase.from('orders').select('order_id, totalsumm').in('order_id', orderIds);
        for (const o of (ord ?? []) as any[]) sumByOrder.set(Number(o.order_id), Number(o.totalsumm ?? 0) || 0);
    }

    // Дата по Москве: «сегодня» отчёта — московский день.
    const mskDay = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() + 3 * 3600_000).toISOString().slice(0, 10) : '');

    return ids.map((id) => {
        const call = callsById.get(String(id));
        const mine = rows.filter((h) => Number(h.woken_by) === id);
        const acc = mine.filter((h) => h.state === 'accepted');
        return {
            managerName: nameOf(id) || String(call?.manager_name ?? `менеджер ${id}`),
            calls: Number(call?.calls_total ?? 0),
            talks: Number(call?.talks ?? 0),
            handedToday: mine.filter((h) => mskDay(h.created_at) === today).length,
            acceptedMonth: acc.length,
            amountMonth: acc.reduce((s, h) => s + (sumByOrder.get(Number(h.order_id)) ?? 0), 0),
        };
    });
}
