/**
 * Сводка Анны по заказу — раз в сутки, ночью, по всем событиям дня сразу.
 *
 * Владелец 21.12.2026: «надо делать сводку один раз в сутки, лучше ночью, по
 * всем событиям сразу». До этого сводку переписывал каждый повод: пересчёт
 * оценки ОКК, распознанный звонок, письмо. За 15–18.12 вышло 1 636 вызовов
 * gpt-4.1 (22,93 $) на 614 пар «заказ × день» — в среднем 2,7 сводки на заказ в день.
 *
 * Как устроено теперь:
 *  — днём любое событие только ставит заказ в очередь `order_insight_refresh`;
 *    по заказу в очереди лежит одна работа (lib/system-jobs.ts), вторая не встаёт;
 *  — очередь разбирается ночью (крон в vercel.json, окно — ниже), сводка
 *    читает заказ целиком: все звонки и письма на момент запуска;
 *  — оценка ОКК (lib/okk-evaluator.ts) больше не зовёт модель за сводкой, а
 *    берёт последнюю сохранённую из order_metrics.
 */
import { supabase } from '@/utils/supabase';
import type { BusinessInsights } from '@/lib/insight-agent';

/**
 * Ночное окно разбора очереди, часы UTC: 00:00–04:55 = 03:00–07:55 МСК.
 * Начинается после ночной сверки (22:00–02:59 МСК), кончается до плана Романа
 * (rop-morning, 08:00 МСК). Должно совпадать с расписанием
 * /api/cron/system-jobs/order-insight-refresh в vercel.json — сверяет тест.
 * 60 заходов по 6 заказов = 360 сводок за ночь; заказов с событиями за день — 120–210.
 */
export const INSIGHT_NIGHT_HOURS_UTC = { from: 0, to: 4 } as const;

/**
 * Пересчёты оценки, за которыми нет нового события в заказе: ночная сверка
 * перебирает заказы по кругу. Им сводку не заказываем — нечего добавить.
 */
const SCORE_SOURCES_WITHOUT_EVENT: ReadonlySet<string> = new Set([
    'nightly_reconciliation',
    'nightly_plan_preview',
]);

/** Пересчёт оценки пришёл от события в заказе — заказ надо прочитать ночью. */
export function scoreSourceNeedsInsight(source: unknown): boolean {
    return !SCORE_SOURCES_WITHOUT_EVENT.has(String(source ?? ''));
}

/** Последняя сохранённая сводка по заказу. Модель не зовёт. */
export async function loadSavedInsights(orderId: number): Promise<BusinessInsights | null> {
    const { data, error } = await supabase
        .from('order_metrics')
        .select('insights')
        .eq('retailcrm_order_id', orderId)
        .maybeSingle();
    if (error) throw new Error(`сводка заказа #${orderId} не прочиталась: ${error.message}`);
    return ((data as any)?.insights as BusinessInsights | null) ?? null;
}
