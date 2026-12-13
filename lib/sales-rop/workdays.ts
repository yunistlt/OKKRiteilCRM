import { supabase } from '@/utils/supabase';

/**
 * Рабочий ли день для плана «Мой день».
 *
 * Владелец 13.12.2026: в выходные и праздники план дня не формируется —
 * ни утренний, ни перенос несделанного. До этого перенос срабатывал при первом
 * открытии «Мой день» в любой день, и в субботу-воскресенье у менеджеров
 * появлялись задачи «Перенесено с 11.12, не сделано».
 *
 * Выходные — суббота и воскресенье. Праздники и перенесённые выходные —
 * настройка `non_working_days` в sales_rop_settings: даты ГГГГ-ММ-ДД через
 * запятую. Производственного календаря в системе нет, поэтому список ведёт
 * человек.
 */

export const NON_WORKING_DAYS_KEY = 'non_working_days';

export function parseNonWorkingDays(raw: unknown): Set<string> {
    return new Set(
        String(raw ?? '')
            .split(/[\s,;]+/)
            .map((s) => s.trim())
            .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)),
    );
}

/** date — ГГГГ-ММ-ДД. */
export function isWorkingDay(date: string, nonWorking: Set<string>): boolean {
    const dow = new Date(`${date.slice(0, 10)}T12:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) return false;
    return !nonWorking.has(date.slice(0, 10));
}

export async function loadNonWorkingDays(): Promise<Set<string>> {
    const { data } = await supabase
        .from('sales_rop_settings')
        .select('value')
        .eq('key', NON_WORKING_DAYS_KEY)
        .limit(1);
    return parseNonWorkingDays((data ?? [])[0]?.value);
}
