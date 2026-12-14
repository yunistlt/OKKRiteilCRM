import { describe, expect, it } from 'vitest';
import { extractLeadContact, extractSignaturePhones } from '@/lib/email/classify';
import { pickAdditionalPhone } from '@/lib/retailcrm/leads';

// Письмо по заказу 900782: клиент подписался двумя номерами, позвонил со
// второго — и пропущенный завёл «новый» заказ 900918 другому менеджеру.
const BODY = `Здравствуйте! Прошу уточнить стоимость и сроки отгрузки:
Шкаф сушильный для детского сада "Топтыжка 5" РШС ЗМК (или аналог)
Кол-во: 6 шт

С уважением, Станислав Челпых
+7 (978) 078-93-86 МТС (Telegram/WhatsApp/Viber)
+7 (978) 131-05-30 Волна / 7TELECOM`;

describe('номера из подписи письма', () => {
    it('берёт оба номера по порядку', () => {
        expect(extractSignaturePhones(BODY)).toEqual(['+79780789386', '+79781310530']);
        expect(extractLeadContact(BODY).phones).toEqual(['+79780789386', '+79781310530']);
    });

    it('ИНН, ОГРН и счёт номером не считает', () => {
        const body = 'ИНН 7712345678\nОГРН 1027700132195\nр/с 40702810900000012345\nКПП 771201001\n89161234567';
        expect(extractSignaturePhones(body)).toEqual([]);
    });

    it('«8» с разделителями и «+7» сплошняком — номера', () => {
        expect(extractSignaturePhones('тел. 8 (846) 201-00-17, моб. +79161234567')).toEqual(['+78462010017', '+79161234567']);
    });

    it('8-800 и чужие коды («8(017)» — Беларусь) не берёт', () => {
        expect(extractSignaturePhones('т/ф:8(017) 255 25 25\n+375 44 582 24 64\nгорячая линия 8-800-301-38-83')).toEqual([]);
    });

    it('подпись нашего менеджера в цитате ответа не берёт', () => {
        const body = 'Пришлите КП\n+7 916 111-22-33\n\n14.12.2026, 10:00, Елена <rop@zmktlt.ru> пишет:\n> Елена, ЗМК\n> +7 (499) 350-44-90';
        expect(extractSignaturePhones(body)).toEqual(['+79161112233']);
    });

    it('доп. телефон — первый номер, не равный основному', () => {
        expect(pickAdditionalPhone('79780789386', ['+79780789386', '+79781310530'])).toBe('+79781310530');
        expect(pickAdditionalPhone('79780789386', ['+79780789386'])).toBeNull();
        expect(pickAdditionalPhone(undefined, [])).toBeNull();
    });
});
