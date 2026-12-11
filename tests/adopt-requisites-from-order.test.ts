/**
 * ИНН, который карточка клиента показывает из заказа, при сохранении заказа
 * переносится в карточку. Случай 11.12.2026: заказ №54010 ООО
 * «Проектинтертехника» — ИНН на экране был, а сохранить заказ было нельзя.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { state } = vi.hoisted(() => ({
    state: { card: null as any, order: null as any, ours: null as any, updates: [] as any[] },
}));

vi.mock('@/lib/own-crm/client-history', () => ({ writeClientHistory: async () => undefined }));

vi.mock('@/utils/supabase', () => {
    const chain = (rows: () => any[]) => {
        const c: any = {
            eq: () => c, is: () => c, in: () => c, filter: () => c, not: () => c, order: () => c, limit: () => c,
            maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
            then: (r: any) => r({ data: rows(), error: null }),
        };
        return c;
    };
    return {
        supabase: {
            from: (table: string) => ({
                select: () => chain(() => {
                    if (table === 'clients') return state.card ? [state.card] : [];
                    if (table === 'orders') return state.order ? [state.order] : [];
                    if (table === 'legal_entities') return state.ours ? [state.ours] : [];
                    return [];
                }),
                update: (row: any) => {
                    state.updates.push({ table, row });
                    return { eq: async () => ({ error: null }) };
                },
            }),
        },
    };
});

import { adoptRequisitesFromOrder } from '@/lib/own-crm/client-requisites';

beforeEach(() => {
    state.card = { company_name: 'ООО "Проектинтертехника"', inn: null, kpp: null };
    state.order = {
        number: '54010',
        contragent: { legalName: 'ООО «Проектинтертехника»', INN: '7804348753', KPP: '780201001' },
    };
    state.ours = null;
    state.updates = [];
});

describe('перенос реквизитов из заказа в карточку', () => {
    it('то же юрлицо — ИНН и пустые поля уходят в карточку', async () => {
        const result = await adoptRequisitesFromOrder(74726, 'Парфёнова Елена');
        expect(result).toEqual({ inn: '7804348753', problem: null });
        const row = state.updates.find((u) => u.table === 'clients')?.row;
        expect(row.inn).toBe('7804348753');
        expect(row.kpp).toBe('780201001');
        expect(row.requisites_updated_by).toBe('Парфёнова Елена');
    });

    it('заполненное в карточке не перетирает', async () => {
        state.card.kpp = '111111111';
        await adoptRequisitesFromOrder(74726, 'Парфёнова Елена');
        const row = state.updates.find((u) => u.table === 'clients')?.row;
        expect(row.kpp).toBeUndefined();
    });

    it('юрлицо в заказе другое — не переносит и объясняет', async () => {
        state.order.contragent.legalName = 'АО «Росхимзащита»';
        const result = await adoptRequisitesFromOrder(74726, 'Парфёнова Елена');
        expect(result.inn).toBeNull();
        expect(result.problem).toContain('Росхимзащита');
        expect(state.updates).toEqual([]);
    });

    it('в заказах ИНН нет — переносить нечего', async () => {
        state.order = null;
        expect(await adoptRequisitesFromOrder(74726, 'Парфёнова Елена')).toEqual({ inn: null, problem: null });
    });

    it('ИНН нашего юрлица в карточку клиента не пишет', async () => {
        state.card.company_name = 'ООО "ЗМК"';
        state.order.contragent = { legalName: 'ООО "ЗМК"', INN: '6324017492' };
        state.ours = { short_name: 'ООО «ЗМК»' };
        const result = await adoptRequisitesFromOrder(11550, 'Парфёнова Елена');
        expect(result.inn).toBeNull();
        expect(result.problem).toContain('наше юрлицо');
        expect(state.updates).toEqual([]);
    });
});
