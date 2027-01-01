import { describe, it, expect } from 'vitest';
import { buildPeriodMetrics, type CountedOrderRow, type DevHandoffRow } from '@/lib/salary/metrics';
import { compose } from '@/lib/salary/blocks/compose';
import { DEFAULT_BLOCK_PARAMS, getBlock } from '@/lib/salary/blocks/registry';
import { METRICS_CATALOG } from '@/lib/salary/blocks/metrics-catalog';

// Мотивация менеджера по развитию клиентов (ТЗ 13.12.2026): оклад + 2 000 ₽ за
// заявку, принятую менеджером ОП, + 5 000 ₽ за продажу по ней. Заказ ведёт
// менеджер ОП и получает свою премию; менеджеру развития — сверху, по атрибуции.
const CONFIG = {
    permanent_client_threshold: 2,
    vat_policy: { default_vat_pct: 20, exempt_sites: [], exempt_contragent_markers: [] },
    nds_normalization: { rules: [] },
    discount_bonus: { metric: 'avg_order_discount_pct' },
    conv_min_zayavki: 1,
} as any;

const DEV = 139;
const OP = 98;

function row(over: Partial<CountedOrderRow>): CountedOrderRow {
    return {
        order_id: 900000100, number: '900100', manager_id: OP, client_id: 1, client_name: 'ООО «Ромашка»',
        entered_at: '2026-12-20T09:00:00Z', totalsumm: 300000, order_method: null, typ_castomer: null,
        created_at: '2026-12-15T09:00:00Z', site: 'zmktlt-ru', items: [], contragent: null, ...over,
    };
}

const handoffs: DevHandoffRow[] = [
    { order_id: 900000100, order_number: '900100', woken_by: DEV, accepted_at: '2026-12-15T10:00:00Z', client_name: 'ООО «Ромашка»' },
    { order_id: 900000101, order_number: '900101', woken_by: DEV, accepted_at: '2026-12-16T10:00:00Z', client_name: 'АО «Лютик»' },
    // принята в ноябре, продана в декабре: премия за заявку — ноябрьская, за продажу — декабрьская
    { order_id: 900000090, order_number: '900090', woken_by: DEV, accepted_at: '2026-11-28T10:00:00Z' },
];

const metrics = (rows: CountedOrderRow[]) =>
    buildPeriodMetrics({
        year: 2026, month: 12, rows, clientDeals: new Map(), incomingByManager: new Map(),
        qualityByManager: new Map(), dutyByManager: new Map(), devHandoffs: handoffs, config: CONFIG,
    });

const ctx = { year: 2026, month: 12, businessDays: 22, teamRevenueNoVat: 0, personalPlanTarget: null, departmentPlanTarget: null } as any;

describe('ЗП менеджера по развитию клиентов', () => {
    const pm = metrics([row({}), row({ order_id: 900000090, number: '900090', client_name: 'ИП Петров' }), row({ order_id: 5, number: '5' })]);
    const dev = pm.managers.find((m) => m.managerId === DEV)!;
    const op = pm.managers.find((m) => m.managerId === OP)!;

    it('принятые в месяце заявки — только декабрьские', () => {
        expect(dev.devHandoffs?.map((h) => h.number)).toEqual(['900100', '900101']);
    });

    it('продажи — заказы по его заявкам, вошедшие в производство в месяце', () => {
        expect(dev.devHandoffSales?.map((o) => o.number).sort()).toEqual(['900090', '900100']);
    });

    it('заказ остаётся у менеджера ОП, у менеджера развития засчитанных заказов нет', () => {
        expect(op.countedOrders).toHaveLength(3);
        expect(dev.countedOrders).toHaveLength(0);
    });

    it('схема: оклад 30 000 + 2 × 2 000 + 2 × 5 000 = 44 000', () => {
        const r = compose(
            [
                { code: 'oklad', params: { oklad: 30000 } },
                { code: 'dev_handoff_bonus', params: { rate: 2000 } },
                { code: 'dev_handoff_sale_bonus', params: { rate: 5000 } },
            ] as any,
            dev,
            ctx,
        );
        const by = Object.fromEntries(r.contributions.map((c) => [c.code, c.amount]));
        expect(by).toEqual({ oklad: 30000, dev_handoff_bonus: 4000, dev_handoff_sale_bonus: 10000 });
        const sale = r.contributions.find((c) => c.code === 'dev_handoff_sale_bonus')!;
        expect(sale.orders?.map((o) => o.number).sort()).toEqual(['900090', '900100']);
        expect(sale.explain).toMatch(/2 продаж/);
    });

    it('декабрь 2026 по часам и одной реальной заявке: 3,72 дня из 23', () => {
        const r = compose(
            [
                { code: 'oklad', params: { oklad: 30000 } },
                { code: 'dev_handoff_bonus', params: { rate: 2000 } },
                { code: 'dev_handoff_sale_bonus', params: { rate: 5000 } },
            ] as any,
            { ...dev, workedDays: 3.72, devHandoffs: dev.devHandoffs!.slice(0, 1), devHandoffSales: [] },
            { ...ctx, businessDays: 23 },
        );
        const by = Object.fromEntries(r.contributions.map((c) => [c.code, c.amount]));
        expect(by).toEqual({ oklad: 4852.17, dev_handoff_bonus: 2000, dev_handoff_sale_bonus: 0 });
    });

    it('у менеджера ОП блоки развития дают ноль', () => {
        const r = compose([{ code: 'dev_handoff_bonus', params: { rate: 2000 } }] as any, op, ctx);
        expect(r.contributions[0].amount).toBe(0);
    });

    it('блоки и метрики зарегистрированы', () => {
        for (const code of ['dev_handoff_bonus', 'dev_handoff_sale_bonus']) {
            expect(getBlock(code)).toBeTruthy();
            expect(DEFAULT_BLOCK_PARAMS[code]).toBeTruthy();
            for (const m of getBlock(code)!.requiredMetrics) expect(METRICS_CATALOG[m]).toBeTruthy();
        }
    });
});
