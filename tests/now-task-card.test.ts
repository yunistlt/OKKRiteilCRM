import { describe, expect, it } from 'vitest';
import {
    DEFAULT_NOW_SETTINGS as S,
    clientClock,
    doneChecklist,
    isDone,
    orderQueue,
    partialNext,
    taskTouchedToday,
    type QueueItem,
} from '@/lib/sales-rop/now-rules';

/**
 * Заказ в «Моём дне» из-за задачи в карточке (владелец 14.12.2026, заказ
 * 53399): любое действие с задачей открывает «Дальше», звонок не нужен.
 */
const dayStart = '2026-12-14T00:00:00+03:00';
const closed = clientClock(-5, 7 * 60, S); // у клиента ночь

function task(p: Partial<QueueItem> = {}): QueueItem {
    return {
        key: 'order:53399',
        kind: 'task',
        block: 'postponed',
        amount: 431_400,
        parts: { action: false, note: true, step: true },
        noAnswers: 0,
        lastNoAnswerAt: null,
        deferred: false,
        clock: closed,
        ...p,
    };
}

describe('задача из карточки заказа', () => {
    it('без действия с задачей — не отработана, «Дальше» нет', () => {
        expect(isDone(task(), S)).toBe(false);
        expect(partialNext(task(), S)).toBe(false);
    });
    it('любое действие с задачей — отработана', () => {
        expect(isDone(task({ parts: { action: true, note: true, step: true } }), S)).toBe(true);
    });
    it('подсказка — один пункт про задачу, без звонка и комментария', () => {
        const list = doneChecklist(task());
        expect(list).toHaveLength(1);
        expect(list[0].label).toMatch(/задач/);
    });
    it('часы клиента задачу не откладывают', () => {
        const q = orderQueue([task()], new Date('2026-12-14T10:00:00+03:00'), S);
        expect(q).toHaveLength(1);
    });
});

describe('тронута ли задача сегодня', () => {
    it('отметили или перенесли сегодня — да', () => {
        expect(taskTouchedToday({ created_at: '2026-11-24T08:02:24Z', updated_at: '2026-12-14T09:00:00Z' }, dayStart)).toBe(true);
    });
    it('правок не было — нет', () => {
        expect(taskTouchedToday({ created_at: '2026-11-24T08:02:24Z', updated_at: '2026-11-24T08:02:24Z' }, dayStart)).toBe(false);
    });
    it('создана сегодня и не менялась — это не действие', () => {
        expect(taskTouchedToday({ created_at: '2026-12-14T08:00:00Z', updated_at: '2026-12-14T08:00:00Z' }, dayStart)).toBe(false);
    });
    it('правка вчера — не сегодня', () => {
        expect(taskTouchedToday({ created_at: '2026-11-24T08:02:24Z', updated_at: '2026-12-13T15:00:00Z' }, dayStart)).toBe(false);
    });
});
