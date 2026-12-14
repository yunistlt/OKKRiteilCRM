import { describe, expect, it } from 'vitest';
import { INN_SAVE_FREE_STATUSES, hasValidInn } from '@/lib/own-crm/inn-gate';

describe('без ИНН сохраняется только техническое', () => {
    it('«Дубль заявки» — только с ИНН: по нему видно, на какую заявку дубль (владелец 11.12.2026)', () => {
        expect(INN_SAVE_FREE_STATUSES).not.toContain('dubl-zayavki');
        expect(INN_SAVE_FREE_STATUSES).not.toContain('dubliu-zaiavki');
    });
    it('«Новый» и спам — без ИНН', () => {
        expect(INN_SAVE_FREE_STATUSES).toContain('novyi-1');
        expect(INN_SAVE_FREE_STATUSES).toContain('spam-zayavka');
    });
});

describe('что считается ИНН в карточке', () => {
    it('организация, предприниматель и УНП Беларуси (заказ 900506)', () => {
        expect(hasValidInn('7707083893')).toBe(true);
        expect(hasValidInn('500100732259')).toBe(true);
        expect(hasValidInn('700002620')).toBe(true);
    });
    it('прочее — нет', () => {
        expect(hasValidInn('')).toBe(false);
        expect(hasValidInn('12345')).toBe(false);
        expect(hasValidInn('12345678901')).toBe(false);
    });
});
