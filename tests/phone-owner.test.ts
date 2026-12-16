import { describe, expect, it } from 'vitest';
import { phoneOwner, planPhoneName, splitEditedName, withoutPhone } from '@/lib/own-crm/phone-owner';

describe('чей номер', () => {
    const contacts = [
        { id: 1, name: null, phones: ['89991112233'] },
        { id: 2, name: 'Дмитрий', phones: ['+7 (999) 111-22-33', '+79990000000'] },
    ];
    it('узнаёт номер в любой записи и предпочитает человека с именем', () => {
        expect(phoneOwner(contacts, '+79991112233')?.id).toBe(2);
    });
    it('чужой и обрезанный номер — ничей', () => {
        expect(phoneOwner(contacts, '+79995554433')).toBeNull();
        expect(phoneOwner(contacts, '22')).toBeNull();
    });
});

describe('имя одной строкой', () => {
    const before = { lastName: 'Иванов', firstName: 'Дмитрий', patronymic: 'Петрович' };
    it('фамилия и отчество остались — на своих местах', () => {
        expect(splitEditedName('Иванов Сергей Петрович', before)).toEqual({ lastName: 'Иванов', firstName: 'Сергей', patronymic: 'Петрович' });
    });
    it('другой человек — прежние фамилия и отчество стираются', () => {
        expect(splitEditedName(' Сергей ', before)).toEqual({ lastName: null, firstName: 'Сергей', patronymic: null });
    });
});

describe('имя меняется у номера, а не у всех номеров человека', () => {
    const dmitry = { id: 1, name: 'Дмитрий', phones: ['89991112233', '+79990000000'] };
    it('у Дмитрия есть другие номера — этот переезжает новому человеку', () => {
        expect(planPhoneName([dmitry], '+79991112233', 'Сергей')).toEqual({ target: { kind: 'new' }, removeFrom: [1] });
        expect(withoutPhone(dmitry.phones, '+79991112233')).toEqual(['+79990000000']);
    });
    it('номер единственный — исправляем имя человеку', () => {
        expect(planPhoneName([{ ...dmitry, phones: ['89991112233'] }], '+79991112233', 'Сергей'))
            .toEqual({ target: { kind: 'rename', id: 1 }, removeFrom: [] });
    });
    it('Сергей у клиента уже есть — номер ему', () => {
        expect(planPhoneName([dmitry, { id: 2, name: 'сергей', phones: [] }], '+79991112233', 'Сергей'))
            .toEqual({ target: { kind: 'existing', id: 2 }, removeFrom: [1] });
    });
    it('номер компании без имени — новый человек', () => {
        expect(planPhoneName([], '+79991112233', 'Сергей')).toEqual({ target: { kind: 'new' }, removeFrom: [] });
    });
});
