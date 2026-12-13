import { describe, expect, it } from 'vitest';
import { dayProgressOf } from '@/lib/sales-rop/now-rules';

describe('счётчик «Моего дня»', () => {
    it('на сегодня = сделано + осталось', () => {
        const p = dayProgressOf({ planRead: true, queue: [{}, {}], done: [{}, {}, {}] });
        expect(p).toEqual({ planRead: true, total: 5, done: 3, left: 2 });
    });
});
