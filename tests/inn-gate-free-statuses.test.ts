import { describe, expect, it } from 'vitest';
import { INN_SAVE_FREE_STATUSES } from '@/lib/own-crm/inn-gate';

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
