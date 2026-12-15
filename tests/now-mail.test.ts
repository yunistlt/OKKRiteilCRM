/** Письма клиентов в «Мой день» сразу (Гордеева, 15.12.2026). */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { isClientLetter, mailSince, mailTasks } from '@/lib/sales-rop/now-mail';
import { clientClock, DEFAULT_NOW_SETTINGS as S, doneChecklist, isDone, orderQueue, partialNext, pickCurrent, type QueueItem } from '@/lib/sales-rop/now-rules';

const day = '2026-12-15T00:00:00+03:00';
const letter = (receivedAt: string, from = 'client@firma.ru', orderNumber = '900831') => ({ orderNumber, receivedAt, subject: 'Re: КП', from });

describe('какие письма ждут ответа', () => {
    it('без нашего письма после — ждёт; ответили сегодня — сделано; ответили вчера — задачи нет', () => {
        const l = [letter('2026-12-14T10:00:00Z')];
        expect(mailTasks(l, [], day)[0].answeredAt).toBeNull();
        expect(mailTasks(l, [{ orderNumber: '900831', at: '2026-12-14T09:00:00Z' }], day)[0].answeredAt).toBeNull();
        expect(mailTasks(l, [{ orderNumber: '900831', at: '2026-12-15T08:00:00Z' }], day)[0].answeredAt).toBe('2026-12-15T08:00:00Z');
        expect(mailTasks(l, [{ orderNumber: '900831', at: '2026-12-14T12:00:00Z' }], day)).toEqual([]);
    });

    it('клиент написал снова после ответа — опять ждёт, и задача одна', () => {
        const out = mailTasks(
            [letter('2026-12-15T06:00:00Z'), letter('2026-12-15T09:00:00Z')],
            [{ orderNumber: '900831', at: '2026-12-15T07:00:00Z' }],
            day,
        );
        expect(out).toHaveLength(1);
        expect(out[0].answeredAt).toBeNull();
    });

    it('свои сотрудники и роботы — не клиенты', () => {
        expect(isClientLetter('logistzmk@zmktlt.ru')).toBe(false);
        expect(isClientLetter('noreply@bank.ru')).toBe(false);
        expect(isClientLetter('client@firma.ru')).toBe(true);
    });

    it('в понедельник смотрим с пятницы', () => {
        const cal = { nonWorking: new Set<string>(), workingWeekends: new Set<string>() };
        expect(mailSince('2026-12-14', cal)).toBe('2026-12-10T21:00:00.000Z');
    });
});

describe('письмо в очереди дня', () => {
    const now = new Date('2026-12-15T08:00:00Z');
    const item = (p: Partial<QueueItem>): QueueItem => ({
        key: 'order:1', kind: 'call', block: 'hot', amount: 0, parts: { action: false, note: false, step: false },
        noAnswers: 0, lastNoAnswerAt: null, deferred: false, clock: clientClock(null, 660, S), ...p,
    });
    const mail = item({ key: 'mail:2', block: 'mail', parts: { action: false, note: true, step: true }, mail: { receivedAt: '2026-12-15T07:00:00Z' } });

    it('раньше горячих, «Отвечу позже» — уступает место', () => {
        expect(orderQueue([item({}), mail], now, S)[0].key).toBe('mail:2');
        const later = { ...mail, callBackAt: '2026-12-15T09:00:00Z' };
        const q = orderQueue([later, item({})], now, S);
        expect(pickCurrent(q, 'mail:2', now, S)?.key).toBe('order:1');
    });

    it('закрывает только письмо: «2 из 3» не действует', () => {
        expect(isDone(mail, S)).toBe(false);
        expect(partialNext(mail, S)).toBe(false);
        expect(doneChecklist(mail)).toEqual([{ label: 'Ответ клиенту письмом', ok: false }]);
        expect(isDone({ ...mail, parts: { action: true, note: true, step: true } }, S)).toBe(true);
    });
});
