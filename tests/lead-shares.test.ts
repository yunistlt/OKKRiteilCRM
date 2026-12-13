import { describe, expect, it } from 'vitest';
import { leadWeight, pickByShare } from '@/lib/own-crm/lead-shares';

describe('доли новых заявок — конверсия × закрытые (владелец 13.12.2026)', () => {
    it('вес = конверсия × закрытых в месяц', () => {
        expect(leadWeight(90, 281)).toBeCloseTo((90 / 281) * 15, 6);
        expect(leadWeight(0, 0)).toBe(0);
    });

    it('100 заявок делятся пропорционально весам', () => {
        const w = { 10: leadWeight(90, 281), 98: leadWeight(99, 315), 249: leadWeight(64, 314) };
        const load: Record<number, number> = { 10: 0, 98: 0, 249: 0 };
        for (let i = 0; i < 100; i++) load[pickByShare([10, 98, 249], load, w)] += 1;
        const sum = w[10] + w[98] + w[249];
        for (const id of [10, 98, 249] as const) expect(Math.abs(load[id] - (100 * w[id]) / sum)).toBeLessThanOrEqual(1.5);
        expect(load[249]).toBeLessThan(load[10]);
    });

    it('новенький без истории — средний вес', () => {
        const load: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
        for (let i = 0; i < 30; i++) load[pickByShare([1, 2, 3], load, { 1: 2, 2: 4 })] += 1;
        expect(load[3]).toBe(10);
    });
});
