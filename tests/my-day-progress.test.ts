import { describe, expect, it } from 'vitest';
import { dayProgressOf } from '@/lib/sales-rop/now-rules';

describe('счётчик «Моего дня»', () => {
    it('на сегодня = сделано + осталось, порции сверх плана не считаются', () => {
        const p = dayProgressOf({
            planRead: true,
            queue: [{}, {}, { extra: true }],
            done: [{}, {}, {}, { extra: true }],
        });
        expect(p).toEqual({ planRead: true, total: 5, done: 3, left: 2 });
    });

    it('остались только порции сверх плана — осталось 0', () => {
        const p = dayProgressOf({ planRead: true, queue: [{ extra: true }], done: [{}] });
        expect(p.left).toBe(0);
        expect(p.total).toBe(1);
    });
});
