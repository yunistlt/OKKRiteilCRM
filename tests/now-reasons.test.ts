import { describe, expect, it } from 'vitest';
import { datedReason, lastNote, originLines } from '@/lib/sales-rop/now-reasons';

const date = '2026-12-15';
const names = new Map([[10, 'Иванова Анна'], [98, 'Петрова Ольга']]);

describe('почему задача в плане', () => {
    it('новая заявка и прошедшая дата', () => {
        expect(datedReason({ block: 'new', createdDate: '2026-12-13', contactDate: '2026-12-14', date, dueTasks: [] }))
            .toBe('Новая заявка от 13.12.2026. Дата следующего контакта прошла: 14.12.2026');
        expect(datedReason({ block: 'work', createdDate: '2026-12-01', contactDate: date, date, dueTasks: ['созвон'] }))
            .toBe('Дата следующего контакта — сегодня. Задача в карточке: созвон');
    });
    it('последняя запись — только верхняя', () => {
        expect(lastNote('10.12.2026 18:11 Иванова Анна: письмо\n\n07.12.2026 16:00 Иванова Анна: отправила'))
            .toBe('Последняя запись 10.12, Иванова Анна: «письмо»');
        expect(lastNote('')).toBeNull();
    });
    it('кто назначил дату и кто передал заявку', () => {
        const lines = originLines({
            managerId: 98, date, contactDate: date, names, comment: null, advice: null,
            edits: [
                { field: 'manager', at: '2026-12-15T06:21:58Z', newValue: { id: 98 }, oldValue: { id: 10 }, userId: null },
                { field: 'custom_data_kontakta', at: '2026-11-18T11:08:00Z', newValue: date, oldValue: null, userId: 98 },
            ],
        });
        expect(lines).toEqual(['Заявку передали вам 15.12, до вас — Иванова Анна', 'Дату 15.12 назначили 18.11 — Петрова Ольга']);
    });
    it('данных нет — строк нет', () => {
        expect(originLines({ managerId: 98, date, contactDate: null, names, comment: null, advice: null, edits: [] })).toEqual([]);
    });
});
