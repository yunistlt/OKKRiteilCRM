import { describe, expect, it } from 'vitest';
import { chunks, lastLetters, readAllPages, withoutReply } from '@/lib/sales-rop/mail-unanswered';
import { previousOwner } from '@/lib/sales-rop/missed-calls-rules';

describe('письмо без ответа: чтение без потерь', () => {
    it('читает все страницы, а не первую тысячу', async () => {
        const all = Array.from({ length: 2500 }, (_, i) => i);
        const calls: Array<[number, number]> = [];
        const rows = await readAllPages<number>(async (from, to) => {
            calls.push([from, to]);
            return { data: all.slice(from, to + 1), error: null };
        }, 'строки');
        expect(rows).toHaveLength(2500);
        expect(calls).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
    });

    it('ошибку базы не глотает: обрезанный список дал бы ложные задачи', async () => {
        await expect(readAllPages(async () => ({ data: null, error: { message: 'таймаут' } }), 'наши письма'))
            .rejects.toThrow('наши письма не загрузились: таймаут');
    });

    it('делит номера на части', () => {
        expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });

    it('заказ 900826: ответ в тот же день — задачи нет, сколько бы писем ни ушло после', () => {
        const letters = lastLetters([
            { number: '900826', receivedAt: '2026-12-04T01:42:42Z', subject: 'Заявка' },
            { number: '900826', receivedAt: '2026-12-09T02:17:53Z', subject: 'RE: Заявка' },
            { number: '54193', receivedAt: '2026-12-10T14:27:51Z', subject: null },
        ]);
        expect(letters.find((l) => l.number === '900826')?.receivedAt).toBe('2026-12-09T02:17:53Z');
        const left = withoutReply(letters, [
            { number: '900826', at: '2026-12-09T05:16:50Z' },
            { number: '54193', at: '2026-11-13T11:50:41Z' },
        ]);
        expect(left.map((l) => l.number)).toEqual(['54193']);
    });
});

describe('повторный пропущенный с номера без заказа', () => {
    it('задача — тому, кто вёл номер в прошлый раз', () => {
        expect(previousOwner([
            { managerId: 10, firstMissedAt: '2026-12-22T11:23:13.000Z' },
            { managerId: 10, firstMissedAt: '2026-12-22T11:29:49.000Z' },
        ])).toBe(10);
    });

    it('берёт последнюю задачу и пропускает задачи без менеджера', () => {
        expect(previousOwner([
            { managerId: 249, firstMissedAt: '2026-12-20T08:00:00.000Z' },
            { managerId: 10, firstMissedAt: '2026-12-22T11:29:49.000Z' },
            { managerId: null, firstMissedAt: '2026-12-23T07:00:00.000Z' },
        ])).toBe(10);
    });

    it('номер звонит впервые — никого', () => {
        expect(previousOwner([])).toBeNull();
    });
});
