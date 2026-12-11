import { describe, expect, it } from 'vitest';
import { planFromNowDay } from '@/lib/sales-rop/now-plan';

const card = (key: string, extra: Record<string, unknown> = {}) => ({
    key, kind: 'call', block: 'work', orderId: Number(key.replace(/\D/g, '')) || 1, orderNumber: key, client: 'К', clientCardId: null,
    amount: 1, reason: '', statusName: '', done: false, doneBy: null, why: null, ...extra,
}) as any;

describe('панель плана в «Моём дне»', () => {
    it('показывает все недоделанные, с причиной ожидания, и сделанные в конце', () => {
        const day = {
            current: card('o1'),
            queue: [card('o1'), card('o2', { why: 'Перезвонить позже — вернётся в 15:30 по Москве' })],
            done: [card('o3', { done: true, doneBy: 'разговор + итог + шаг' })],
        };
        const p = planFromNowDay(day as any);
        expect(p.tasks.map((t) => t.orderNumber)).toEqual(['o1', 'o2', 'o3']);
        expect(p.tasks[0].current).toBe(true);
        expect(p.tasks[1].note).toContain('15:30');
        expect(p.total).toBe(3);
        expect(p.done).toBe(1);
    });
    it('развитие — отдельным блоком', () => {
        const p = planFromNowDay({ current: null, queue: [card('d1', { block: 'development' })], done: [] } as any);
        expect(p.tasks[0].block).toBe('development');
    });
});
