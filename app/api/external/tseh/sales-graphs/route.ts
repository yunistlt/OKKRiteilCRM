/**
 * Графики статистик отдела продаж — РопИИ показывает их экраном на планёрке в ЦехУспехе.
 *
 * Андрей, 21.12.2026: «нужна демонстрация экрана, чтобы те цифры, которые он называет, были
 * видны на графиках; графики — по методологии Альянс Стратега». Методология (база «Штаб»,
 * Академия «Стратег»): статистика — ряд одинаково снятых чисел, обычно за неделю, против
 * того же за прошлые недели; смотрят на сглаженную линию — она должна идти вверх; ровная
 * линия — тоже симптом; рядом — норма (задание в цифре на период).
 *
 * Поэтому каждая статистика — 13 полных недель (пн–вс) по отделу в целом + тренд и вывод по нему.
 * Числа — по тем же правилам, что итоги недели (../sales-week):
 *   • продажи и сделки — засчитанные заказы расчёта зарплаты (salary_calc → countedOrders,
 *     по дате передачи в производство), выручка без НДС;
 *   • заявки — правило зарплаты (incomingCountsRpc);
 *   • конверсия недели — сделки недели / заявки недели;
 *   • норма продаж на неделю — план отдела месяца × доля рабочих дней недели в этом месяце;
 *   • прогноз — правило «Моего дня»: факт / прошедшие рабочие дни × все рабочие дни.
 * Только чтение.
 */
