/**
 * По каким статусам Анна сводку не делает.
 *
 * Владелец 15.12.2026: «не надо делать сводки по заказам в статусах Тендер и
 * Дубль на тендер» — разговоров по ним нет, а каждая сводка платная. Ранее
 * сделанная сводка остаётся в заказе; вышел заказ из тендера — Анна снова
 * читает его с первым звонком или письмом.
 *
 * Исключение (владелец 28.12.2026): тендер стоит в «Моём дне» и в нём были события
 * (lib/sales-rop/anna-day.ts) или его передали Василисе / Семёну (delegate.ts).
 *
 * Поправка без выкатки — настройка бота `insight_skip_statuses` (JSON-список кодов).
 */
import { supabase } from '@/utils/supabase';

export const DEFAULT_INSIGHT_SKIP_STATUSES: readonly string[] = ['tender', 'dubl-na-tender'];

export function parseSkipStatuses(value: unknown): Set<string> {
    try {
        const list = value ? JSON.parse(String(value)) : null;
        if (Array.isArray(list)) return new Set(list.map(String));
    } catch {
        // Битый JSON в настройке — работаем по умолчанию, а не падаем.
    }
    return new Set(DEFAULT_INSIGHT_SKIP_STATUSES);
}

export async function loadInsightSkipStatuses(): Promise<Set<string>> {
    const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', 'insight_skip_statuses').maybeSingle();
    return parseSkipStatuses((data as any)?.value);
}

/** Не делать сводку: заказ стоит в одном из этих статусов. */
export async function insightSkippedByStatus(orderId: number): Promise<boolean> {
    const [skip, { data }] = await Promise.all([
        loadInsightSkipStatuses(),
        supabase.from('orders').select('status').eq('order_id', orderId).maybeSingle(),
    ]);
    return skip.has(String((data as any)?.status ?? ''));
}
