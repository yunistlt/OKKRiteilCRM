/** Доработки 15.12.2026: телефоны, платёж «СЧ №», логотип подписи. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { extractInvoiceNumbers } from '@/lib/payments/matching';
import { extraPhoneFilter, phoneKey10 } from '@/lib/orders-by-phone';
import { isOurSignatureImage } from '@/lib/email/attachments';

describe('номер счёта в назначении платежа', () => {
    it('«СЧ №» без точки — это счёт', () => {
        expect(extractInvoiceNumbers('ОПЛАТА ПО СЧ № 53977 ОТ 01.12.2026')).toEqual(['53977']);
        expect(extractInvoiceNumbers('Оплата за мебель, сч №900624/2')).toEqual(['900624/2', '900624']);
        expect(extractInvoiceNumbers('СЧ N 53977')).toEqual(['53977']);
    });

    it('расчётный счёт номером заказа не становится', () => {
        for (const text of ['Р/СЧ № 40802810500000012345', 'р/сч №40802', 'р сч № 40802', 'к/сч № 30101810', 'р.сч № 40802', 'на сч № 40802810500000012345']) {
            expect(extractInvoiceNumbers(text), text).toEqual([]);
        }
    });

    it('без знака номера сокращение без точки не берём', () => {
        expect(extractInvoiceNumbers('сч 40802')).toEqual([]);
    });
});

describe('«Доп. телефон (2)» и «(3)»', () => {
    it('ищем по десяти цифрам в поисковой строке', () => {
        expect(phoneKey10('+ 7 (937) 242-30-10')).toBe('9372423010');
        expect(phoneKey10('120')).toBeNull();
        expect(extraPhoneFilter(['9372423010'])).toBe('search_text.ilike.%9372423010%');
    });
});

it('обычный файл клиента — не картинка нашей подписи', () => {
    expect(isOurSignatureImage(Buffer.from('чертёж'))).toBe(false);
});
