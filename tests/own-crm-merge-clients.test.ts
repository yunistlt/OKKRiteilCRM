/**
 * Слияние карточек одного юрлица.
 *
 * Главное, что проверяем:
 * - ИНН доезжает до главной карточки. Уникальный индекс считает только
 *   неслитые карточки, поэтому дубль надо пометить ДО переноса — иначе база
 *   отклоняет запись, и компания остаётся без ИНН (09.10.2026);
 * - главная ничего своего не теряет, а всё, что было только у дубля, —
 *   заказы, контакты, история, задачи, дата следующего контакта — переезжает.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { db, fail } = vi.hoisted(() => ({
    db: {} as Record<string, any[]>,
    fail: { ordersUpdate: false },
}));

vi.mock('@/utils/supabase', () => {
    const keyOf: Record<string, string> = { sales_client_relation: 'client_key', sales_client_insight: 'client_key' };

    const make = (table: string) => {
        db[table] = db[table] ?? [];
        let picked: any[] = db[table];
        let patch: any = null;
        let removing = false;
        let inserting: any[] | null = null;

        const finish = () => {
            if (inserting) {
                db[table].push(...inserting);
                return { error: null };
            }
            if (removing) {
                db[table] = db[table].filter((r) => !picked.includes(r));
                return { error: null };
            }
            if (patch) {
                if (table === 'orders' && fail.ordersUpdate) return { error: { message: 'сбой базы' } };
                // Подобие уникального индекса `clients_inn_unique`.
                if (table === 'clients' && patch.inn) {
                    const clash = db.clients.some((r) => r.inn === patch.inn && !r.merged_into && !picked.includes(r));
                    if (clash) return { error: { code: '23505', message: 'clients_inn_unique' } };
                }
                const key = keyOf[table];
                if (key && patch[key] && db[table].some((r) => r[key] === patch[key] && !picked.includes(r))) {
                    return { error: { code: '23505', message: 'pkey' } };
                }
                for (const row of picked) Object.assign(row, patch);
                return { error: null };
            }
            return { data: picked, error: null, count: picked.length };
        };

        const api: any = {
            select: () => api,
            insert: (rows: any) => { inserting = Array.isArray(rows) ? rows : [rows]; return api; },
            update: (values: any) => { patch = values; return api; },
            delete: () => { removing = true; return api; },
            is: (col: string) => { picked = picked.filter((r) => !r[col]); return api; },
            not: () => api,
            in: (col: string, vals: any[]) => { picked = picked.filter((r) => vals.map(String).includes(String(r[col]))); return api; },
            filter: (expr: string, _op: string, val: any) => {
                if (expr === 'customer->>id') picked = picked.filter((r) => String(r.customer?.id) === String(val));
                return api;
            },
            eq: (col: string, val: any) => { picked = picked.filter((r) => String(r[col]) === String(val)); return api; },
            maybeSingle: async () => ({ data: picked[0] ?? null, error: null }),
            then: (res: any, rej: any) => Promise.resolve(finish()).then(res, rej),
        };
        return api;
    };

    return { supabase: { from: (table: string) => make(table) } };
});

import { cardPatch, isValidInn, mergeClients, fillCardInn } from '@/lib/own-crm/merge-clients';

const future = new Date(Date.now() + 20 * 86400_000).toISOString().slice(0, 10);

beforeEach(() => {
    fail.ordersUpdate = false;
    for (const key of Object.keys(db)) delete db[key];
    db.clients = [
        { id: 66493, company_name: 'ООО ТД «Пищевые технологии»', inn: null, bank: 'Сбербанк', manager_id: '10', merged_into: null, phones: ['111'], orders_count: 2, total_summ: 100 },
        { id: 12722, company_name: 'ООО «Торговый дом Пищевые технологии»', inn: '2309081489', bank: 'ВТБ', manager_id: '98', kpp: '230901001', merged_into: null, phones: ['222'], bad: true, orders_count: 1, total_summ: 50 },
    ];
    db.orders = [{ id: 1, customer: { id: 12722 }, raw_payload: { customer: { id: 12722 } } }];
    db.client_contacts = [
        { client_id: 66493, contact_id: 5 },
        { client_id: 12722, contact_id: 5 },
        { client_id: 12722, contact_id: 7 },
    ];
    db.client_history_log = [{ id: 1, client_id: 12722, field: 'Менеджер клиента' }];
    db.sales_rop_task = [{ id: 1, client_card_id: 12722 }];
    db.company_group_members = [{ client_id: 12722, group_id: 3 }];
    db.sales_client_relation = [
        { client_key: 'cust:66493', next_contact_at: null, muted: false, okved_code: null },
        { client_key: '2309081489', next_contact_at: future, muted: false, okved_code: '25.11' },
    ];
    db.sales_client_insight = [];
});

describe('слияние карточек', () => {
    it('переносит ИНН в главную карточку и помечает дубль', async () => {
        const result = await mergeClients(66493, 12722, 'тест');

        const main = db.clients.find((c) => c.id === 66493);
        const dup = db.clients.find((c) => c.id === 12722);

        expect(main.inn).toBe('2309081489');
        expect(dup.merged_into).toBe(66493);
        expect(dup.inn).toBeNull();
        expect(result.movedOrders).toBe(1);
        expect(db.orders[0].customer.id).toBe(66493);
        expect(db.orders[0].raw_payload.customer.id).toBe(66493);
    });

    it('главная не теряет своё, пустое дополняется из дубля', async () => {
        await mergeClients(66493, 12722, 'тест');
        const main = db.clients.find((c) => c.id === 66493);

        expect(main.bank).toBe('Сбербанк');
        expect(main.manager_id).toBe('10');
        expect(main.kpp).toBe('230901001');
        expect(main.phones).toEqual(['111', '222']);
        expect(main.bad).toBe(true);
        expect(main.orders_count).toBe(3);
        expect(main.total_summ).toBe(150);
    });

    it('переносит контакты, историю, задачи и группу компаний', async () => {
        const result = await mergeClients(66493, 12722, 'тест');

        expect(result.movedContacts).toBe(1);
        expect(db.client_contacts.filter((c) => c.client_id === 66493).map((c) => c.contact_id).sort()).toEqual([5, 7]);
        expect(db.client_history_log.find((h) => h.id === 1).client_id).toBe(66493);
        expect(db.client_history_log.some((h) => h.client_id === 66493 && h.field === 'Объединение карточек')).toBe(true);
        expect(db.sales_rop_task[0].client_card_id).toBe(66493);
        expect(db.company_group_members[0].client_id).toBe(66493);
    });

    it('дата следующего контакта и обогащение не пропадают при смене ключа', async () => {
        await mergeClients(66493, 12722, 'тест');
        const row = db.sales_client_relation.find((r) => r.client_key === '2309081489');

        expect(row.next_contact_at).toBe(future);
        expect(row.okved_code).toBe('25.11');
        expect(db.sales_client_relation.some((r) => r.client_key === 'cust:66493')).toBe(false);
    });

    it('сбой с заказом останавливает слияние до пометки дубля', async () => {
        fail.ordersUpdate = true;
        await expect(mergeClients(66493, 12722, 'тест')).rejects.toThrow('не переехал');
        expect(db.clients.find((c) => c.id === 12722).merged_into).toBeNull();
    });

    it('без отметки реквизитов при массовом слиянии', async () => {
        await mergeClients(66493, 12722, 'скрипт', { stampRequisites: false });
        expect(db.clients.find((c) => c.id === 66493).requisites_updated_at).toBeUndefined();
    });

    it('не сливает карточку саму с собой', async () => {
        await expect(mergeClients(66493, 66493)).rejects.toThrow('одна и та же');
    });

    it('не трогает уже слитую карточку без явной доделки', async () => {
        db.clients[1].merged_into = 66493;
        await expect(mergeClients(66493, 12722)).rejects.toThrow('уже слита');
        await expect(mergeClients(66493, 12722, 'скрипт', { finishMerged: true })).resolves.toMatchObject({ movedOrders: 1 });
    });
});

describe('ИНН из заказов в карточку', () => {
    it('пишет только в пустое поле и переносит снимок отношений', async () => {
        db.clients[1].inn = null;
        expect(await fillCardInn(66493, '2309081489', 'скрипт')).toBe(true);
        expect(db.clients[0].inn).toBe('2309081489');
        expect(await fillCardInn(66493, '7707083893', 'скрипт')).toBe(false);
        expect(db.clients[0].inn).toBe('2309081489');
    });

    it('проверяет контрольные цифры', () => {
        expect(isValidInn('7707083893')).toBe(true);
        expect(isValidInn('500100732259')).toBe(true);
        expect(isValidInn('7800000000')).toBe(false);
        expect(isValidInn('0000000000')).toBe(false);
        expect(isValidInn('123')).toBe(false);
    });

    it('cardPatch не перезаписывает заполненное', () => {
        expect(cardPatch({ inn: '1', bank: 'А' }, { inn: '2', bank: 'Б', BIK: '044' })).toEqual({ BIK: '044' });
    });
});
