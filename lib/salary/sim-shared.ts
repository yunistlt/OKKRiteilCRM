// ============================================================================
// Общий слой для интерактивного симулятора ФОТ (клиент + сервер).
// Тянет только ЧИСТЫЙ compose() (без supabase) — поэтому безопасен в браузере.
// Сервер строит компактный срез метрик (SimManagerBase), клиент мгновенно
// масштабирует объём и пересчитывает ФОТ тем же движком при движении ползунков.
// ============================================================================
import { compose, type ComposeResult } from '@/lib/salary/blocks/compose';
import type { BlockComputeContext, BlockInstance } from '@/lib/salary/blocks/types';
import type { CountedOrder, ManagerMetrics, OrderType } from '@/lib/salary/metrics';

/** Компактный срез метрик менеджера за baseline-месяц — достаточно для масштабирования объёма. */
export interface SimManagerBase {
    id: number;
    name: string;
    share: number; // доля менеджера в выручке отдела (baseline)
    baseRevenue: number; // выручка без НДС за baseline-месяц
    baseOrders: number; // число засчитанных заказов
    countsByType: Record<OrderType, number>;
    countsByCategory: Record<string, number>;
    revenueByCategory: Record<string, number>;
    sameDayShare: number; // доля «в день обращения» (0..1)
    /**
     * Сколько заказов baseline-месяца были N-й покупкой клиента: номер покупки → доля
     * от всех заказов (0..1). Нужно, чтобы симулятор ФОТ не занижал фонд на блоке
     * repeat_client_bonus.
     */
    repeatOrdinalShares: Record<number, number>;
    discountMetricValue: number | null;
    qualityAvgScore: number | null;
    qualityScriptPct: number | null;
    fastContactShare: number | null;
    fieldsFilledShare: number | null;
    conversionPct: number;
    conversionDenominator: number;
    grade: number | null;
    planTarget: number | null; // личный план baseline-месяца (если задан)
    devHandoffs?: number; // менеджер развития: заявок, принятых менеджерами ОП
    devHandoffSales?: number; // менеджер развития: продаж по переданным заявкам
}

/** Свернуть полные метрики менеджера в компактный срез (вызывается на сервере). */
export function toSimBase(m: ManagerMetrics, share: number, grade: number | null, planTarget: number | null): SimManagerBase {
    const baseRevenue = m.countedOrders.reduce((a, o) => a + o.revenueNoVat, 0);
    const baseOrders = m.countedOrders.length;
    const sameDay = m.countedOrders.filter((o) => o.createdAt && o.enteredAt && String(o.createdAt).slice(0, 10) === String(o.enteredAt).slice(0, 10)).length;
    return {
        id: m.managerId,
        name: '', // имя проставляет сервер
        share,
        baseRevenue,
        baseOrders,
        countsByType: m.countsByType,
        countsByCategory: m.countsByCategory,
        revenueByCategory: m.revenueByCategory,
        sameDayShare: baseOrders > 0 ? sameDay / baseOrders : 0,
        devHandoffs: m.devHandoffs?.length ?? 0,
        devHandoffSales: m.devHandoffSales?.length ?? 0,
        repeatOrdinalShares: (() => {
            const counts: Record<number, number> = {};
            for (const o of m.countedOrders) {
                if (o.clientOrdinal == null || o.clientOrdinal < 2) continue; // 1-я покупка повтором не является
                counts[o.clientOrdinal] = (counts[o.clientOrdinal] ?? 0) + 1;
            }
            const shares: Record<number, number> = {};
            for (const [ord, n] of Object.entries(counts)) shares[Number(ord)] = baseOrders > 0 ? n / baseOrders : 0;
            return shares;
        })(),
        discountMetricValue: m.discountMetricValue,
        qualityAvgScore: m.qualityAvgScore,
        qualityScriptPct: m.qualityScriptPct,
        fastContactShare: m.fastContactShare,
        fieldsFilledShare: m.fieldsFilledShare,
        conversionPct: m.conversion.pct,
        conversionDenominator: m.conversion.denominator,
        grade,
        planTarget,
    };
}

/**
 * Раздаёт синтетическим заказам номера покупок клиента по долям baseline-месяца:
 * при масштабировании объёма повторные покупки растут вместе с заказами.
 * Возвращает массив длины n, где элемент — номер покупки или null (первая/неизвестно).
 */
