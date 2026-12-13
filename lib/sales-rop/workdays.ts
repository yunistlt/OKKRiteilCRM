import { supabase } from '@/utils/supabase';

/**
 * Рабочий ли день для плана «Мой день».
 *
 * Владелец 13.12.2026: в выходные и праздники план дня не формируется —
 * ни утренний, ни перенос несделанного. До этого перенос срабатывал при первом
 * открытии «Мой день» в любой день, и в субботу-воскресенье у менеджеров
 * появлялись задачи «Перенесено с 11.12, не сделано».
 *
 * Выходные — суббота и воскресенье. Поправки по производственному календарю —
 * две настройки в sales_rop_settings, даты ГГГГ-ММ-ДД через запятую:
 *   - `non_working_days` — праздники и перенесённые выходные в будни;
 *   - `working_weekend_days` — рабочие субботы/воскресенья (перенос выходного).
 * Производственного календаря в системе нет, поэтому списки ведёт человек.
 */

export const NON_WORKING_DAYS_KEY = 'non_working_days';
export const WORKING_WEEKEND_DAYS_KEY = 'working_weekend_days';

export type WorkCalendar = {
    nonWorking: Set<string>;
    workingWeekends: Set<string>;
};

export function parseDateList(raw: unknown): Set<string> {
    return new Set(
        String(raw ?? '')
            .split(/[\s,;]+/)
            .map((s) => s.trim())
            .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)),
    );
}

/** date — ГГГГ-ММ-ДД. */
export function isWorkingDay(date: string, cal: WorkCalendar): boolean {
    const d = date.slice(0, 10);
    if (cal.nonWorking.has(d)) return false;
    if (cal.workingWeekends.has(d)) return true;
    const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
    return dow !== 0 && dow !== 6;
}

export async function loadWorkCalendar(): Promise<WorkCalendar> {
    const { data } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .in('key', [NON_WORKING_DAYS_KEY, WORKING_WEEKEND_DAYS_KEY]);
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), r.value]));
    return {
        nonWorking: parseDateList(map.get(NON_WORKING_DAYS_KEY)),
        workingWeekends: parseDateList(map.get(WORKING_WEEKEND_DAYS_KEY)),
    };
}
