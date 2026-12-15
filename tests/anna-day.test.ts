import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ orders: [] as any[], metrics: [] as any[], error: null as any }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            const q: any = {
                select: () => q, eq: () => q, in: () => q, is: () => q,
                maybeSingle: async () => ({ data: null }),
                then: (ok: any) => ok({ data: table === 'orders' ? db.orders : db.metrics, error: table === 'order_metrics' ? db.error : null }),
            };
            return q;
        },
    },
}));
vi.mock('@/lib/sales-rop/now', () => ({ loadNow: vi.fn() }));
vi.mock('@/lib/system-jobs', () => ({ safeEnqueueOrderRefreshJob: vi.fn() }));

import { INSIGHT_RULES, INSIGHT_SOURCE } from '@/lib/insight-source';
import { pickStaleSummaries } from '@/lib/sales-rop/anna-day';

const summary = (rules?: string) => ({ source: INSIGHT_SOURCE, summary: 'Сводка', rules });

describe('Анна переделывает старые сводки заказов дня', () => {
    beforeEach(() => { db.error = null; });

    it('берёт старые и пустые, не трогает свежие и тендеры', async () => {
        db.orders = [
            { order_id: 1, status: 'v-proscete' }, { order_id: 2, status: 'v-proscete' }, { order_id: 3, status: 'otlozeno' },
            { order_id: 4, status: 'tender' }, { order_id: 5, status: 'dubl-na-tender' },
        ];
        db.metrics = [
            { retailcrm_order_id: 1, insights: summary(INSIGHT_RULES) },
            { retailcrm_order_id: 2, insights: summary() },
            { retailcrm_order_id: 4, insights: summary() },
        ];
        expect(await pickStaleSummaries([1, 2, 3, 4, 5])).toEqual([2, 3]);
    });

    it('база не ответила — ничего не ставим: сводки платные', async () => {
        db.error = { message: 'timeout' };
        await expect(pickStaleSummaries([1])).rejects.toThrow('timeout');
    });
});