export function assignOrdinals(n: number, shares: Record<number, number>): (number | null)[] {
    const counts: Record<number, number> = {};
    for (const ord of Object.keys(shares).map(Number)) counts[ord] = Math.round((shares[ord] ?? 0) * n);
    return assignOrdinalsByCount(n, counts);
}

/**
 * То же, но количества заданы явно (штуками), а не долями — для ползунков
 * «сколько вторых/третьих покупок» в симуляторе ФОТ. Больше, чем есть заказов,
 * назначить нельзя: повторная покупка — это тоже заказ.
 */
export function assignOrdinalsByCount(n: number, counts: Record<number, number>): (number | null)[] {
    const out: (number | null)[] = Array.from({ length: n }, () => null);
    let cursor = 0;
    // По возрастанию номера — чтобы результат не зависел от порядка ключей объекта.
    for (const ord of Object.keys(counts).map(Number).sort((a, b) => a - b)) {
        const count = Math.max(0, Math.round(counts[ord] ?? 0));
        for (let i = 0; i < count && cursor < n; i++, cursor++) out[cursor] = ord;
    }
    return out;
}

/**
 * Делит количество повторных покупок отдела между менеджерами пропорционально
 * их доле в выручке. Остаток от округления отдаём тем, у кого дробная часть
 * больше (метод наибольших остатков), иначе сумма по менеджерам разошлась бы с
 * тем, что выставил пользователь ползунком.
 */
export function splitCountByShare(total: number, shares: number[]): number[] {
    const sum = shares.reduce((a, b) => a + b, 0);
    if (total <= 0 || sum <= 0) return shares.map(() => 0);
    const exact = shares.map((sh) => (total * sh) / sum);
    const base = exact.map((v) => Math.floor(v));
    let left = total - base.reduce((a, b) => a + b, 0);
    const order = exact
        .map((v, i) => ({ i, frac: v - Math.floor(v) }))
        .sort((a, b) => b.frac - a.frac);
    for (const { i } of order) {
        if (left <= 0) break;
        base[i] += 1;
        left -= 1;
    }
    return base;
}

const scaleRec = (rec: Record<string, number>, mult: number, round: boolean) => {
    const out: Record<string, number> = {};
    for (const k of Object.keys(rec)) out[k] = round ? Math.round(rec[k] * mult) : rec[k] * mult;
    return out;
};

/** Построить масштабированные метрики менеджера для фактора s (рост объёма при том же среднем чеке/миксе). */
export function buildScaledMetrics(b: SimManagerBase, s: number, repeatCounts?: Record<number, number>): ManagerMetrics {
    const N2 = Math.max(0, Math.round(b.baseOrders * s));
    const targetRev = b.baseRevenue * s;
    const avg = N2 > 0 ? targetRev / N2 : 0;
    const sameDay2 = Math.round(b.sameDayShare * N2);
    // Явные количества (ползунки «сколько вторых/третьих покупок») важнее долей baseline.
    const ordinals2 = repeatCounts
        ? assignOrdinalsByCount(N2, repeatCounts)
        : assignOrdinals(N2, b.repeatOrdinalShares ?? {});
    const orders: CountedOrder[] = Array.from({ length: N2 }, (_, i) => ({
        orderId: -(i + 1), number: null, managerId: b.id, clientId: null, clientName: null, deals: 0,
        type: 'new' as OrderType, category: null,
        enteredAt: '2026-01-15', createdAt: i < sameDay2 ? '2026-01-15' : '2026-01-10',
        totalsumm: avg, goodsBase: avg, discountAmount: 0, discountPct: 0, revenueNoVat: avg, margin: 0,
        clientOrdinal: ordinals2[i],
    }));
    const denom = Math.round(b.conversionDenominator * s);
    return {
        managerId: b.id,
        countedOrders: orders,
        countsByType: { new: Math.round(b.countsByType.new * s), permanent: Math.round(b.countsByType.permanent * s) },
        countsByCategory: scaleRec(b.countsByCategory, s, true),
        revenueByCategory: scaleRec(b.revenueByCategory, s, false),
        discountMetricValue: b.discountMetricValue,
        qualityAvgScore: b.qualityAvgScore,
        qualityScriptPct: b.qualityScriptPct,
        fastContactShare: b.fastContactShare,
        fieldsFilledShare: b.fieldsFilledShare,
        conversion: { numerator: N2, denominator: denom, pct: b.conversionPct, eligible: denom >= 1 },
        workedDays: null,
        marginTotal: 0,
        devHandoffs: fakeHandoffs((b.devHandoffs ?? 0) * s),
        devHandoffSales: fakeHandoffSales(b, (b.devHandoffSales ?? 0) * s, avg),
    };
}

