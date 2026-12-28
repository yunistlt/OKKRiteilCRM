import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ orders: [] as any[], metrics: [] as any[], error: null as any, events: [] as any[], ran: [] as any[] }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            const q: any = {
                select: () => q, eq: () => q, in: () => q, is: () => q, gt: () => q, order: () => q, limit: () => q,
                maybeSingle: async () => ({ data: null }),
                then: (ok: any) => ok({ data: table === 'orders' ? db.orders : table === 'order_metrics' ? db.metrics : table === 'manager_settings' ? [{ id: 1 }] : table === 'order_history_log' ? db.events : [], error: table === 'order_metrics' ? db.error : null }),
            };
            return q;
        },
    },
}));
vi.mock('@/lib/sales-rop/now', () => ({ loadNow: vi.fn() }));
vi.mock('@/lib/insight-agent', () => ({ runInsightAnalysisDetailed: async (id: number, o: any) => { db.ran.push([id, o]); return { status: 'updated' }; } }));

import { INSIGHT_RULES, INSIGHT_SOURCE } from '@/lib/insight-source';
import { pickStaleSummaries, refreshDaySummaries } from '@/lib/sales-rop/anna-day';
import { loadNow } from '@/lib/sales-rop/now';

const summary = (rules?: string) => ({ source: INSIGHT_SOURCE, summary: 'Сводка', rules });

describe('Анна переделывает старые сводки заказов дня', () => {
    const now = new Date('2026-12-28T05:10:00Z');
    beforeEach(() => { Object.assign(db, { error: null, events: [], ran: [] }); });

    it('берёт старые и пустые, не трогает свежие', async () => {
        db.orders = [
            { order_id: 1, status: 'v-proscete' }, { order_id: 2, status: 'v-proscete' }, { order_id: 3, status: 'otlozeno' },
            { order_id: 4, status: 'tender' }, { order_id: 5, status: 'dubl-na-tender' },
        ];
        db.metrics = [
            { retailcrm_order_id: 1, insights: summary(INSIGHT_RULES), computed_at: '2026-12-20T01:00:00Z' },
            { retailcrm_order_id: 2, insights: summary() },
            { retailcrm_order_id: 4, insights: summary() },
        ];
        expect(await pickStaleSummaries([1, 2, 3, 4, 5], now)).toEqual([2, 3, 4, 5]);
    });

    it('были события после сводки — переделывает сразу, и по тендеру; сделанную сегодня не трогает', async () => {
        db.orders = [{ order_id: 1 }, { order_id: 2 }, { order_id: 3 }];
        db.metrics = [
            { retailcrm_order_id: 1, insights: summary(INSIGHT_RULES), computed_at: '2026-12-21T14:45:00Z' },
            { retailcrm_order_id: 2, insights: summary(INSIGHT_RULES), computed_at: '2026-12-25T14:45:00Z' },
            { retailcrm_order_id: 3, insights: summary(INSIGHT_RULES), computed_at: '2026-12-28T01:00:00Z' },
        ];
        db.events = [
            { order_id: 1, at: '2026-12-25T11:17:00Z' }, { order_id: 2, at: '2026-12-24T11:17:00Z' }, { order_id: 3, at: '2026-12-28T04:00:00Z' },
        ];
        vi.mocked(loadNow).mockResolvedValue({ current: null, queue: [{ orderId: 1 }, { orderId: 2 }], done: [{ orderId: 3 }] } as any);
        expect(await refreshDaySummaries(now)).toMatchObject({ inDay: 3, stale: 1, updated: 1, failed: 0, left: 0 });
        expect(db.ran).toEqual([[1, { anyStatus: true }]]);
        // Перед звонком считается и событие после сегодняшней сводки; без событий — никогда.
        expect(await pickStaleSummaries([1, 2, 3], now, { sameDay: true })).toEqual([1, 3]);
    });

    it('база не ответила — ничего не ставим: сводки платные', async () => {
        db.error = { message: 'timeout' };
        await expect(pickStaleSummaries([1])).rejects.toThrow('timeout');
    });
});
