import { describe, it, expect } from 'vitest';
import { closedBySelf, takenTodayOrderIds } from '@/lib/sales-rop/now-rules';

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

/** Лена 15.12.2026: передала одну заявку, вторую отправила на отмену — «сделано 0». */
describe('заказ, который менеджер сам закрыл или передал', () => {
    const isOff = (c: string) => ['soglasovanie-otmeny', 'dubl-zayavki'].includes(c);
    const edit = (field: string, v: unknown, orderId = 1) => ({ orderId, field, newValue: v === null ? null : JSON.stringify(v) });
    const created = [edit('status', { code: 'novyi-1' }), edit('manager', { id: 10 })];

    it('отправил на отмену — сделано', () => {
        expect(closedBySelf([...created, edit('status', { code: 'soglasovanie-otmeny' })], 1, 10, isOff)).toBe('status');
    });
    it('передал коллеге — сделано', () => {
        expect(closedBySelf([...created, edit('manager', { id: 98 })], 1, 10, isOff)).toBe('handover');
    });
    it('сам только завёл, закрыл другой — не считается', () => {
        expect(closedBySelf(created, 1, 10, isOff)).toBeNull();
    });
    it('чужие заказы и битые значения не мешают', () => {
        expect(closedBySelf([edit('status', { code: 'dubl-zayavki' }, 2), edit('manager', null), { orderId: 1, field: 'status', newValue: 'x' }], 1, 10, isOff)).toBeNull();
    });
});
