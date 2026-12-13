import { describe, expect, it } from 'vitest';
import { isWorkingDay, parseNonWorkingDays } from '@/lib/sales-rop/workdays';

describe('рабочие дни плана «Мой день»', () => {
    const none = new Set<string>();

    it('суббота и воскресенье — нерабочие', () => {
        expect(isWorkingDay('2026-12-12', none)).toBe(false);
        expect(isWorkingDay('2026-12-13', none)).toBe(false);
    });

    it('будни — рабочие', () => {
        expect(isWorkingDay('2026-12-11', none)).toBe(true);
        expect(isWorkingDay('2026-12-14', none)).toBe(true);
    });

    it('праздник из настройки — нерабочий', () => {
        const hol = parseNonWorkingDays('2026-12-31, 2027-01-04;  мусор 2027-01-05');
        expect([...hol].sort()).toEqual(['2026-12-31', '2027-01-04', '2027-01-05']);
        expect(isWorkingDay('2026-12-31', hol)).toBe(false);
        expect(isWorkingDay('2026-12-30', hol)).toBe(true);
    });

    it('пустая настройка не ломает', () => {
        expect(parseNonWorkingDays(null).size).toBe(0);
        expect(parseNonWorkingDays('').size).toBe(0);
    });
});
