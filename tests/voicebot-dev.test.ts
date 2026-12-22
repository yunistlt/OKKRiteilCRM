import { describe, expect, it } from 'vitest';
import { devCardData, devHasDemand, devRoutingText, devTalked, pickDevCall } from '@/lib/sales-rop/voicebot-dev-rules';

const hours = { from: 9, to: 18 };
const now = new Date('2026-12-16T07:00:00Z'); // 10:00 МСК
const c = (clientKey: string, rank: number, phone: string | null, shift: number | null = 0) => ({ clientKey, rank, phone, shift });

describe('кому Василиса звонит из своего списка', () => {
    it('берёт первого по порядку списка', () => {
        expect(pickDevCall([c('b', 2, '84951112233'), c('a', 1, '84951112234')], now, hours, new Set())?.clientKey).toBe('a');
    });
    it('пропускает того, у кого нерабочее время, и того, кого не набрать', () => {
        // Владивосток: у клиента 17:00 — можно; Камчатка — уже 19:00.
        const list = [c('ночь', 1, '84150000000', 9), c('без номера', 2, null), c('короткий', 3, '112'), c('можно', 4, '84230000000', 7)];
        expect(pickDevCall(list, now, hours, new Set())?.clientKey).toBe('можно');
    });
    it('не звонит на номер с пометкой «спам»', () => {
        expect(pickDevCall([c('a', 1, '+7 (495) 111-22-33')], now, hours, new Set(['4951112233']))).toBeNull();
    });
});

describe('итог звонка своему клиенту', () => {
    it('заявка — когда нужна продукция или соединила с менеджером', () => {
        expect(devHasDemand('done', { kind: 'client' })).toBe(true);
        expect(devHasDemand('transferred', { kind: 'unknown' })).toBe(true);
    });
    it('без заявки — не нужно, не дозвонилась, просил не звонить', () => {
        expect(devHasDemand('done', { kind: 'unknown' })).toBe(false);
        expect(devHasDemand('no_answer', {})).toBe(false);
        expect(devHasDemand('done', { kind: 'client', stop: 'не звоните' })).toBe(false);
    });
});

describe('что Василиса знает о клиенте', () => {
    it('называет компанию и прошлые категории, «Прочее» не называет', () => {
        const t = devRoutingText({ name: 'ООО  Вектор', categories: ['Столы', 'Прочее'] });
        expect(t).toContain('«ООО Вектор»');
        expect(t).toContain('Раньше брали: Столы.');
        expect(t).not.toContain('Прочее');
    });
});

describe('сырьё для шпаргалки к звонку', () => {
    const cand = { client_name: 'ООО  «Кин 52»', last_purchase_on: '2025-12-02', sphere_name: 'Торгующая организация' };
    it('главная покупка — самая дорогая позиция, доставка уходит в конец', () => {
        const order = {
            first: ' Надежда ', patronymic: '', email: 'a@b.ru',
            items: [
                { offer: { name: 'Доставка' }, initialPrice: 5000, quantity: 1 },
                { offer: { name: 'Карман навесной' }, initialPrice: 900, quantity: 2 },
                { offer: { name: 'Шкаф сушильный ШСО' }, initialPrice: 90000, quantity: 1 },
            ],
        };
        expect(devCardData(cand, order)).toEqual({
            company: 'ООО «Кин 52»', first: 'Надежда', patronymic: null,
            items: ['Шкаф сушильный ШСО', 'Доставка', 'Карман навесной'], year: 2025, email: true, sphere: 'Торгующая организация',
        });
    });
    it('без заказа — только название; без названия — ничего', () => {
        expect(devCardData(cand, null)).toMatchObject({ first: null, items: [], email: false });
        expect(devCardData({ client_name: ' ' }, null)).toBeNull();
    });
});

describe('норма — разговоры, а не звонки', () => {
    it('клиент ответил — разговор', () => {
        expect(devTalked('hung_up', [{ who: 'bot', text: 'Алло?' }, { who: 'client', text: 'Слушаю' }])).toBe(true);
        expect(devTalked('done', [{ who: 'client', text: 'Да' }])).toBe(true);
    });
    it('не дозвонились, автоответчик, тишина — не разговор', () => {
        expect(devTalked('no_answer', [{ who: 'client', text: 'Абонент не отвечает' }])).toBe(false);
        expect(devTalked('too_long', [{ who: 'client', text: 'Продолжаю вызов' }])).toBe(false);
        expect(devTalked('hung_up', [{ who: 'bot', text: 'Алло?' }])).toBe(false);
        expect(devTalked('silent', [])).toBe(false);
    });
});
