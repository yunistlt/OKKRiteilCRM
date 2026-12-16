/** Разговор мимо карточки («Сиблес», 16.12.2026): новый номер, набран с телефона. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ tables: {} as Record<string, any[]>, written: [] as any[], asked: [] as string[] }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            db.asked.push(table);
            const q: any = {};
            for (const m of ['select', 'eq', 'in', 'is', 'not', 'neq', 'gte', 'order', 'limit']) q[m] = () => q;
            q.maybeSingle = async () => ({ data: db.tables[table]?.[0] ?? null, error: null });
            q.upsert = async (rows: any[]) => { db.written.push(...rows); return { error: null }; };
            q.then = (ok: any) => ok({ data: db.tables[table] ?? [], error: null });
            return q;
        },
    },
}));

const { bindFreshCallsToPlan, bindLooseCalls, matchCallsToClients } = await import('@/lib/own-crm/client-loose-calls');

const call = { telphin_call_id: 'e2be', started_at: '2026-12-16T07:14:17+00:00', direction: 'outgoing', from_number: '12037*143', to_number: '+79025644738' };

beforeEach(() => {
    db.written = [];
    db.asked = [];
    db.tables = {
        managers: [{ telphin_extension: '143' }],
        raw_telphin_calls: [call],
        clients: [{ id: 11354, phones: ['8 (902) 564-47-38'] }],
        sales_rop_task: [{ client_card_id: 11354 }],
    };
});

describe('чей звонок', () => {
    it('номер узнаём в любом написании; входящий — по тому, кто звонил', () => {
        const phones = new Map([[1, ['8 (902) 564-47-38']]]);
        expect(matchCallsToClients([call], phones)).toEqual([{ call, clientId: 1 }]);
        const back = { ...call, direction: 'incoming', from_number: '79025644738', to_number: '143' };
        expect(matchCallsToClients([back], phones)).toHaveLength(1);
    });
    it('номер у двух клиентов или добавочный вместо номера — не угадываем', () => {
        expect(matchCallsToClients([call], new Map([[1, ['9025644738']], [2, ['9025644738']]]))).toEqual([]);
        expect(matchCallsToClients([{ ...call, to_number: '143' }], new Map([[1, ['143']]]))).toEqual([]);
    });
});

it('добавили номер — разговор привязан к клиенту временем разговора', async () => {
    expect(await bindLooseCalls(11354, 139, 'Ярослав')).toBe(1);
    expect(db.written[0]).toMatchObject({ call_key: 'E2BE', client_id: 11354, manager_id: 139, bound_at: call.started_at });
});

it('привязанный к клиенту или заказу звонок не трогаем', async () => {
    db.tables.client_call_bindings = [{ call_key: 'E2BE' }];
    expect(await bindLooseCalls(11354, 139, null)).toBe(0);
    db.tables.client_call_bindings = [];
    db.tables.call_order_matches = [{ telphin_call_id: 'E2BE' }];
    expect(await bindLooseCalls(11354, 139, null)).toBe(0);
    expect(db.written).toEqual([]);
});

it('свежий разговор уходит клиенту из плана; уже привязанный — без лишних запросов', async () => {
    expect(Array.from(await bindFreshCallsToPlan([call], 139, '2026-12-16'))).toEqual(['E2BE']);
    expect(db.written).toHaveLength(1);
    db.tables.client_call_bindings = [{ call_key: 'E2BE' }];
    db.asked = [];
    expect(Array.from(await bindFreshCallsToPlan([call], 139, '2026-12-16'))).toEqual(['E2BE']);
    expect(db.asked).toEqual(['client_call_bindings', 'call_order_matches']);
});