export interface SimScenario {
    teamRevenue: number; // выручка отдела (₽, без НДС)
    deptPlan: number; // план отдела (₽) → личный план = deptPlan × share
    businessDays: number;
    year: number;
    month: number;
    baseTeamRevenue: number; // выручка baseline (для фактора масштаба)
    categoryNames?: Record<string, string>; // код категории → человеческое имя (для explain)
    /**
     * Сценарий «сколько повторных покупок сделает отдел»: номер покупки → количество.
     * Задаётся ползунками симулятора ФОТ и делится между менеджерами по их доле.
     * Не задан — повторные покупки масштабируются вместе с объёмом (доли baseline).
     */
    repeatCounts?: Record<number, number>;
}

export interface SimManagerResult { id: number; name: string; total: number; personalRev: number; attainmentPct: number; kTeam: number; gatePass: boolean }
export interface SimResult { perManager: SimManagerResult[]; total: number }

// ============================================================================
// Персональный режим: симулятор ЗП одного менеджера. В отличие от командного
// (масштаб всего отдела фактором выручки) — менеджер/руководитель прямо крутит
// ПОКАЗАТЕЛИ одного человека (число заказов, чек, конверсию, качество…).
// ============================================================================

/** Редактируемые показатели одного менеджера (песочница). Дефолты — из baseline-среза. */
export interface SimManagerInputs {
    ordersNew: number; // число засчитанных новых заявок
    ordersPermanent: number; // число засчитанных заявок постоянных клиентов
    avgCheck: number; // средний чек (выручка без НДС на заказ)
    conversionPct: number; // конверсия, %
    incomingCount: number; // поступивших заявок (знаменатель конверсии / допуск конв-бонуса)
    sameDayShare: number; // доля «в день обращения» (0..1)
    qualityAvgScore: number | null; // средний скоринг ОКК (0..100)
    qualityScriptPct: number | null; // соблюдение скрипта, %
    fastContactShare: number | null; // доля «в работе < 1 дня», %
    fieldsFilledShare: number | null; // доля заполненных ТЗ, %
    discountMetricValue: number | null; // метрика скидочной дисциплины
    grade: number | null; // грейд
    devHandoffs: number; // менеджер развития: принятых переданных заявок
    devHandoffSales: number; // менеджер развития: продаж по ним
}

/** Заглушки переданных заявок для симулятора: блоку важно только их число. */
function fakeHandoffs(n: number): NonNullable<ManagerMetrics['devHandoffs']> {
    return Array.from({ length: Math.max(0, Math.round(n)) }, (_, i) => ({ orderId: -(i + 1), number: null, clientName: null, acceptedAt: '2026-01-15' }));
}
function fakeHandoffSales(b: SimManagerBase, n: number, avg: number): CountedOrder[] {
    return Array.from({ length: Math.max(0, Math.round(n)) }, (_, i) => ({
        orderId: -(100000 + i), number: null, managerId: b.id, clientId: null, clientName: null, deals: 0,
        type: 'permanent' as OrderType, category: null, enteredAt: '2026-01-15', createdAt: '2026-01-10',
        totalsumm: avg, goodsBase: avg, discountAmount: 0, discountPct: 0, revenueNoVat: avg, margin: 0, clientOrdinal: null,
    }));
}

