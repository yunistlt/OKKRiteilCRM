import { describe, it, expect } from 'vitest';
import { sameCompany } from '@/lib/own-crm/same-company';

describe('одно ли юрлицо', () => {
    it('ООО и полная форма — одно', () => {
        expect(sameCompany('ООО "АвтоматикаЭнергоСервис"', 'Общество с Ограниченной Ответственностью «АвтоматикаЭнергоСервис»')).toBe(true);
    });
    it('кавычки разные — одно', () => {
        expect(sameCompany('ООО "Проектинтертехника"', 'ООО «Проектинтертехника»')).toBe(true);
    });
    it('разные компании — разные', () => {
        expect(sameCompany('ООО "Транском"', 'ООО«Промтрансинвест»')).toBe(false);
        expect(sameCompany('ООО "Стройкомплект"', 'Общество с ограниченной ответственностью «Самара Комплект Сервис»')).toBe(false);
    });
});
