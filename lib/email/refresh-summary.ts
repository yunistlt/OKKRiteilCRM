/**
 * Пришло или ушло письмо по заказу — Анна перечитывает заказ.
 *
 * Раньше сводку обновлял только распознанный звонок: клиент отвечал письмом, а
 * сводка неделями говорила «не выходит на связь» (разбор фокуса 15.12.2026).
 * Только рабочие заказы: закрытым свежая сводка не нужна, а каждая стоит денег.
 * Пока заказ ждёт в очереди, второй раз его не ставим (enqueueOrderRefreshJob).
 */
import { supabase } from '@/utils/supabase';
import { loadInsightSkipStatuses } from '@/lib/insight-skip';
import { safeEnqueueOrderRefreshJob } from '@/lib/system-jobs';

export async function refreshSummariesForMail(orderNumbers: Array<string | null | undefined>, source: string): Promise<number> {
    const numbers = Array.from(new Set(orderNumbers.map((n) => String(n ?? '').trim()).filter(Boolean)));
    if (!numbers.length) return 0;
    try {
        const [{ data: orders, error }, { data: working, error: workingError }, skip] = await Promise.all([
            supabase.from('orders').select('order_id, status').in('number', numbers).is('crm_deleted_at', null),
            supabase.from('status_settings').select('code').eq('is_working', true),
            loadInsightSkipStatuses(),
        ]);
        if (error || workingError) throw new Error((error ?? workingError)!.message);
        const codes = new Set(((working ?? []) as any[]).map((r) => String(r.code)));
        const targets = ((orders ?? []) as any[]).filter((o) => codes.has(String(o.status)) && !skip.has(String(o.status)));
        for (const o of targets) {
            await safeEnqueueOrderRefreshJob({ jobType: 'order_insight_refresh', orderId: Number(o.order_id), source, priority: 35, windowSeconds: 600 });
        }
        return targets.length;
    } catch (e: any) {
        // Приём почты важнее сводки: не роняем его.
        console.warn('[mail-summary] сводка не поставлена в очередь:', e?.message || e);
        return 0;
    }
}