/** Дефолтные показатели из реального baseline-среза менеджера. */
export function inputsFromBase(b: SimManagerBase): SimManagerInputs {
    const orders = b.baseOrders;
    return {
        ordersNew: b.countsByType?.new ?? 0,
        ordersPermanent: b.countsByType?.permanent ?? 0,
        avgCheck: orders > 0 ? Math.round(b.baseRevenue / orders) : 0,
        conversionPct: Math.round(b.conversionPct),
        incomingCount: b.conversionDenominator,
        sameDayShare: b.sameDayShare,
        qualityAvgScore: b.qualityAvgScore,
        qualityScriptPct: b.qualityScriptPct,
        fastContactShare: b.fastContactShare,
        fieldsFilledShare: b.fieldsFilledShare,
        discountMetricValue: b.discountMetricValue,
        grade: b.grade,
        devHandoffs: b.devHandoffs ?? 0,
        devHandoffSales: b.devHandoffSales ?? 0,
    };
}

/** Построить метрики менеджера из явно заданных показателей (для персонального симулятора). */
export function buildMetricsFromInputs(b: SimManagerBase, inp: SimManagerInputs): ManagerMetrics {
    const N = Math.max(0, Math.round(inp.ordersNew) + Math.round(inp.ordersPermanent));
    const avg = Math.max(0, inp.avgCheck);
    const totalRev = N * avg;
    const sameDay2 = Math.round(Math.max(0, Math.min(1, inp.sameDayShare)) * N);
    const ordinalsN = assignOrdinals(N, b.repeatOrdinalShares ?? {});
    const orders: CountedOrder[] = Array.from({ length: N }, (_, i) => ({
        orderId: -(i + 1), number: null, managerId: b.id, clientId: null, clientName: null, deals: 0,
        type: 'new' as OrderType, category: null,
        enteredAt: '2026-01-15', createdAt: i < sameDay2 ? '2026-01-15' : '2026-01-10',
        totalsumm: avg, goodsBase: avg, discountAmount: 0, discountPct: 0, revenueNoVat: avg, margin: 0,
        clientOrdinal: ordinalsN[i],
    }));
    // Категории: сохраняем baseline-микс, масштабируем числом заказов; выручку нормируем к totalRev.
    const ratio = b.baseOrders > 0 ? N / b.baseOrders : 0;
    const baseCatRevTotal = Object.values(b.revenueByCategory ?? {}).reduce((a, v) => a + v, 0);
    const revByCat: Record<string, number> = {};
    for (const k of Object.keys(b.revenueByCategory ?? {})) {
        revByCat[k] = baseCatRevTotal > 0 ? (b.revenueByCategory[k] / baseCatRevTotal) * totalRev : 0;
    }
    return {
        managerId: b.id,
        countedOrders: orders,
        countsByType: { new: Math.max(0, Math.round(inp.ordersNew)), permanent: Math.max(0, Math.round(inp.ordersPermanent)) },
        countsByCategory: scaleRec(b.countsByCategory ?? {}, ratio, true),
        revenueByCategory: revByCat,
        discountMetricValue: inp.discountMetricValue,
        qualityAvgScore: inp.qualityAvgScore,
        qualityScriptPct: inp.qualityScriptPct,
        fastContactShare: inp.fastContactShare,
        fieldsFilledShare: inp.fieldsFilledShare,
        conversion: { numerator: N, denominator: Math.max(0, Math.round(inp.incomingCount)), pct: inp.conversionPct, eligible: Math.round(inp.incomingCount) >= 1 },
        workedDays: null,
        marginTotal: 0,
        devHandoffs: fakeHandoffs(inp.devHandoffs ?? 0),
        devHandoffSales: fakeHandoffSales(b, inp.devHandoffSales ?? 0, avg),
    };
}

export interface SimManagerScenario {
    teamRevenue: number; // выручка отдела (₽) — контекст для К_команды
    personalPlan: number; // личный план (₽)
    deptPlan: number; // план отдела (₽) — контекст для гейта по плану отдела
    businessDays: number;
    year: number;
    month: number;
    categoryNames?: Record<string, string>; // код категории → человеческое имя (для explain)
    /**
     * Сценарий «сколько повторных покупок сделает отдел»: номер покупки → количество.
     * Задаётся ползунками симулятора ФОТ и делится между менеджерами по их доле.
     * Не задан — повторные покупки масштабируются вместе с объёмом (доли baseline).
     */
    repeatCounts?: Record<number, number>;
}

export interface SimManagerScenarioResult {
    total: number;
    contributions: ComposeResult['contributions'];
    personalRev: number;
    attainmentPct: number;
    kTeam: number;
    gatePass: boolean;
}

