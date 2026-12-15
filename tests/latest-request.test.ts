/**
 * Опоздавший ответ на начало ввода не затирает верный список
 * (Евгения Матвеева 15.12.2026, заказ 900951: «шсо 4 33» → «шсо»).
 */
import { describe, expect, it } from 'vitest';
import { createLatestRequest } from '@/lib/ui/latest-request';

const later = <T,>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe('последний запрос главный', () => {
    it('ответ на «шсо», пришедший позже «шсо 4 33», отбрасывается', async () => {
        const latest = createLatestRequest();
        const slow = latest.run(() => later('шсо', 40));
        const fast = latest.run(() => later('шсо 4 33', 5));
        expect(await fast).toEqual({ value: 'шсо 4 33' });
        expect(await slow).toBeNull();
    });

    it('отменяет прежний запрос и молчит о его ошибке', async () => {
        const latest = createLatestRequest();
        let aborted = false;
        const first = latest.run((signal) => new Promise((_, reject) => {
            signal.addEventListener('abort', () => { aborted = true; reject(new Error('отменён')); });
        }));
        latest.cancel();
        expect(await first).toBeNull();
        expect(aborted).toBe(true);
    });

    it('ошибка последнего запроса доходит до экрана', async () => {
        await expect(createLatestRequest().run(async () => { throw new Error('нет связи'); })).rejects.toThrow('нет связи');
    });
});
