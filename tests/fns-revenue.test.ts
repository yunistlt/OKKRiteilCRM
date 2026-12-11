import { describe, expect, it } from 'vitest';
import { parseRevenue } from '@/lib/sales-rop/fns-revenue';

describe('выручка из ФНС', () => {
    it('берёт выручку своей компании и переводит тысячи в рубли', () => {
        const body = {
            content: [
                { inn: '<strong>7736050003</strong>', bfo: { period: '2025', gainSum: 5846351786 } },
            ],
        };
        expect(parseRevenue(body, '7736050003')).toEqual({ revenue: 5_846_351_786_000, year: 2025 });
    });

    it('чужая компания в ответе — выручка неизвестна', () => {
        const body = { content: [{ inn: '7700000000', bfo: { period: '2025', gainSum: 100 } }] };
        expect(parseRevenue(body, '7736050003')).toEqual({ revenue: null, year: null });
    });

    it('нет отчётности — выручка неизвестна, а не ноль', () => {
        const body = { content: [{ inn: '7736050003', bfo: null }] };
        expect(parseRevenue(body, '7736050003')).toEqual({ revenue: null, year: null });
        expect(parseRevenue({ content: [] }, '7736050003')).toEqual({ revenue: null, year: null });
    });
});
