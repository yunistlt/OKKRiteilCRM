import { expect, it, vi } from 'vitest';

/** 15.12.2026: шесть разговоров Ярослава на 509 секунд, а в дне стояло два на 199. */
const h = vi.hoisted(() => ({ saved: [] as any[] }));
vi.mock('@/lib/own-crm/status-code', () => ({ loadStatusDirectory: async () => [] }));
vi.mock('@/utils/supabase', () => {
    const talk = (id: string, sec: number, spoke = true) => ({
        telphin_call_id: id, started_at: `2026-12-15T09:${id.slice(1)}:00Z`, duration_sec: sec, direction: 'outgoing',
        recording_url: spoke ? 'r' : null, raw_payload: { cdr: [{ duration: spoke ? sec : 0 }] },
    });
    const rows: Record<string, any[]> = {
        sales_rop_task: [
            { order_id: 44783, manager_id: 139, client_card_id: 13206, touched: true, touch_kind: 'контакт с клиентом' },
            { order_id: 44139, manager_id: 139, client_card_id: 55178, touched: true, touch_kind: 'контакт с клиентом' },
        ],
        call_order_link: [{ order_id: 44139, telphin_call_id: 'C20', started_at: '2026-12-15T09:20:00Z', duration_sec: 78, direction: 'outgoing', source: 'own', answered: true }],
        client_call_bindings: [
            { call_key: 'C01', client_id: 13206 }, { call_key: 'C05', client_id: 13206 }, { call_key: 'C09', client_id: 13206 },
            { call_key: 'C15', client_id: 55178 }, { call_key: 'C20', client_id: 55178 },
        ],
        raw_telphin_calls: [talk('C01', 60), talk('C05', 104), talk('C09', 39, false), talk('C15', 43), talk('C20', 78)],
    };
    return { supabase: { from: (table: string) => {
        const q: any = new Proxy({}, { get: (_t, key) => key === 'then'
            ? (ok: any) => ok({ data: rows[table] ?? [], error: null })
            : key === 'upsert' ? (r: any[]) => { h.saved = r; return Promise.resolve({ error: null }); } : () => q });
        return q;
    } } };
});
import { computeTaskResults } from '@/lib/sales-rop/task-result';

it('звонок из карточки клиента засчитан задаче развития, дважды не считается', async () => {
    await computeTaskResults('2026-12-15');
    const byOrder = new Map(h.saved.map((r) => [r.order_id, r]));
    expect(byOrder.get(44783)).toMatchObject({ calls_count: 2, call_seconds: 164, result_status: 'confirmed_contact', call_source: 'client' });
    expect(byOrder.get(44139)).toMatchObject({ calls_count: 2, call_seconds: 121 });
});
