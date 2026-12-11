/**
 * Новый заказ из письма: клиент тот же, что в старом заказе, менеджер тот же,
 * а чужой телефон не переезжает.
 */
import { describe, it, expect } from 'vitest';
import { newOrderFromEmail, type EmailForOrder, type SourceOrder } from '@/lib/own-crm/order-from-email';
import { validateNewOrder } from '@/lib/own-crm/create-order';

const letter: EmailForOrder = {
    id: 'mail-1',
    subject: 'Запрос',
    fromEmail: 'apm@1sm.ru',
    fromName: null,
    receivedAt: '2026-12-10T14:27:00Z',
    assignedManagerId: 77,
};

const source: SourceOrder = {
    number: '54193',
    managerId: 12,
    customerId: 4321,
    companyName: 'ООО Ромашка',
    email: 'APM@1sm.ru',
    phone: '+79001234567',
    contactName: 'Анна',
};

describe('новый заказ из письма', () => {
    it('клиент и менеджер — из старого заказа', () => {
        const order = newOrderFromEmail(letter, source);
        expect(order.customerId).toBe(4321);
        expect(order.companyName).toBe('ООО Ромашка');
        expect(order.managerId).toBe(12);
        expect(order.sourceEmailId).toBe('mail-1');
        expect(order.items).toEqual([]);
        expect(order.managerComment).toContain('№54193');
    });

    it('письмо от того же человека — переносим телефон и имя', () => {
        const order = newOrderFromEmail(letter, source);
        expect(order.phone).toBe('+79001234567');
        expect(order.contactName).toBe('Анна');
    });

    it('письмо от другого человека — телефон старого заказа не берём', () => {
        const order = newOrderFromEmail({ ...letter, fromEmail: 'other@1sm.ru', fromName: 'Пётр' }, source);
        expect(order.phone).toBeNull();
        expect(order.contactName).toBe('Пётр');
        expect(order.email).toBe('other@1sm.ru');
    });

    it('без старого заказа — менеджер письма, заказ проходит проверку', () => {
        const order = newOrderFromEmail(letter, null);
        expect(order.managerId).toBe(77);
        expect(order.customerId).toBeNull();
        expect(validateNewOrder(order)).toEqual([]);
    });
});
