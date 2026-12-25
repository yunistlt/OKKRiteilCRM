import { describe, it, expect } from 'vitest';
import { dropOrderPhones, payloadPhoneFields, phoneKey, removedOrderPhones, uniquePhones } from '@/lib/own-crm/phones';

/** Заказ 49583: один рабочий номер в трёх записях и мобильный, который не был виден. */
describe('телефоны заказа', () => {
    it('один номер в разных записях — одна строка', () => {
        expect(uniquePhones([
            '+7 (812) 670-23-03',
            '+78126702303',
            '8126702303',
            '+7931-297-20-26',
            '+7-931-297-20-26',
        ])).toEqual(['+7 (812) 670-23-03', '+7931-297-20-26']);
    });

    it('мобильный виден вторым, а не теряется в хвосте', () => {
        const [primary, secondary, third] = uniquePhones([
            '+7 (812) 670-23-03',
            '+7931-297-20-26',
            '+78126702303',
            '+7 (812) 670-23-03',
        ]);
        expect(primary).toBe('+7 (812) 670-23-03');
        expect(secondary).toBe('+7931-297-20-26');
        expect(third).toBeUndefined();
    });

    it('пустое и обрывки номерами не считаются', () => {
        expect(uniquePhones([null, undefined, '', '  ', '123', 'доб. 105'])).toEqual([]);
    });

    it('номер узнаётся по последним десяти цифрам', () => {
        expect(phoneKey('+7 (931) 297-20-26')).toBe('9312972026');
        expect(phoneKey('8 931 297 20 26')).toBe('9312972026');
    });
});

/** Заказ 54530: номер стёрли в поле, а он возвращался из контактного лица. */
describe('удалённый телефон не возвращается', () => {
    const order = () => ({
        phone: '+7 911 000 00 15',
        additionalPhone: '8 (812) 000-96-23',
        contact: { phones: [{ number: '+7 911 000 00 15' }, { number: '8 (812) 000-96-23' }, { number: '+7-921-000-42-85' }] },
        customFields: { dop_telefon3: '+7-921-000-42-85  Екатерина' } as Record<string, unknown>,
    });
    const save = (before: any, edit: any) => {
        const after = { ...before, ...edit, customFields: { ...before.customFields, ...edit.customFields } };
        dropOrderPhones(after, removedOrderPhones(payloadPhoneFields(before), after));
        return after;
    };

    it('стёртое третье поле пустое, номера нет и в контакте', () => {
        const after = save(order(), { customFields: { dop_telefon3: '' } });
        expect(payloadPhoneFields(after)).toEqual({ main: '+7 911 000 00 15', second: '8 (812) 000-96-23', third: '' });
        expect(after.contact.phones).toHaveLength(2);
    });

    it('стёртая подсказка из контакта не возвращается и не переезжает в соседнее поле', () => {
        const before = { phone: '+79110000015', contact: { phones: [{ number: '88120009623' }] }, customFields: {} };
        expect(payloadPhoneFields(before).second).toBe('88120009623');
        expect(payloadPhoneFields(save(before, { additionalPhone: '' }))).toEqual({ main: '+79110000015', second: '', third: '' });
    });

    it('стёртый основной номер не подменяется дополнительным', () => {
        const fields = payloadPhoneFields(save(order(), { phone: '' }));
        expect(fields.main).toBe('');
        expect(fields.second).toBe('8 (812) 000-96-23');
        expect(fields.third).toContain('921-000-42-85');
    });

    it('удаление второго не прячет подсказку в третьем', () => {
        const before = { ...order(), customFields: {} };
        expect(payloadPhoneFields(save(before, { additionalPhone: '' })).third).toBe('+7-921-000-42-85');
    });

    it('приписка и перестановка номера — не удаление', () => {
        expect(save(order(), { additionalPhone: '8 (812) 000-96-23 доб. 5' }).contact.phones).toHaveLength(3);
        expect(save(order(), { phone: '8 (812) 000-96-23', additionalPhone: '+7 911 000 00 15' }).contact.phones).toHaveLength(3);
    });
});
