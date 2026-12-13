import { describe, expect, it } from 'vitest';
import { isWorkingDay, parseDateList, type WorkCalendar } from '@/lib/sales-rop/workdays';

const cal = (nonWorking = '', workingWeekends = ''): WorkCalendar => ({
    nonWorking: parseDateList(nonWorking),
    workingWeekends: parseDateList(workingWeekends),
});

describe('рабочие дни плана «Мой день»', () => {
    it('суббота и воскресенье — нерабочие', () => {
        expect(isWorkingDay('2026-12-12', cal())).toBe(false);
        expect(isWorkingDay('2026-12-13', cal())).toBe(false);
    });

    it('будни — рабочие', () => {
        expect(isWorkingDay('2026-12-11', cal())).toBe(true);
        expect(isWorkingDay('2026-12-14', cal())).toBe(true);
    });

    it('праздник из настройки — нерабочий', () => {
        const c = cal('2026-12-31, 2027-01-04;  мусор 2027-01-05');
        expect([...c.nonWorking].sort()).toEqual(['2026-12-31', '2027-01-04', '2027-01-05']);
        expect(isWorkingDay('2026-12-31', c)).toBe(false);
        expect(isWorkingDay('2026-12-30', c)).toBe(true);
    });

    it('рабочая суббота из настройки — рабочая', () => {
        const c = cal('2027-02-22', '2027-02-20');
        expect(isWorkingDay('2027-02-20', c)).toBe(true);
        expect(isWorkingDay('2027-02-21', c)).toBe(false);
        expect(isWorkingDay('2027-02-22', c)).toBe(false);
    });

    it('пустая настройка не ломает', () => {
        expect(parseDateList(null).size).toBe(0);
        expect(parseDateList('').size).toBe(0);
    });
});
