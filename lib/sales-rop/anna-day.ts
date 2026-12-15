/**
 * Роман собрал «Мой день» — Анна переделывает по этим заказам старые сводки.
 *
 * Владелец 15.12.2026: «Роман формирует Мой день девочкам, и по этим заказам
 * Анна переделывает заключение, каждый день, пока не переделает все старые».
 * Старая — сделанная по прежним правилам (`INSIGHT_RULES`) или её нет совсем.
 * Свежую не трогаем: её обновит новый звонок или письмо. Тендеры не берём
 * (lib/insight-skip.ts). Заказы, которых в дне нет, ждут своего дня: сводка платная.
 */
import { supabase } from '@/utils/supabase';
import { loadInsightSkipStatuses } from '@/lib/insight-skip';
import { isFreshInsight } from '@/lib/insight-source';
import { loadNow } from '@/lib/sales-rop/now';
import { safeEnqueueOrderRefreshJob } from '@/lib/system-jobs';

/** Заказы «Моего дня» всех менеджеров плана. Ничего не пишет. */
export async function loadDayOrderIds(now = new Date()): Promise<{ ids: number[]; failed: number[] }> {
    const { data, error } = await supabase.from('manager_settings').select('id').eq('is_controlled', true);
    if (error) throw new Error(`менеджеры плана не загрузились: ${error.message}`);
    const ids = new Set<number>();
    const failed: number[] = [];
    // По одному: день менеджера — десяток запросов, разом по всем базу не грузим.
    for (const row of (data ?? []) as any[]) {
        const managerId = Number(row.id);
        try {
            const day = await loadNow({ managerId, preview: false, now, peek: true });
            for (const card of [...(day.current ? [day.current] : []), ...day.queue, ...day.done]) {
                if (Number(card.orderId) > 0) ids.add(Number(card.orderId));
            }
        } catch (e: any) {
            console.error(`[anna-day] день менеджера ${managerId} не собрался:`, e?.message || e);
            failed.push(managerId);
        }
    }
    return { ids: Array.from(ids), failed };
}

/** Из этих заказов — те, кому сводку пора переделать. */
export async function pickStaleSummaries(orderIds: number[]): Promise<number[]> {
    const skip = await loadInsightSkipStatuses();
    const stale: number[] = [];
    for (let i = 0; i < orderIds.length; i += 100) {
        const part = orderIds.slice(i, i + 100);
        const [orders, metrics] = await Promise.all([
            supabase.from('orders').select('order_id, status').in('order_id', part).is('crm_deleted_at', null),
            supabase.from('order_metrics').select('retailcrm_order_id, insights').in('retailcrm_order_id', part),
        ]);
        // Без ответа базы все сводки выглядят старыми — это лишние деньги.
        if (orders.error || metrics.error) throw new Error((orders.error ?? metrics.error)!.message);
        const fresh = new Set(((metrics.data ?? []) as any[]).filter((m) => isFreshInsight(m.insights)).map((m) => Number(m.retailcrm_order_id)));
        for (const o of (orders.data ?? []) as any[]) {
            const id = Number(o.order_id);
            if (!skip.has(String(o.status ?? '')) && !fresh.has(id)) stale.push(id);
        }
    }
    return stale;
}

export async function queueDaySummaries(now = new Date()): Promise<{ inDay: number; queued: number; failed: number[] }> {
    const { ids, failed } = await loadDayOrderIds(now);
    const stale = await pickStaleSummaries(ids);
    for (const orderId of stale) {
        await safeEnqueueOrderRefreshJob({ jobType: 'order_insight_refresh', orderId, source: 'my_day', priority: 30, windowSeconds: 3600 });
    }
    return { inDay: ids.length, queued: stale.length, failed };
}
