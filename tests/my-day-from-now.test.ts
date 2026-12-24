import { describe, expect, it } from 'vitest';
import { dayTasksFromNow } from '@/lib/analytics/my-day-from-now';

const card = (orderId: number, block: string, patch: object = {}) => ({
    key: `${block}:${orderId}`, orderId, orderNumber: String(orderId), client: 'Клиент', clientCardId: null,
    amount: 100, statusName: '', reason: 'причина', why: null, advice: null, block, byMail: block === 'mail',
    done: false, doneBy: null, ...patch,
}) as any;
const old = (orderId: number, kind: string, patch: object = {}) => ({
    orderId, orderNumber: String(orderId), kind, block: kind === 'development' ? 'development' : 'active',
    weight: 1, slaLeftMinutes: null, done: false, ...patch,
}) as any;

describe('сводный экран считает по плану «Моего дня»', () => {
    it('план отработан — показатель полный, выключенное развитие не попадает', () => {
        const done = [card(1, 'mail', { done: true, doneBy: 'ответ письмом' }), card(1, 'work', { done: true }), card(2, 'work', { done: true })];
        const r = dayTasksFromNow({ current: null, queue: [], done }, [old(2, 'promise'), old(7, 'development'), old(8, 'development')]);
        expect(r.counts).toEqual({ urgent: 0, next: 0, planned: 0, development: 0, total: 3, done: 3 });
        expect(r.now).toBeNull();
        expect(r.next).toEqual([]);
        expect(new Set(r.all.map((a) => a.key)).size).toBe(3);
    });

    it('заказ на экране — первый и в «Далее» не повторяется; вид задачи сохраняется', () => {
        const queue = [card(1, 'work'), card(2, 'new'), card(3, 'work')];
        const r = dayTasksFromNow({ current: queue[1], queue, done: [] }, [old(1, 'promise'), old(3, 'stale')]);
        expect(r.now?.orderId).toBe(2);
        expect(r.next.map((a) => a.orderId)).toEqual([1, 3]);
        expect(r.all.map((a) => a.kind)).toEqual(['lead', 'promise', 'stale']);
        expect(r.counts.total).toBe(3);
    });

    it('ничего не взято, заказы ждут времени — «Сейчас» пусто, все в «Далее»', () => {
        const r = dayTasksFromNow({ current: null, queue: [card(1, 'work', { why: 'вернётся в 15:30' })], done: [] }, []);
        expect(r.now).toBeNull();
        expect(r.next[0].reason).toBe('вернётся в 15:30');
    });

    it('пропущенный звонок без заказа — без номера заказа', () => {
        const r = dayTasksFromNow({ current: null, queue: [card(0, 'missed', { orderNumber: '—' })], done: [] }, []);
        expect(r.next[0].orderNumber).toBe('');
    });
});
