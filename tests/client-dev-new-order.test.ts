import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Новый заказ менеджера развития (владелец 15.12.2026): пишет он только
 * потребность, а клиент, менеджер, статус и дата контакта ставятся сами —
 * поэтому заказ встаёт в «Мой день» менеджера клиента.
 */
const DEV = 139;
let tables: Record<string, any[]>;
const created: any[] = [];
const steps: any[] = [];

function query(table: string) {
    let rows = [...(tables[table] ?? [])];
    const b: any = {
        select: () => b, not: () => b, order: () => b, gte: () => b, limit: () => b,
        eq: (c: string, v: unknown) => { rows = rows.filter((r) => String(r[c]) === String(v)); return b; },
        in: (c: string, v: unknown[]) => { rows = rows.filter((r) => v.map(String).includes(String(r[c]))); return b; },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (ok: any) => ok({ data: rows, error: null }),
    };
    return b;
}

vi.mock('@/utils/supabase', () => ({ supabase: { from: query } }));
vi.mock('@/lib/client-dev-managers', () => ({ getClientDevManagerIds: async () => new Set([DEV]) }));
vi.mock('@/lib/own-crm/create-order', () => ({
    createManagerOrder: async (o: any) => { created.push(o); return { id: 900000999, number: '900999', site: 'x' }; },
}));
vi.mock('@/lib/own-crm/assign-manager', () => ({
    assignManagerForNewOrder: async (p: any) => ({ managerId: p.managerId ?? 10, reason: '' }),
}));
vi.mock('@/lib/own-crm/history-write', () => ({ insertOwnHistory: async (...a: any[]) => { steps.push(a); } }));
vi.mock('@/lib/own-crm/client-requisites', () => ({ loadClientRequisites: async () => ({ inn: '7701234567', legalName: 'ООО «Фермо»' }) }));
vi.mock('@/lib/own-crm/client-activity', () => ({ clientContacts: async () => [{ name: 'Иван Петров', phones: ['+79990000000'], email: null }] }));

const { createDevOrder } = await import('@/lib/own-crm/dev-handoff');
const actor = { managerId: DEV, name: 'Ярослав', role: 'client_dev' };
const NEED = 'Шкаф для баллонов, нужен расчёт';

beforeEach(() => {
    created.length = 0;
    steps.length = 0;
    tables = {
        clients: [{ id: 43091, company_name: 'Фермо', phones: ['+79001112233'], email: 'a@example.com', merged_into: null, manager_id: 98 }],
        managers: [{ id: 98, first_name: 'Елена', last_name: 'Парфёнова', active: true }, { id: 10, first_name: 'Ирина', last_name: '', active: true }],
        orders: [], order_history_log: [], client_call_bindings: [], sales_rop_settings: [],
    };
});

describe('новый заказ менеджера развития', () => {
    it('всё из карточки клиента, менеджер — менеджер клиента, дата контакта стоит', async () => {
        const r = await createDevOrder({ clientId: 43091, need: NEED, actor });
        expect(r).toMatchObject({ ok: true, number: '900999', toManagerName: 'Парфёнова Елена', warning: null });
        expect(created[0]).toMatchObject({
            customerId: 43091, companyName: 'Фермо', phone: '+79001112233', email: 'a@example.com',
            contactName: 'Иван Петров', managerId: 98, authorId: DEV,
        });
        expect(created[0].statusCode).toBeUndefined(); // «Новый» — по умолчанию
        expect(created[0].managerComment).toContain(NEED);
        expect(created[0].customFields.data_kontakta).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(JSON.parse(steps[0][1][0].newValue)).toMatchObject({ code: 'handed', woken_by: DEV, to: 98, client_id: 43091 });
    });

    it('телефон — тот, по которому говорили', async () => {
        tables.client_call_bindings = [{ client_id: 43091, manager_id: DEV, phone: '+79005556677' }];
        await createDevOrder({ clientId: 43091, need: NEED, actor });
        expect(created[0].phone).toBe('+79005556677');
    });

    it('менеджер клиента не работает — по общему правилу', async () => {
        tables.managers[0].active = false;
        expect(await createDevOrder({ clientId: 43091, need: NEED, actor })).toMatchObject({ ok: true, toManagerName: 'Ирина' });
    });

    it('без потребности заказ не создаётся', async () => {
        expect((await createDevOrder({ clientId: 43091, need: 'надо', actor })).ok).toBe(false);
        expect(created).toHaveLength(0);
    });

    it('повторная заявка за 30 дней не заводится', async () => {
        tables.orders = [{ order_id: 5, customer_id: 43091 }];
        tables.order_history_log = [{
            retailcrm_order_id: 5, field: 'dev_handoff', occurred_at: new Date().toISOString(),
            new_value: JSON.stringify({ code: 'handed', woken_by: DEV, to: 98, order_number: '900500' }),
        }];
        const r = await createDevOrder({ clientId: 43091, need: NEED, actor });
        expect(r.ok).toBe(false);
        expect((r as any).reason).toContain('900500');
        expect(created).toHaveLength(0);
    });

    it('другая роль так заказ не заводит', async () => {
        expect((await createDevOrder({ clientId: 43091, need: NEED, actor: { ...actor, managerId: 10 } })).ok).toBe(false);
    });
});
