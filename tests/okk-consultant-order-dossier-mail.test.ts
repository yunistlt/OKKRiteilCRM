import { describe, expect, it, vi } from 'vitest';

/**
 * Досье заказа для Семёна: состав и переписка.
 *
 * Повод — заказ 53121 (11.12.2026): клиент написал «закуп в 2027», бот-РОП
 * ставил задачу «ответь письмом», а Семён самого письма не видел.
 */

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/own-crm/orders', () => ({
    loadOrderItems: vi.fn(async () => new Map([
        [53121, [{
            id: 1,
            order_id: 53121,
            quantity: 18,
            initialPrice: 88063,
            discountTotal: 30463,
            status: null,
            offer: { name: 'Сушильный шкаф KIDBOX 5 (1641x1524x373)' },
        }]],
    ])),
}));
vi.mock('@/lib/own-crm/order-mail', () => ({
    loadOrderMail: vi.fn(async () => [
        {
            id: 'out-1', date: '2026-11-25T07:19:17.000Z', type: 'Исходящее письмо', text: '', source: 'outgoing',
            party: 'zn@l06.ru', partyEmail: 'zn@l06.ru', subject: '[#2/53121] Re: По заказу №53121',
            body: 'Добрый день! Актуален ли заказ?', attachments: 0, attachmentList: [], emailId: null,
        },
        {
            id: 'in-1', date: '2026-11-25T07:25:32.000Z', type: 'Входящее письмо', text: '', source: 'incoming',
            party: 'zn@l06.ru', partyEmail: 'zn@l06.ru', subject: 'Re: [#2/53121] Re: По заказу №53121',
            body: `Закуп будет в 2027 году.\n\n\n\n${'цитата '.repeat(400)}`, attachments: 1,
            attachmentList: [{ name: 'ТЗ.pdf', size: 100 }], emailId: 'in-1',
        },
    ]),
}));

import { dossierItems, dossierMail } from '@/lib/okk-consultant-order-dossier';

describe('досье заказа: состав', () => {
    it('цена со скидкой за единицу и сумма строки', async () => {
        const [item] = await dossierItems(53121);
        expect(item.name).toBe('Сушильный шкаф KIDBOX 5 (1641x1524x373)');
        expect(item.quantity).toBe(18);
        expect(item.price.replace(/\s/g, ' ')).toBe('57 600 ₽');
        expect(item.sum.replace(/\s/g, ' ')).toBe('1 036 800 ₽');
    });
});

describe('досье заказа: переписка', () => {
    it('письма новые сверху, письмо клиента с текстом и вложениями', async () => {
        const mail = await dossierMail('53121', 53121);
        expect(mail.map((m) => m.direction)).toEqual(['от клиента', 'клиенту']);
        expect(mail[0].text).toMatch(/^Закуп будет в 2027 году\.\n\nцитата/);
        expect(mail[0].attachments).toEqual(['ТЗ.pdf']);
        expect(mail[0].at).toBe('25.11.2026, 10:25 МСК');
    });

    it('длинное письмо обрезается', async () => {
        const [first] = await dossierMail('53121', 53121);
        expect(first.text!.length).toBeLessThanOrEqual(1501);
        expect(first.text!.endsWith('…')).toBe(true);
    });
});
