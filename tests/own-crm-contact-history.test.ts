/** Правка контакта, доставки и скидки оставляет след в истории заказа. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { contactHistory, deliveryHistory, discountHistory } from '@/lib/own-crm/own-orders';

describe('история контакта', () => {
    it('второй телефон — было и стало', () => {
        expect(contactHistory({ phone: '+7 900 000-00-01' }, { contact: { additionalPhone: '+7 900 000-00-02 доб. 204' } }))
            .toEqual([{ field: 'additional_phone', oldValue: null, newValue: '+7 900 000-00-02 доб. 204' }]);
    });
    it('не менялось — записи нет', () => {
        expect(contactHistory({ phone: '+7 900', lastName: null }, { contact: { phone: '+7 900 ', lastName: '' } })).toEqual([]);
    });
    it('правка без контакта — записи нет', () => {
        expect(contactHistory({ phone: '1' }, {})).toEqual([]);
    });
});

describe('история доставки и скидки', () => {
    it('адрес и стоимость', () => {
        expect(deliveryHistory({ delivery: { cost: 100, address: { text: 'А' } } }, { delivery: { address: 'Б', cost: '100' } }))
            .toEqual([{ field: 'delivery_address', oldValue: 'А', newValue: 'Б' }]);
    });
    it('карточка шлёт нулевую скидку при каждом сохранении — это не правка', () => {
        expect(discountHistory({}, { discountAmount: 0, discountPercent: 0 })).toEqual([]);
        expect(discountHistory({ discountManualPercent: 5 }, { discountPercent: 10 }))
            .toEqual([{ field: 'discount_manual_percent', oldValue: '5', newValue: '10' }]);
    });
});
