/**
 * Итоги недели отдела продаж — для РопИИ на планёрке в ЦехУспехе.
 *
 * Андрей, 20.12.2026: на еженедельной планёрке (созвон в чате ЦехУспеха) РопИИ голосом
 * отчитывается по результатам недели. Голос и созвон живут в ЦехУспехе, а цифры — здесь,
 * поэтому ЦехУспех забирает их отсюда тем же ключом, что и заказы (x-api-key = TSEH_API_KEY).
 *
 * Состав согласован Андреем 21.12.2026: ТОЛЬКО ПО ОТДЕЛУ В ЦЕЛОМ, без разбивки по менеджерам;
 * плюс конверсия, число поступивших заявок и прогноз выполнения плана.
 *
 * Ничего нового не считаем — каждое число берём из уже действующего правила:
 *   • активность недели — недельный разбор бота-РОПа (load-review, прошлая ПОЛНАЯ неделя пн–вс),
 *     сложенный по отделу;
 *   • план/факт месяца — loadChiefShared (планы «Настройки мотивации → Планы», факт продаж);
 *   • прогноз — правило экрана «Мой день»: нынешний темп до конца месяца
 *     (факт / прошедшие рабочие дни × все рабочие дни);
 *   • заявки и конверсия — правило зарплаты (salary_incoming_counts: без тендеров-дублей,
 *     повторных заявок, «не наш товар», смет; конверсия = засчитанные сделки / входящие).
 * Только чтение.
 */
