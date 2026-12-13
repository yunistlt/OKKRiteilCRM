/**
 * Доли новых заявок по результату менеджера (владелец 13.12.2026): «не поровну,
 * а больше тем, у кого больше конверсия и больше закрытых заявок в среднем за
 * последние 6 месяцев». Выбор Андрея — вес = конверсия × закрытых в месяц.
 *
 * Считается движком ЗП (одно правило выручки и конверсии), раз в месяц —
 * за 6 полных прошлых месяцев; итог с разбивкой лежит в sales_rop_settings
 * (lead_shares), чтобы каждое число раскладывалось до исходных.
 */
import { supabase } from '@/utils/supabase';
import { collectPeriodMetrics } from '@/lib/salary/metrics';

export const LEAD_SHARES_KEY = 'lead_shares';
const MONTHS = 6;

export type LeadShareRow = { closed: number; incoming: number; conversion: number; perMonth: number; weight: number };
export type LeadShares = { month: string; from: string; managers: Record<string, LeadShareRow> };

/** Вес менеджера: конверсия (доля) × закрытых сделок в месяц. */
export function leadWeight(closed: number, incoming: number, months = MONTHS): number {
    if (!(incoming > 0) || !(months > 0)) return 0;
    return (closed / incoming) * (closed / months);
}

/**
 * Кому следующая заявка: у кого меньше заявок за окно в расчёте на его вес.
 * Без истории (новенький) — средний вес пула; совсем слабым — не меньше
 * десятой части среднего, чтобы заявки шли и им.
 */
export function pickByShare(pool: number[], load: Record<number, number>, weights: Record<number, number>): number {
    const known = pool.map((id) => weights[id]).filter((w) => Number.isFinite(w) && w > 0);
    const avg = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
    const w = (id: number) => Math.max(Number.isFinite(weights[id]) && weights[id] > 0 ? weights[id] : avg, avg / 10);
    return pool.reduce((a, b) => (((load[a] ?? 0) + 1) / w(a) <= ((load[b] ?? 0) + 1) / w(b) ? a : b));
}

/** Последний полный месяц, ГГГГ-ММ. */
function lastFullMonth(now: Date): { y: number; m: number } {
    const msk = new Date(now.getTime() + 3 * 3600e3);
    const m = msk.getUTCMonth(); // 0-based: текущий − 1 → прошлый, 1-based
    return m === 0 ? { y: msk.getUTCFullYear() - 1, m: 12 } : { y: msk.getUTCFullYear(), m };
}
const ym = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}`;

export async function loadLeadShares(): Promise<LeadShares | null> {
    const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', LEAD_SHARES_KEY).maybeSingle();
    try {
        return (data as any)?.value ? (JSON.parse(String((data as any).value)) as LeadShares) : null;
    } catch {
        return null;
    }
}

export async function loadLeadWeights(): Promise<Record<number, number>> {
    const s = await loadLeadShares();
    const out: Record<number, number> = {};
    for (const [id, r] of Object.entries(s?.managers ?? {})) out[Number(id)] = Number(r.weight);
    return out;
}

/** Пересчитать доли, если прошлый полный месяц ещё не учтён. Раз в месяц. */
export async function ensureLeadShares(now = new Date()): Promise<LeadShares | null> {
    const end = lastFullMonth(now);
    const month = ym(end.y, end.m);
    const cur = await loadLeadShares();
    if (cur?.month === month) return cur;

    const acc = new Map<number, { closed: number; incoming: number }>();
    let from = month;
    for (let i = MONTHS - 1; i >= 0; i--) {
        let y = end.y;
        let m = end.m - i;
        while (m <= 0) { m += 12; y -= 1; }
        if (i === MONTHS - 1) from = ym(y, m);
        let pm: Awaited<ReturnType<typeof collectPeriodMetrics>> | null = null;
        for (let attempt = 0; attempt < 3 && !pm; attempt++) {
            pm = await collectPeriodMetrics(y, m).catch(() => null);
        }
        if (!pm) throw new Error(`доли заявок: метрики ${ym(y, m)} не посчитались`);
        for (const mm of pm.managers) {
            const a = acc.get(mm.managerId) ?? { closed: 0, incoming: 0 };
            a.closed += mm.conversion.numerator;
            a.incoming += mm.conversion.denominator;
            acc.set(mm.managerId, a);
        }
    }
    const managers: Record<string, LeadShareRow> = {};
    acc.forEach((a, id) => {
        managers[String(id)] = {
            closed: a.closed,
            incoming: a.incoming,
            conversion: a.incoming > 0 ? Math.round((a.closed / a.incoming) * 1000) / 10 : 0,
            perMonth: Math.round((a.closed / MONTHS) * 10) / 10,
            weight: Math.round(leadWeight(a.closed, a.incoming) * 1000) / 1000,
        };
    });
    const out: LeadShares = { month, from, managers };
    const { error } = await supabase.from('sales_rop_settings').upsert({ key: LEAD_SHARES_KEY, value: JSON.stringify(out) }, { onConflict: 'key' });
    if (error) throw new Error(`доли заявок не сохранились: ${error.message}`);
    return out;
}
