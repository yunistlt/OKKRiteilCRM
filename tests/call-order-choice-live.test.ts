/**
 * Заказ, указанный в окне звонка во время разговора (жалоба 11.12.2026).
 *
 * Пока разговор идёт, звонка нет в `raw_telphin_calls`, а привязка ссылается на
 * него внешним ключом. Выбор менеджера ложится в `call_order_choices` и
 * переносится в привязку, когда звонок придёт в базу.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const db: Record<string, Row[]> = {};

vi.mock('@/utils/supabase', () => {
    const from = (table: string) => {
        const filters: Array<(r: Row) => boolean> = [];
        let op: 'select' | 'update' = 'select';
        let patch: Row = {};
        const rows = () => (db[table] ??= []).filter((r) => filters.every((f) => f(r)));
        const q: any = {
            select: () => q,
            eq: (c: string, v: any) => { filters.push((r) => r[c] === v); return q; },
            ilike: (c: string, v: any) => { filters.push((r) => String(r[c]).toUpperCase() === String(v).toUpperCase()); return q; },
            is: (c: string, v: any) => { filters.push((r) => (r[c] ?? null) === v); return q; },
            neq: (c: string, v: any) => { filters.push((r) => r[c] !== v); return q; },
            limit: () => q,
            maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
            update: (p: Row) => { op = 'update'; patch = p; return q; },
            upsert: async (items: Row[], opts: { onConflict: string }) => {
                const keys = opts.onConflict.split(',');
                for (const item of items) {
                    if (table === 'call_order_matches'
                        && !(db.raw_telphin_calls ?? []).some((r) => r.telphin_call_id === item.telphin_call_id)) {
                        return { error: { message: 'violates foreign key constraint "fk_call_order_matches_call"' } };
                    }
                    const list = (db[table] ??= []);
                    const at = list.findIndex((r) => keys.every((k) => r[k] === item[k]));
                    if (at >= 0) list[at] = { ...list[at], ...item }; else list.push({ ...item });
                }
                return { error: null };
            },
            then: (resolve: any) => {
                if (op === 'update') rows().forEach((r) => Object.assign(r, patch));
                return resolve({ data: rows(), error: null });
            },
        };
        return q;
    };
    return { supabase: { from } };
});
vi.mock('@/lib/call-matching', () => ({ findOrderCandidatesByPhone: async () => [] }));
vi.mock('@/lib/ai-cache', () => ({ cachedAiResult: async () => null }));
vi.mock('@/lib/ai-usage', () => ({ AiAgent: {}, recordAiUsage: async () => null }));
vi.mock('@/utils/openai', () => ({ isOpenAIConfigured: () => false, getOpenAIClient: () => null }));
vi.mock('@/lib/email/classify', () => ({ cutForAi: (t: string) => t }));

import { bindCallStrict, bindCallToOrder, chooseOrderForCall, pendingOrderChoice } from '@/lib/call-binding';

const CALL = 'F3C5FF54C3824D1DBCE9E6D8163B2D74';

beforeEach(() => { for (const k of Object.keys(db)) delete db[k]; });

describe('заказ из окна звонка во время разговора', () => {
    it('привязка во время разговора больше не пропадает молча', async () => {
        await expect(bindCallToOrder({ callId: CALL, orderId: 53505, method: 'manual', reason: 'x' }))
            .rejects.toThrow(/Не удалось привязать/);
    });

    it('выбор сохраняется и переносится в привязку, когда звонок пришёл в базу', async () => {
        await chooseOrderForCall({ callId: CALL.toLowerCase(), orderId: 53505, by: 'Ирина Гордеева' });
        expect(await pendingOrderChoice(CALL)).toEqual({ orderId: 53505, by: 'Ирина Гордеева' });

        db.raw_telphin_calls = [{ telphin_call_id: CALL }];
        const bound = await bindCallStrict({ telphin_call_id: CALL, direction: 'incoming', from_number: '79001234567' });

        expect(bound).toEqual([53505]);
        expect(db.call_order_matches).toEqual([expect.objectContaining({
            telphin_call_id: CALL, retailcrm_order_id: 53505, match_type: 'manual',
        })]);
        expect(await pendingOrderChoice(CALL)).toBeNull();
    });
});
