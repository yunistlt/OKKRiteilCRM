import { describe, it, expect } from 'vitest';
import { foldHandoff } from '@/lib/own-crm/dev-handoff';

// Передача заявки хранится шагами в истории заказа (поле dev_handoff), своей
// таблицы нет. Состояние — последний шаг; премия — по моменту «принята».
const step = (at: string, v: Record<string, unknown>) => ({ occurred_at: at, new_value: JSON.stringify(v) });
const handed = step('2026-12-15T10:00:00.000Z', { code: 'handed', name: 'Передана', woken_by: 139, to: 98, need: 'Шкаф ЛВЖ 2 шт', client_id: 5, order_number: '900100' });

describe('передача заявки из истории заказа', () => {
    it('без шага «передана» — передачи нет', () => {
        expect(foldHandoff(1, [])).toBeNull();
        expect(foldHandoff(1, [{ occurred_at: '2026-12-15T10:00:00Z', new_value: 'мусор' }])).toBeNull();
    });

    it('передана → принята: время принятия для премии', () => {
        const h = foldHandoff(900000100, [step('2026-12-15T12:00:00.000Z', { code: 'accepted', name: 'Принята' }), handed])!;
        expect(h).toMatchObject({ state: 'accepted', wokenBy: 139, toManagerId: 98, need: 'Шкаф ЛВЖ 2 шт', orderNumber: '900100', acceptedAt: '2026-12-15T12:00:00.000Z' });
    });

    it('отклонена — премии нет', () => {
        const h = foldHandoff(1, [handed, step('2026-12-15T11:00:00.000Z', { code: 'rejected', name: 'Отклонена', reason: 'пусто совсем' })])!;
        expect(h.state).toBe('rejected');
        expect(h.acceptedAt).toBeNull();
    });
});
