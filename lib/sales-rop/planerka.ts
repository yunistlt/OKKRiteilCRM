/**
 * Роман на планёрке: разбор по каждому менеджеру и прогноз месяца по воронке.
 *
 * Андрей, 21.12.2026: «по каждому сотруднику делать анализ и отчитываться, искать
 * слабые стороны» — на общей планёрке называем всё, ВКЛЮЧАЯ зарплату (его решение).
 * И: «прогноз делать не математической линией, а по счетам и договорам на оплате» —
 * прогноз только по воронке, линию по темпу убрали.
 *
 * Своих формул здесь нет: план и факт — из общего контекста РОПа (loadChiefShared:
 * личный план salary_plan, факт из снимка зарплаты), конверсия и качество — движок ЗП
 * (collectPeriodMetrics), зарплата — период «Моей зарплаты» (loadPeriodView), работа
 * за неделю и рекомендация — разбор недели РОПа (loadWeek / recommend), сумма без НДС —
 * revenueNoVatForOrders движка ЗП.
 */
import { supabase } from '@/utils/supabase';
import { loadChiefShared, loadSettings } from '@/lib/sales-rop/service';
import { lastWeek, recommend, type ManagerWeek } from '@/lib/sales-rop/load-review';
import { collectPeriodMetrics, incomingCountsRpc } from '@/lib/salary/metrics';
import { getConfigForPeriod } from '@/lib/salary/config';
import { loadPeriodView } from '@/lib/salary/period-view';
import { revenueNoVatForOrders } from '@/lib/salary/month-fact';
import { loadStatusDirectory } from '@/lib/own-crm/status-code';

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

/** Сколько месяцев истории брать для доли «счёт на оплате → производство». */
const HISTORY_MONTHS = 6;

function monthStart(today: string) { return `${today.slice(0, 7)}-01`; }
function nextMonthStart(today: string) {
    const d = new Date(`${today.slice(0, 7)}-01T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    return d.toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string) {
    return Math.max(0, Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000));
}

/* ───────────────────────── по каждому менеджеру ───────────────────────── */

export type ManagerReport = {
    managerId: number;
    name: string;
    plan: number | null;
    fact: number;
    planPct: number | null;
    incoming: number | null;
    deals: number;
    conversionPct: number | null;
    qualityScore: number | null;
    scriptPct: number | null;
    fastContactPct: number | null;
    salary: { total: number; oklad: number; premia: number; convBonus: number; kQuality: number | null; kTeam: number | null } | null;
    week: {
        from: string; to: string; absent: boolean;
        tasksIssued: number; tasksTouchedPct: number | null; commentOnlyPct: number | null;
        confirmedPct: number | null; ordersMoved: number; calls: number; callMinutes: number; emails: number;
        verdict: string; reason: string;
    } | null;
};

export async function loadManagersReport(today: string): Promise<{ month: string; managers: ManagerReport[] }> {
    const year = +today.slice(0, 4), month = +today.slice(5, 7);
    const settings = await loadSettings();
    const [shared, metrics, view, config, { data: active }, { data: people }] = await Promise.all([
        loadChiefShared(today, settings),
        collectPeriodMetrics(year, month).catch(() => null),
        loadPeriodView(year, month, { includeEngineers: false }).catch(() => null),
        getConfigForPeriod(year, month),
        supabase.from('sales_rop_manager').select('manager_id').eq('is_active', true),
        supabase.from('managers').select('id, first_name, last_name'),
    ]);
    const incomingRes = await incomingCountsRpc(monthStart(today), nextMonthStart(today), config, config.closing_status.code)
        .then((r: any) => (r.error ? null : ((r.data as any[]) ?? []))).catch(() => null);

    const nameById = new Map(((people ?? []) as any[]).map((m) => [Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' ').trim()]));
    const weekById = new Map<number, ManagerWeek>(shared.week.rows.map((w) => [w.managerId, w]));
    const metricById = new Map((metrics?.managers ?? []).map((m) => [Number(m.managerId), m]));
    const salaryById = new Map(((view as any)?.rows ?? []).map((r: any) => [Number(r.manager_id), r]));
    const incomingById = new Map<number, number>();
    for (const r of incomingRes ?? []) {
        const id = Number(r.manager_id);
        if (Number.isFinite(id)) incomingById.set(id, (incomingById.get(id) ?? 0) + num(r.incoming));
    }

    const ids = new Set<number>(((active ?? []) as any[]).map((r) => Number(r.manager_id)));
    for (const id of Array.from(shared.personalPlans.keys())) ids.add(id);
    for (const id of Array.from(weekById.keys())) ids.add(id);

    const managers: ManagerReport[] = [];
    for (const id of Array.from(ids)) {
        const plan = shared.personalPlans.get(id) ?? null;
        const fact = Math.round(shared.personalFacts.get(id) ?? 0);
        const m = metricById.get(id);
        const s: any = salaryById.get(id);
        const w = weekById.get(id);
        const rec = w ? recommend(w) : null;
        managers.push({
            managerId: id,
            name: nameById.get(id) || w?.name || `#${id}`,
            plan: plan ? Math.round(plan) : null,
            fact,
            planPct: plan ? pct(fact, plan) : null,
            incoming: incomingById.has(id) ? incomingById.get(id)! : null,
            deals: m?.conversion?.numerator ?? m?.countedOrders?.length ?? 0,
            conversionPct: m?.conversion?.denominator ? Math.round(m.conversion.pct * 10) / 10 : null,
            qualityScore: m?.qualityAvgScore ?? null,
            scriptPct: m?.qualityScriptPct ?? null,
            fastContactPct: m?.fastContactShare ?? null,
            salary: s ? {
                total: Math.round(num(s.total)), oklad: Math.round(num(s.oklad)),
                premia: Math.round(num(s.premia_zayavki)), convBonus: Math.round(num(s.conv_bonus)),
                kQuality: s.k_quality == null ? null : num(s.k_quality), kTeam: s.k_team == null ? null : num(s.k_team),
            } : null,
            week: w ? {
                from: shared.week.from, to: shared.week.to, absent: w.absent,
                tasksIssued: w.tasksIssued, tasksTouchedPct: pct(w.tasksTouched, w.tasksIssued),
                commentOnlyPct: pct(w.tasksCommentOnly, w.tasksIssued), confirmedPct: pct(w.tasksConfirmed, w.tasksIssued),
                ordersMoved: w.tasksMoved, calls: w.calls, callMinutes: w.callMinutes, emails: w.emails,
                verdict: rec?.title ?? '', reason: rec?.reason ?? '',
            } : null,
        });
    }
    // Есть план или продажи — человек в отделе; пустые строки (уволенные без плана) не показываем.
    const shown = managers.filter((m) => m.plan || m.fact || m.week);
    shown.sort((a, b) => (b.planPct ?? -1) - (a.planPct ?? -1) || b.fact - a.fact);
    return { month: today.slice(0, 7), managers: shown };
}