import { NextRequest, NextResponse } from 'next/server';
import { lastWeek } from '@/lib/sales-rop/load-review';
import { loadMonthPlan, loadSettings } from '@/lib/sales-rop/service';
import { localToday } from '@/lib/sales-rop/local-day';
import { workdays } from '@/lib/analytics/my-day';
import { loadMonthFacts } from '@/lib/salary/month-fact';
import { loadFunnelForecast } from '@/lib/sales-rop/planerka';
import { incomingCountsRpc } from '@/lib/salary/metrics';
import { getConfigForPeriod } from '@/lib/salary/config';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const WEEKS = 13; // квартал недельных точек — видна тенденция, а не случайность одной недели

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => {
    const d = new Date(`${s}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return iso(d);
};
const isWorkday = (s: string) => {
    const w = new Date(`${s}T00:00:00.000Z`).getUTCDay();
    return w !== 0 && w !== 6;
};
const ym = (s: string) => s.slice(0, 7);

/** Тренд по методике: сглаженная линия (наклон прямой по точкам) и вывод «растёт / стоит / падает». */
function trend(values: Array<number | null>) {
    const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
    if (pts.length < 3) return null;
    const n = pts.length;
    const mx = pts.reduce((s, p) => s + p[0], 0) / n;
    const my = pts.reduce((s, p) => s + p[1], 0) / n;
    const sxx = pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
    const slope = sxx > 0 ? pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / sxx : 0;
    const from = my + slope * (0 - mx);
    const to = my + slope * (values.length - 1 - mx);
    // Изменение за неделю относительно среднего уровня: меньше 1% — линия по сути ровная.
    const perWeekPct = my !== 0 ? (slope / Math.abs(my)) * 100 : 0;
    const verdict = perWeekPct >= 1 ? 'растёт' : perWeekPct <= -1 ? 'падает' : 'стоит';
    return { from: Math.round(from * 10) / 10, to: Math.round(to * 10) / 10, perWeekPct: Math.round(perWeekPct * 10) / 10, verdict };
}

export async function GET(req: NextRequest) {
    const key = process.env.TSEH_API_KEY;
    const given = req.headers.get('x-api-key');
    if (!key || !given || given !== key) {
        return NextResponse.json({ error: 'Доступ запрещён' }, { status: 401 });
    }

    const today = req.nextUrl.searchParams.get('date') || localToday();
    const last = lastWeek(today);
    const weeks = Array.from({ length: WEEKS }, (_, i) => {
        const from = addDays(last.from, -7 * (WEEKS - 1 - i));
        return { from, to: addDays(from, 6) };
    });
    const first = weeks[0].from;

    // Месяцы, которые задевают недели, и текущий месяц (для прогноза).
    const months = Array.from(new Set([...weeks.flatMap((w) => [ym(w.from), ym(w.to)]), ym(today)])).sort();

    try {
        const settings = await loadSettings();
        const [factsByMonth, plansByMonth, incoming] = await Promise.all([
            Promise.all(months.map((m) => loadMonthFacts(+m.slice(0, 4), +m.slice(5, 7)).catch(() => null))),
            Promise.all(months.map((m) => loadMonthPlan(`${m}-01`, settings.monthPlan).catch(() => 0))),
            Promise.all(weeks.map((w) => {
                const mid = addDays(w.from, 3);
                return getConfigForPeriod(+mid.slice(0, 4), +mid.slice(5, 7))
                    .then((c) => incomingCountsRpc(w.from, addDays(w.to, 1), c, c.closing_status.code))
                    .then((r) => (r.error ? null : ((r.data as { incoming: number }[]) ?? [])
                        .reduce((s, x) => s + (Number(x.incoming) || 0), 0)))
                    .catch(() => null);
            })),
        ]);

        // Продажи по дням (дата передачи в производство) из засчитанных заказов зарплаты.
        const byDay = new Map<string, { sum: number; deals: number }>();
        factsByMonth.forEach((f) => {
            if (!f) return;
            for (const m of Array.from(f.byManager.values())) {
                for (const o of m.orders) {
                    const day = String(o.enteredAt || '').slice(0, 10);
                    if (!day) continue;
                    const cur = byDay.get(day) ?? { sum: 0, deals: 0 };
                    cur.sum += Number(o.revenueNoVat) || 0;
                    cur.deals += 1;
                    byDay.set(day, cur);
                }
            }
        });
        const planOf = new Map(months.map((m, i) => [m, Number(plansByMonth[i]) || 0]));
        const workdaysIn = (m: string) => {
            let n = 0;
            const last = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
            for (let d = 1; d <= last; d += 1) if (isWorkday(`${m}-${String(d).padStart(2, '0')}`)) n += 1;
            return n;
        };
        const wdCache = new Map<string, number>();
        const wd = (m: string) => wdCache.get(m) ?? (wdCache.set(m, workdaysIn(m)), wdCache.get(m)!);

        const sales: number[] = [];
        const deals: number[] = [];
        const norm: number[] = [];
        for (const w of weeks) {
            let s = 0, d = 0, nrm = 0;
            for (let i = 0; i < 7; i += 1) {
                const day = addDays(w.from, i);
                const v = byDay.get(day);
                if (v) { s += v.sum; d += v.deals; }
                if (isWorkday(day)) {
                    const m = ym(day);
                    nrm += (planOf.get(m) || 0) / Math.max(1, wd(m));
                }
            }
            sales.push(Math.round(s));
            deals.push(d);
            norm.push(Math.round(nrm));
        }
        const conversion = weeks.map((_, i) => {
            const inc = incoming[i];
            return inc && inc > 0 ? Math.round((deals[i] / inc) * 1000) / 10 : null;
        });

        // Текущий месяц: накопленный факт по рабочим дням, план и прогноз (правило «Моего дня»).
        const cm = ym(today);
        const plan = planOf.get(cm) || 0;
        const { total, passed } = workdays(new Date(`${today}T12:00:00`));
        const cumulative: Array<{ day: string; fact: number }> = [];
        let acc = 0;
        const lastDay = new Date(Date.UTC(+cm.slice(0, 4), +cm.slice(5, 7), 0)).getUTCDate();
        for (let d = 1; d <= lastDay; d += 1) {
            const day = `${cm}-${String(d).padStart(2, '0')}`;
            if (day > today) break;
            acc += byDay.get(day)?.sum || 0;
            cumulative.push({ day, fact: Math.round(acc) });
        }
        const fact = Math.round(acc);
        // Прогноз — только по воронке (Андрей, 21.12.2026): факт + заказы на оплате с долей,
        // которая по истории доходит до производства за оставшиеся дни. Линию по темпу убрали.
        const funnel = await loadFunnelForecast(today, fact).catch(() => null);
        const forecast = funnel ? funnel.forecast : null;

        const labels = weeks.map((w) => w.from);
        return NextResponse.json({
            today,
            weeks: weeks.map((w) => ({ from: w.from, to: w.to })),
            stats: [
                { code: 'sales', title: 'Продажи отдела за неделю, ₽ без НДС', unit: '₽', values: sales, norm, trend: trend(sales) },
                { code: 'incoming', title: 'Поступившие заявки за неделю', unit: 'шт', values: incoming, norm: null, trend: trend(incoming) },
                { code: 'deals', title: 'Засчитанные сделки за неделю', unit: 'шт', values: deals, norm: null, trend: trend(deals) },
                { code: 'conversion', title: 'Конверсия недели: сделки ÷ заявки, %', unit: '%', values: conversion, norm: null, trend: trend(conversion) },
            ],
            month: {
                month: cm,
                plan: Math.round(plan),
                fact,
                forecast,
                forecastPct: plan > 0 && forecast != null ? Math.round((forecast / plan) * 100) : null,
                forecastBasis: 'funnel',
                workdaysTotal: total,
                workdaysPassed: passed,
                cumulative,
            },
            labels,
            from: first,
        });
    } catch (e: any) {
        console.error('[tseh/sales-graphs]', e?.message);
        return NextResponse.json({ error: 'Графики не собрались' }, { status: 500 });
    }
}
