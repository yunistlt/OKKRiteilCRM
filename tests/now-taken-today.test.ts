import { describe, it, expect } from 'vitest';
import { takenTodayOrderIds } from '@/lib/sales-rop/now-rules';

/**
 * Гордеева 14.12.2026, «5 из 50»: отработанный заказ с перенесённой вперёд
 * датой выпадал из дня целиком. Взятые сегодня заказы, которых нет в выборке,
 * подтягиваются отдельно.
 */
describe('взятые сегодня заказы вне выборки дня', () => {
    const ev = [
        { id: 1, kind: 'take', payload: { key: 'order:101' } },
        { id: 2, kind: 'next', payload: { key: 'order:101' } },
        { id: 3, kind: 'take', payload: { key: 'missed:7' } },
        { id: 4, kind: 'take', payload: { key: 'order:102' } },
        { id: 5, kind: 'take', payload: { key: 'order:101' } },
        { id: 6, kind: 'call_later', payload: { key: 'order:103' } },
    ];

    it('берёт только заказы из «take», без повторов и пропущенных звонков', () => {
        expect(takenTodayOrderIds(ev, new Set())).toEqual([101, 102]);
    });

    it('то, что и так в выборке дня, не дублирует', () => {
        expect(takenTodayOrderIds(ev, new Set([102]))).toEqual([101]);
    });
});
