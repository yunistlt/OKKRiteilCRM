/** Менеджер развития прозвонил вчерашний остаток — получает норму дня из готового списка. */
import { expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ tables: {} as Record<string, any[]>, written: [] as any[], rpc: 0 }));
vi.mock('@/lib/client-dev-managers', () => ({ getClientDevManagerIds: async () => new Set([139]) }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        rpc: async () => { db.rpc += 1; return { data: null, error: null }; },
        from: (table: string) => {
            const q: any = {};
            for (const m of ['select', 'eq', 'in', 'not', 'order', 'limit']) q[m] = () => q;
            q.upsert = (rows: any[]) => { db.written = rows; return { select: async () => ({ data: rows.map((_, id) => ({ id })), error: null }) }; };
            q.then = (ok: any) => ok({ data: db.tables[table] ?? [], error: null });
            return q;
        },
    },
}));

const { issueClientDevDay } = await import('@/lib/sales-rop/client-dev-plan');

it('выдаёт норму дня, чужих на сегодня пропускает, тяжёлый подбор не запускает', async () => {
    db.tables = {
        sales_rop_settings: [
            { key: 'client_dev_tasks_per_day', value: '100' },
            { key: 'client_dev_start_dates', value: '139:2026-12-14' },
            { key: 'client_dev_ramp', value: '25,50,75,90' },
        ],
        sales_client_insight: Array.from({ length: 100 }, (_, i) => ({
            client_key: `k${i}`, dev_reason: 'берёт регулярно',
            dev_candidate: { client_name: `К${i}`, orders_count: 2, total_summ: 1000, last_order_id: 1000 + i, last_order_number: `${1000 + i}`, card_ids: [i + 1], last_purchase_on: '2025-01-01' },
        })),
        // Первый клиент списка сегодня стоит у другого менеджера.
        sales_rop_task: [{ order_id: 5, client_card_id: 1 }],
        orders: [{ order_id: 1001, customer_id: 2 }],
    };
    expect(await issueClientDevDay(139, '2026-12-16')).toBe(25);
    expect(db.written.map((r) => r.client_card_id)).not.toContain(1);
    expect(db.written[0]).toMatchObject({ plan_date: '2026-12-16', manager_id: 139, order_id: 1001, client_card_id: 2, reason_code: 'development' });
    expect(db.rpc).toBe(0);
});
