/**
 * Роман собрал «Мой день» — Анна переделывает по этим заказам старые сводки.
 *
 * Владелец 15.12.2026: «Роман формирует Мой день девочкам, и по этим заказам
 * Анна переделывает заключение, каждый день, пока не переделает все старые».
 * Старая — сделанная по прежним правилам (`INSIGHT_RULES`) или её нет совсем.
 * Владелец 28.12.2026: «если заказ попал в мой день, то должна быть актуальная
 * сводка, если были новые события». Поэтому и тендеры, которые ночной пересчёт
 * пропускает (lib/insight-skip.ts): в дне с ними работают. Заказ 901036 стоял в
 * плане 28.12 со сводкой от 21.12. Заказы, которых в дне нет, ждут своего дня: сводка платная.
 */
import { supabase } from '@/utils/supabase';
import { runInsightAnalysisDetailed } from '@/lib/insight-agent';
import { isFreshInsight } from '@/lib/insight-source';
import { localToday } from '@/lib/sales-rop/local-day';
import { loadNow } from '@/lib/sales-rop/now';

/** Разом читает три заказа; заход крона — 5 минут, на разбор — до трёх с половиной. */
const PARALLEL = 3;
const TIME_BUDGET_MS = 210_000;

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

/** Заказы, в которых после `since` (своего у каждого) что-то произошло: правка, комментарий, звонок, письмо. */
async function withEventsSince(since: Map<number, string>, numbers: Map<string, number>): Promise<Set<number>> {
    const out = new Set<number>();
    const all = Array.from(since.keys());
    // По 20: у PostgREST потолок 1000 строк, а истории у заказа бывает много.
    for (let i = 0; i < all.length; i += 20) {
        const ids = all.slice(i, i + 20);
        const from = ids.map((id) => since.get(id)!).sort()[0];
        const own = Array.from(numbers.entries()).filter(([, id]) => ids.includes(id)).map(([number]) => number);
        const [history, calls, sent, letters] = await Promise.all([
            supabase.from('order_history_log').select('order_id:retailcrm_order_id, at:occurred_at').in('retailcrm_order_id', ids).gt('occurred_at', from).order('occurred_at', { ascending: false }).limit(1000),
            supabase.from('call_order_link').select('order_id, at:started_at').in('order_id', ids).gt('started_at', from).order('started_at', { ascending: false }).limit(1000),
            supabase.from('order_email_sends').select('order_id, at:created_at').in('order_id', ids).gt('created_at', from).order('created_at', { ascending: false }).limit(1000),
            supabase.from('incoming_emails').select('number:created_crm_order_number, at:received_at').in('created_crm_order_number', own).gt('received_at', from).order('received_at', { ascending: false }).limit(1000),
        ]);
        const error = history.error ?? calls.error ?? sent.error ?? letters.error;
        if (error) throw new Error(error.message);
        for (const e of [...(history.data ?? []), ...(calls.data ?? []), ...(sent.data ?? []), ...(letters.data ?? [])] as any[]) {
            const id = Number(e.order_id ?? numbers.get(String(e.number)));
            if (Date.parse(String(e.at)) > Date.parse(since.get(id) ?? '')) out.add(id);
        }
    }
    return out;
}

/**
 * Из этих заказов — те, кому сводку пора переделать: её нет, она по старым
 * правилам или сделана до сегодня, а после неё в заказе были события.
 * Сделанную сегодня не трогаем: сводка — раз в сутки (владелец 21.12.2026).
 * `sameDay` — перед звонком и письмом: событие после сегодняшней сводки тоже повод.
 * Событий нет — не пересчитываем никогда (владелец 28.12.2026: «не делать лишних пересчётов»).
 */
export async function pickStaleSummaries(orderIds: number[], now = new Date(), opts: { sameDay?: boolean } = {}): Promise<number[]> {
    const midnight = Date.parse(`${localToday(now)}T00:00:00+03:00`);
    const stale = new Set<number>();
    const older = new Map<number, string>();
    const numbers = new Map<string, number>();
    for (let i = 0; i < orderIds.length; i += 100) {
        const part = orderIds.slice(i, i + 100);
        const [orders, metrics] = await Promise.all([
            supabase.from('orders').select('order_id, number').in('order_id', part).is('crm_deleted_at', null),
            supabase.from('order_metrics').select('retailcrm_order_id, insights, computed_at').in('retailcrm_order_id', part),
        ]);
        // Без ответа базы все сводки выглядят старыми — это лишние деньги.
        if (orders.error || metrics.error) throw new Error((orders.error ?? metrics.error)!.message);
        const by = new Map(((metrics.data ?? []) as any[]).map((m) => [Number(m.retailcrm_order_id), m]));
        for (const o of (orders.data ?? []) as any[]) {
            const id = Number(o.order_id);
            const m = by.get(id);
            if (o.number) numbers.set(String(o.number), id);
            if (!m || !isFreshInsight(m.insights) || !m.computed_at) stale.add(id);
            else if (opts.sameDay || Date.parse(String(m.computed_at)) < midnight) older.set(id, String(m.computed_at));
        }
    }
    for (const id of Array.from(await withEventsSince(older, numbers))) stale.add(id);
    return orderIds.filter((id) => stale.has(id));
}

/** Сразу, а не следующей ночью: менеджер открывает «Мой день» утром. Не успели — доберёт следующий запуск. */
export async function refreshDaySummaries(now = new Date()): Promise<{ inDay: number; stale: number; updated: number; failed: number; left: number; managersFailed: number[] }> {
    const started = Date.now();
    const { ids, failed: managersFailed } = await loadDayOrderIds(now);
    const stale = await pickStaleSummaries(ids, now);
    const queue = [...stale];
    let updated = 0;
    let failed = 0;
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
        while (queue.length && Date.now() - started < TIME_BUDGET_MS) {
            const r = await runInsightAnalysisDetailed(queue.shift()!, { anyStatus: true });
            if (r.status === 'updated') updated += 1;
            else failed += 1;
        }
    }));
    return { inDay: ids.length, stale: stale.length, updated, failed, left: queue.length, managersFailed };
}
