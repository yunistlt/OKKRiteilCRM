/**
 * Подпись к поиску заказов по товару: запрос подряд не нашёлся — говорим, по
 * чему показан список (владелец 09.12.2026, golds/GOLD_SEARCH.md).
 */
import { describe, expect, it } from 'vitest';
import { itemSearchNote } from '@/lib/orders-filter';

describe('подпись к поиску по товару', () => {
    it('нашлось подряд — молчим', () => {
        expect(itemSearchNote('РШС 5 120', [1100, 1100])).toBeNull();
    });

    it('слова вразброс — говорим', () => {
        expect(itemSearchNote('12 пар стеллаж', [1000, 1000])).toContain('по отдельности');
    });

    it('часть слов — говорим', () => {
        expect(itemSearchNote('стеллаж вираж 12 пар', [30, 20])).toContain('часть слов');
    });

    it('одно слово и пустая выдача — без подписи', () => {
        expect(itemSearchNote('стеллаж', [1000])).toBeNull();
        expect(itemSearchNote('РШС 5 120', [])).toBeNull();
    });
});