import { NextRequest, NextResponse } from 'next/server';
import { lastWeek, loadWeek } from '@/lib/sales-rop/load-review';
import { loadChiefShared, loadSettings } from '@/lib/sales-rop/service';
import { localToday } from '@/lib/sales-rop/local-day';
import { collectPeriodMetrics, incomingCountsRpc } from '@/lib/salary/metrics';
import { getConfigForPeriod } from '@/lib/salary/config';
import { ROP_NAME } from '@/lib/sales-rop/format';
import { loadMonthFacts } from '@/lib/salary/month-fact';
import { loadFunnelForecast, loadManagersReport } from '@/lib/sales-rop/planerka';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(req: NextRequest) {
    const key = process.env.TSEH_API_KEY;
    const given = req.headers.get('x-api-key');
    // Ключа нет в окружении — связь не настроена, и «пускаем всех» тут недопустимо.
    if (!key || !given || given !== key) {
        return NextResponse.json({ error: 'Доступ запрещён' }, { status: 401 });
    }

    const today = req.nextUrl.searchParams.get('date') || localToday();
    const from = req.nextUrl.searchParams.get('from');
    const to = req.nextUrl.searchParams.get('to');
    const period = from && to ? { from, to } : lastWeek(today);

    try {
        const d = new Date(`${today}T12:00:00`);
        const year = d.getFullYear();
        const month = d.getMonth() + 1;
        const weekEnd = new Date(`${period.to}T12:00:00`);
        weekEnd.setDate(weekEnd.getDate() + 1);
        const weekEndIso = weekEnd.toISOString().slice(0, 10);   // граница «до», не включая

        // Продажи недели: засчитанные заказы зарплаты, переданные в производство за неделю
        // (дата передачи), без НДС — тот же источник, что у графиков sales-graphs.
        const weekMonths = Array.from(new Set([period.from.slice(0, 7), period.to.slice(0, 7)]));
        const weekSales = Promise.all(weekMonths.map((m) => loadMonthFacts(+m.slice(0, 4), +m.slice(5, 7)).catch(() => null)))
            .then((facts) => {
                let deals = 0, salesNoVat = 0, ok = false;
                for (const f of facts) {
                    if (!f) continue;
                    ok = true;
                    for (const mg of Array.from(f.byManager.values())) {
                        for (const o of mg.orders) {
                            const day = String(o.enteredAt || '').slice(0, 10);
                            if (day < period.from || day > period.to) continue;
                            deals += 1;
                            salesNoVat += Number(o.revenueNoVat) || 0;
                        }
                    }
                }
                return ok ? { deals, salesNoVat: Math.round(salesNoVat) } : null;
            });

        // По каждому менеджеру (Андрей, 21.12.2026: разбор по людям, вместе с зарплатой).
        const managersP = loadManagersReport(today).then((r) => r.managers).catch(() => null);

        const [weeks, shared, monthMetrics, weekIncoming, weekSold] = await Promise.all([
            loadWeek(period.from, period.to),
            loadSettings().then((s) => loadChiefShared(today, s)).catch(() => null),
            collectPeriodMetrics(year, month).catch(() => null),
            getConfigForPeriod(year, month)
                .then((c) => incomingCountsRpc(period.from, weekEndIso, c, c.closing_status.code))
                .then((r) => (r.error ? null : ((r.data as { incoming: number }[]) ?? [])
                    .reduce((sum, x) => sum + (Number(x.incoming) || 0), 0)))
                .catch(() => null),
            weekSales,
        ]);

        const sum = (f: (m: (typeof weeks)[number]) => number) => weeks.reduce((s, m) => s + (f(m) || 0), 0);
        const issued = sum((m) => m.tasksIssued);
        const touched = sum((m) => m.tasksTouched);
        const week = {
            managers: weeks.length,
            managersAbsent: weeks.filter((m) => m.absent).length,
            tasksIssued: issued,
            tasksTouched: touched,
            tasksTouchedPct: issued > 0 ? Math.round((touched / issued) * 100) : null,
            tasksCommentOnly: sum((m) => m.tasksCommentOnly),
            tasksConfirmed: sum((m) => m.tasksConfirmed),
            tasksReplied: sum((m) => m.tasksReplied),
            tasksMoved: sum((m) => m.tasksMoved),
            calls: sum((m) => m.calls),
            callMinutes: sum((m) => m.callMinutes),
            emails: sum((m) => m.emails),
            productionCount: sum((m) => m.productionCount),
            productionAmount: Math.round(sum((m) => m.productionAmount)),
            incoming: weekIncoming,
            // Передано в производство за неделю всем отделом (а productionCount выше — только по задачам РОПа).
            deals: weekSold?.deals ?? null,
            salesNoVat: weekSold?.salesNoVat ?? null,
        };

        let monthOut: Record<string, number | null> | null = null;
        let funnelOut: Awaited<ReturnType<typeof loadFunnelForecast>> = null;
        if (shared) {
            const plan = Math.round(shared.departmentPlan);
            const fact = Math.round(shared.departmentFact);
            // Прогноз — по воронке: факт + заказы на оплате с исторической долей оплаты.
            const funnel = await loadFunnelForecast(today, fact).catch(() => null);
            const forecast = funnel ? funnel.forecast : null;
            funnelOut = funnel;
            monthOut = {
                plan,
                fact,
                factPct: plan > 0 ? Math.round((fact / plan) * 100) : null,
                forecast,
                forecastPct: plan > 0 && forecast != null ? Math.round((forecast / plan) * 100) : null,
                workdaysLeft: shared.workdaysLeft,
            };
        }
        if (monthMetrics) {
            const num = monthMetrics.managers.reduce((s, m) => s + (m.conversion?.numerator || 0), 0);
            const den = monthMetrics.managers.reduce((s, m) => s + (m.conversion?.denominator || 0), 0);
            monthOut = {
                ...(monthOut ?? {}),
                incoming: den,
                deals: num,
                conversionPct: den > 0 ? Math.round((num / den) * 1000) / 10 : null,
            };
        }

        // Имя РОПа — из ОКК (одно на всю систему): так он и представляется на планёрке в ЦУ.
        const managers = await managersP;
        return NextResponse.json({ rop: { name: ROP_NAME }, period, today, month: monthOut, funnel: funnelOut, week, managers });
    } catch (e: any) {
        console.error('[tseh/sales-week]', e?.message);
        return NextResponse.json({ error: 'Итоги недели не собрались' }, { status: 500 });
    }
}
