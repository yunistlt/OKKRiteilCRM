/**
 * Табло грейдов: значения показателей из строки расчёта ЗП совпадают с тем,
 * что считает ночной пересчёт, и места в «гонке месяца» раздаются тем же ядром.
 * Плюс накопительный график выполнения плана по дням. Без БД.
 */
import { describe, it, expect } from 'vitest';
import { evaluatePrizeMonth, evaluatePrizeValues, type GradePolicy } from '@/lib/salary/grades';
import { planSeries } from '@/lib/salary/grade-board';
import { valuesFromCalcRow } from '@/lib/salary/grades';
import type { ManagerMetrics } from '@/lib/salary/metrics';

const PRIZE: GradePolicy = {
    mode: 'monthly_prize',
    floorLevel: 3,
    topLevel: 1,
    lookbackMonths: 6,
    promoteAfterMonths: 3,
    demoteAfterMonths: 2,
    cohort: 'scheme',
    criteria: [],
    prize: { gate: { metric: 'plan_attainment', comparator: 'gte', threshold: 100 }, tiebreak: ['okk_total_score', 'conversion', 'avg_check'] },
};

const bd = (orders: { rev: number; at: string }[], quality: number, conv: number) => ({
    countedOrders: orders.map((o) => ({ revenueNoVat: o.rev, enteredAt: o.at })),
    qualityScore: quality,
    conversionPct: conv,
});

function metrics(id: number, revs: number[], quality: number, conv: number): ManagerMetrics {
    return {
        managerId: id,
        countedOrders: revs.map((r) => ({ revenueNoVat: r })) as any[],
        countsByType: { new: 0, permanent: 0 },
        countsByCategory: {},
        revenueByCategory: {},
        discountMetricValue: null,
        qualityAvgScore: quality,
        qualityScriptPct: null,
        fastContactShare: null,
        fieldsFilledShare: null,
        conversion: { numerator: 0, denominator: 0, pct: conv, eligible: true },
        dutyShifts: 0,
        workedDays: null,
        marginTotal: 0,
    } as ManagerMetrics;
}

describe('valuesFromCalcRow', () => {
    it('план, конверсия, ОКК и средний чек — как в ночном пересчёте', () => {
        const v = valuesFromCalcRow(bd([{ rev: 600_000, at: '2026-11-03' }, { rev: 400_000, at: '2026-11-10' }], 57, 42), 800_000);
        expect(v('plan_attainment')).toBe(125);
        expect(v('conversion')).toBe(42);
        expect(v('okk_total_score')).toBe(57);
        expect(v('avg_check')).toBe(500_000);
    });
    it('нет плана → выполнение 0, нет заказов → средний чек 0', () => {
        const v = valuesFromCalcRow(bd([], 0, 0), null);
        expect(v('plan_attainment')).toBe(0);
        expect(v('avg_check')).toBe(0);
    });
});

describe('гонка месяца = ночной пересчёт', () => {
    it('места из строк расчёта совпадают с местами из метрик', () => {
        const plans = new Map([[1, 1_000_000], [2, 1_000_000], [3, 1_000_000]]);
        const comp = new Map([[1, { schemeCode: 'm' }], [2, { schemeCode: 'm' }], [3, { schemeCode: 'm' }]]);
        const fromMetrics = evaluatePrizeMonth(PRIZE, [
            metrics(1, [1_200_000], 55, 30),
            metrics(2, [1_100_000], 60, 20),
            metrics(3, [500_000], 90, 90),
        ], comp, plans);
        const fromRows = evaluatePrizeValues(PRIZE, [
            { managerId: 1, schemeCode: 'm', value: valuesFromCalcRow(bd([{ rev: 1_200_000, at: '2026-11-02' }], 55, 30), 1_000_000) },
            { managerId: 2, schemeCode: 'm', value: valuesFromCalcRow(bd([{ rev: 1_100_000, at: '2026-11-02' }], 60, 20), 1_000_000) },
            { managerId: 3, schemeCode: 'm', value: valuesFromCalcRow(bd([{ rev: 500_000, at: '2026-11-02' }], 90, 90), 1_000_000) },
        ]);
        const pick = (xs: { managerId: number; place: number | null; level: number }[]) =>
            xs.map((x) => [x.managerId, x.place, x.level]).sort((a, b) => Number(a[0]) - Number(b[0]));
        expect(pick(fromRows)).toEqual(pick(fromMetrics));
        // 2-й выше по ОКК → 1-е место; 1-й — 2-е; 3-й не выполнил план → пол
        expect(pick(fromRows)).toEqual([[1, 2, 2], [2, 1, 1], [3, null, 3]]);
    });
});

describe('planSeries — выполнение плана по дням', () => {
    it('накопительно по дате передачи в производство', () => {
        const s = planSeries(bd([{ rev: 250_000, at: '2026-11-02T10:00:00' }, { rev: 250_000, at: '2026-11-04' }], 0, 0), 1_000_000, 2026, 11, 5);
        expect(s.map((p) => p.pct)).toEqual([0, 25, 25, 50, 50]);
    });
    it('без плана — пусто', () => {
        expect(planSeries(bd([{ rev: 1, at: '2026-11-01' }], 0, 0), null, 2026, 11, 30)).toEqual([]);
    });
});
