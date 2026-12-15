import { describe, expect, it } from 'vitest';
import { devHasDemand, devRoutingText, pickDevCall } from '@/lib/sales-rop/voicebot-dev-rules';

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
