import { describe, expect, it } from 'vitest';
import { mergeClientOrders, pickMissedOrder } from '@/lib/sales-rop/missed-calls-rules';

const sets = {
    working: new Set(['v-proscete', 'novyi-1']),
    complaint: new Set(['reklamac']),
    shipping: new Set(['send-assembling', 'otgruzen']),
    shipped: new Set(['otgruzen']),
};
const o = (id: number, status: string, created_at: string) => ({ id, number: String(id), status, created_at });

describe('пропущенный звонок известного клиента — к какому заказу', () => {
    it('Матвеева 14.12.2026: номер основной у отменённого 47608, заказ 54791 в производстве — логист через Василису', () => {
        const byPhone = [o(47608, 'ne-vyigrali-tender', '2025-07-09')];
        const byClient = [o(54791, 'send-assembling', '2026-09-23'), o(47608, 'ne-vyigrali-tender', '2025-07-09')];
        const all = mergeClientOrders(byPhone, byClient);
        expect(all.map((x) => x.id)).toEqual([54791, 47608]);
        const p = pickMissedOrder(all, sets)!;
        expect(p.order.id).toBe(54791);
        expect(p.service).toBe('shipping');
    });

    it('производство важнее рабочего статуса (у клиента забытый «Дубль на тендер») — через Василису к логисту', () => {
        const p = pickMissedOrder([o(2, 'send-assembling', '2026-12-01'), o(1, 'v-proscete', '2026-11-01')], sets)!;
        expect(p.order.id).toBe(2);
        expect(p.service).toBe('shipping');
    });

    it('только живая сделка — менеджеру, без Василисы', () => {
        const p = pickMissedOrder([o(3, 'otmena', '2026-12-01'), o(1, 'v-proscete', '2026-11-01')], sets)!;
        expect(p.order.id).toBe(1);
        expect(p.service).toBeNull();
    });

    it('901067, 24.12.2026: старый заказ отгружен, сделка новее — менеджеру', () => {
        const p = pickMissedOrder([o(901067, 'v-proscete', '2026-12-21'), o(53453, 'otgruzen', '2026-06-03')], sets)!;
        expect(p.order.id).toBe(901067);
        expect(p.service).toBeNull();
        expect(p.afterShipped).toBe(true);
    });

    it('сделка старше отгруженного заказа (забытый тендер) — логисту', () => {
        const p = pickMissedOrder([o(2, 'otgruzen', '2026-12-01'), o(1, 'v-proscete', '2026-11-01')], sets)!;
        expect(p.order.id).toBe(2);
        expect(p.service).toBe('shipping');
    });

    it('кроме отгруженного есть заказ в производстве — логисту, даже если сделка новее', () => {
        const p = pickMissedOrder([o(3, 'v-proscete', '2026-12-20'), o(2, 'otgruzen', '2026-12-01'), o(1, 'send-assembling', '2026-11-01')], sets)!;
        expect(p.service).toBe('shipping');
    });

    it('отгружен, новой сделки нет — логисту', () => {
        expect(pickMissedOrder([o(3, 'otmena', '2026-12-20'), o(2, 'otgruzen', '2026-12-01')], sets)!.service).toBe('shipping');
    });

    it('рекламация важнее производства', () => {
        const p = pickMissedOrder([o(2, 'send-assembling', '2026-12-01'), o(1, 'reklamac', '2026-11-01')], sets)!;
        expect(p.service).toBe('complaint');
    });

    it('только отмены — последний заказ, менеджеру', () => {
        const p = pickMissedOrder([o(3, 'otmena', '2026-12-01'), o(1, 'otmena', '2026-01-01')], sets)!;
        expect(p.order.id).toBe(3);
        expect(p.service).toBeNull();
    });

    it('нет заказов — null', () => {
        expect(pickMissedOrder([], sets)).toBeNull();
    });
});