/* ───────────────────────── прогноз по воронке ───────────────────────── */

export type FunnelForecast = {
    fact: number;
    forecast: number;
    expected: number;
    daysLeft: number;
    stages: Array<{ stage: string; count: number; sumNoVat: number; expectedNoVat: number }>;
    history: { orders: number; reachedPct: number; within7Pct: number; within14Pct: number; within30Pct: number; medianDays: number | null; months: number };
    stale: { count: number; sumNoVat: number; days: number };
};

/** Коды статуса из истории: в журнале бывает и «prepayed», и {"code":"prepayed",...}. */
function codeOf(v: unknown): string {
    const s = String(v ?? '');
    const m = s.match(/"code":"([^"]+)"/);
    return m ? m[1] : s;
}

/**
 * Прогноз месяца = уже продано (факт отдела без НДС) + заказы на этапе «На оплате»,
 * каждый с вероятностью дойти до производства до конца месяца. Вероятность — из
 * истории ОКК: среди заказов, входивших в этап оплаты за последние полгода, доля
 * дошедших до «Передано в производство» в пределах оставшихся дней, с учётом того,
 * сколько заказ уже висит на оплате (давно висящий оплачивается реже).
 */
export async function loadFunnelForecast(today: string, fact: number): Promise<FunnelForecast | null> {
    const config = await getConfigForPeriod(+today.slice(0, 4), +today.slice(5, 7));
    const closing = config.closing_status.code;
    const dir = await loadStatusDirectory();
    const pay = dir.filter((r) => /оплат/i.test(r.groupName ?? ''));
    if (!pay.length) return null;
    const payCodes = new Set<string>();
    const stageByCode = new Map<string, string>();
    for (const r of pay) {
        for (const c of [r.code, r.externalCode]) if (c) { payCodes.add(c); stageByCode.set(c, r.name); }
    }

    // История: вход в оплату и вход в производство.
    const since = new Date(`${today}T12:00:00Z`);
    since.setUTCMonth(since.getUTCMonth() - HISTORY_MONTHS);
    const hist: Array<{ oid: number; t: string; c: string }> = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from('order_history_log')
            .select('retailcrm_order_id, occurred_at, new_value')
            .eq('field', 'status').gte('occurred_at', since.toISOString())
            .order('id', { ascending: true }).range(from, from + 999);
        if (error) break;
        for (const r of (data ?? []) as any[]) hist.push({ oid: Number(r.retailcrm_order_id), t: String(r.occurred_at), c: codeOf(r.new_value) });
        if (!data || data.length < 1000) break;
    }
    const enterPay = new Map<number, number>(), enterProd = new Map<number, number>();
    for (const h of hist) {
        const ts = Date.parse(h.t);
        if (payCodes.has(h.c) && !(enterPay.get(h.oid)! <= ts)) enterPay.set(h.oid, ts);
        if (h.c === closing && !(enterProd.get(h.oid)! <= ts)) enterProd.set(h.oid, ts);
    }
    // Брать только тех, у кого с момента входа в оплату прошло ≥ 30 дней — иначе исход ещё неизвестен.
    const cutoff = Date.parse(`${today}T12:00:00Z`) - 30 * 86400000;
    const delays: Array<number | null> = [];
    enterPay.forEach((tp, oid) => {
        if (tp > cutoff) return;
        const tz = enterProd.get(oid);
        delays.push(tz != null && tz >= tp ? (tz - tp) / 86400000 : null);
    });
    const n = delays.length;
    const reached = delays.filter((d) => d != null) as number[];
    const within = (d: number) => reached.filter((x) => x <= d).length;
    const sorted = [...reached].sort((a, b) => a - b);
    /** Вероятность дойти до производства за следующие D дней, если заказ уже висит age дней. */
    const prob = (age: number, D: number) => {
        const alive = delays.filter((d) => d == null || d > age).length;
        if (!alive) return 0;
        return delays.filter((d) => d != null && d > age && d <= age + D).length / alive;
    };

    // Что стоит на оплате сейчас и сколько дней.
    const { data: now } = await supabase.from('orders')
        .select('order_id, status, status_since')
        .in('status', Array.from(payCodes)).is('crm_deleted_at', null).limit(5000);
    const rows = (now ?? []) as any[];
    const nextMonth = nextMonthStart(today);
    const daysLeft = daysBetween(today, nextMonth);
    const STALE_DAYS = 30;

    const byStage = new Map<string, { count: number; sumNoVat: number; expectedNoVat: number }>();
    let staleCount = 0, staleSum = 0, expected = 0;
    const asOf = new Date(`${today}T12:00:00Z`);
    // Сумма без НДС по каждому заказу — движком ЗП (по одному, их единицы-десятки).
    const sums = await Promise.all(rows.map((r) => revenueNoVatForOrders([Number(r.order_id)], asOf).catch(() => 0)));
    rows.forEach((r, i) => {
        const stage = stageByCode.get(String(r.status)) ?? String(r.status);
        const sinceDay = r.status_since ? String(r.status_since).slice(0, 10) : today;
        const age = daysBetween(sinceDay, today);
        const p = prob(age, daysLeft);
        const s = sums[i] || 0;
        const cur = byStage.get(stage) ?? { count: 0, sumNoVat: 0, expectedNoVat: 0 };
        cur.count += 1; cur.sumNoVat += s; cur.expectedNoVat += s * p;
        byStage.set(stage, cur);
        expected += s * p;
        if (age > STALE_DAYS) { staleCount += 1; staleSum += s; }
    });

    return {
        fact: Math.round(fact),
        forecast: Math.round(fact + expected),
        expected: Math.round(expected),
        daysLeft,
        stages: Array.from(byStage.entries()).map(([stage, v]) => ({
            stage, count: v.count, sumNoVat: Math.round(v.sumNoVat), expectedNoVat: Math.round(v.expectedNoVat),
        })),
        history: {
            orders: n,
            reachedPct: pct(reached.length, n) ?? 0,
            within7Pct: pct(within(7), n) ?? 0,
            within14Pct: pct(within(14), n) ?? 0,
            within30Pct: pct(within(30), n) ?? 0,
            medianDays: sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10 : null,
            months: HISTORY_MONTHS,
        },
        stale: { count: staleCount, sumNoVat: Math.round(staleSum), days: STALE_DAYS },
    };
}

export { lastWeek };