/** Пересчитать ЗП одного менеджера при заданных блоках/показателях/сценарии (чистая, мгновенная). */
export function computeManagerScenario(
    blocks: BlockInstance[],
    base: SimManagerBase,
    inputs: SimManagerInputs,
    sc: SimManagerScenario,
): SimManagerScenarioResult {
    const m = buildMetricsFromInputs(base, inputs);
    const personalRev = m.countedOrders.reduce((a, o) => a + o.revenueNoVat, 0);
    const ctx: BlockComputeContext = {
        year: sc.year, month: sc.month, businessDays: sc.businessDays,
        teamRevenueNoVat: sc.teamRevenue,
        // -0.01 ₽ снимает float-неоднозначность «ровно на пороге» (att=порог должен проходить гейт)
        personalPlanTarget: sc.personalPlan > 0 ? sc.personalPlan - 0.01 : null,
        departmentPlanTarget: sc.deptPlan > 0 ? sc.deptPlan : null,
        managerGrade: inputs.grade,
        categoryNames: sc.categoryNames ?? {},
    };
    const composed = compose(blocks, m, ctx);
    const kTeamC = composed.contributions.find((c) => c.code === 'k_team');
    const gateC = composed.contributions.find((c) => c.code === 'plan_coef');
    return {
        total: Math.round(composed.total),
        contributions: composed.contributions,
        personalRev,
        attainmentPct: sc.personalPlan > 0 ? (personalRev / sc.personalPlan) * 100 : 0,
        kTeam: kTeamC?.multiplier ?? 1,
        gatePass: (gateC?.multiplier ?? 1) > 0,
    };
}

/** Пересчитать ФОТ при заданных блоках и сценарии (чистая, мгновенная — для ползунков). */
export function computeScenarioFot(blocks: BlockInstance[], bases: SimManagerBase[], sc: SimScenario): SimResult {
    const s = sc.baseTeamRevenue > 0 ? sc.teamRevenue / sc.baseTeamRevenue : 1;
    const perManager: SimManagerResult[] = [];
    let total = 0;
    // Повторные покупки отдела делим между менеджерами пропорционально доле в выручке.
    const shares = bases.map((b) => b.share);
    const repeatByManager: Record<number, number>[] = bases.map(() => ({}));
    if (sc.repeatCounts) {
        for (const [ord, cnt] of Object.entries(sc.repeatCounts)) {
            const parts = splitCountByShare(Number(cnt) || 0, shares);
            parts.forEach((p, i) => { if (p > 0) repeatByManager[i][Number(ord)] = p; });
        }
    }
    for (let bi = 0; bi < bases.length; bi++) {
        const b = bases[bi];
        const m = buildScaledMetrics(b, s, sc.repeatCounts ? repeatByManager[bi] : undefined);
        const personalRev = m.countedOrders.reduce((a, o) => a + o.revenueNoVat, 0);
        const planTarget = sc.deptPlan > 0 ? sc.deptPlan * b.share : 0;
        const ctx: BlockComputeContext = {
            year: sc.year, month: sc.month, businessDays: sc.businessDays,
            teamRevenueNoVat: sc.teamRevenue,
            // -0.01 ₽ снимает float-неоднозначность «ровно на пороге» (att=порог должен проходить гейт)
            personalPlanTarget: planTarget > 0 ? planTarget - 0.01 : null,
            departmentPlanTarget: sc.deptPlan > 0 ? sc.deptPlan : null,
            managerGrade: b.grade,
            categoryNames: sc.categoryNames ?? {},
        };
        const composed = compose(blocks, m, ctx);
        const kTeamC = composed.contributions.find((c) => c.code === 'k_team');
        const gateC = composed.contributions.find((c) => c.code === 'plan_coef');
        perManager.push({
            id: b.id, name: b.name, total: composed.total, personalRev,
            attainmentPct: planTarget > 0 ? (personalRev / planTarget) * 100 : 0,
            kTeam: kTeamC?.multiplier ?? 1,
            gatePass: (gateC?.multiplier ?? 1) > 0,
        });
        total += composed.total;
    }
    return { perManager, total: Math.round(total) };
}
