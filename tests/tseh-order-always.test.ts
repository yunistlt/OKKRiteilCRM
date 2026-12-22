import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Распоряжение владельца 22.12.2026: оплаченный заказ появляется в ЦехУспехе в любом случае.
 * Повод — заказ 900552: 26 дней стоял в очереди с ошибкой, и никто об этом не знал.
 */
const h = vi.hoisted(() => ({ inn: null as string | null, docFails: false, inserted: [] as any[] }));

vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            const q: any = {
                select: () => q, eq: () => q,
                maybeSingle: async () => ({ data: table === 'orders' ? { order_id: 900000001, number: '900001', manager_id: null, raw_payload: { totalSumm: 100 } } : null }),
                insert: async (row: any) => { h.inserted.push(row); return { error: null }; },
            };
            return q;
        },
    },
}));
vi.mock('@/lib/own-crm/documents', () => ({
    orderDocumentData: async () => {
        if (h.docFails) throw new Error('каталог не ответил');
        return { items: [{ name: 'Шкаф', quantity: 1, price: 100, productId: '5' }], payerCompany: 'ООО Тест' };
    },
}));
vi.mock('@/lib/own-crm/tseh-production-notes', () => ({ productionComment: async () => 'текст' }));
vi.mock('@/lib/own-crm/inn-gate', async (orig) => ({ ...(await orig<any>()), orderInn: async () => h.inn }));
vi.mock('@/lib/notify/send', () => ({ sendNotification: vi.fn() }));
vi.mock('@/lib/payments/production', () => ({ PRODUCTION_STATUS: 'send-assembling' }));

import { queueOrderForProduction } from '@/lib/own-crm/tseh-outbox';
import { pushProductionQueue, recoverLostOrders, stuckToReport } from '@/lib/own-crm/tseh-push';

/** База: отвечает на запросы по их тексту и запоминает правки очереди. */
function fakeSql(rows: any[]) {
    const updates: { text: string; values: any[] }[] = [];
    const sql: any = async (parts: TemplateStringsArray, ...values: any[]) => {
        const text = parts.join('?').replace(/\s+/g, ' ').trim();
        if (text.startsWith('UPDATE')) { updates.push({ text, values }); return []; }
        if (text.includes('FROM orders o')) { sql.lostQuery = { text, values }; return []; }
        if (text.includes('processed_at IS NULL')) return rows;
        return [];
    };
    sql.json = (v: any) => v;
    sql.updates = updates;
    return sql;
}
const row = (over: any = {}) => ({
    id: 1, order_number: '900001', order_id: 900000001, items: [], total_summ: '100', customer_inn: null,
    created_at: '2026-11-26T13:10:45Z', error: null, manager_comment: null, ...over,
});

beforeEach(() => {
    h.inn = null; h.docFails = false; h.inserted = [];
    process.env.TSEH_API_URL = 'https://tseh.test'; process.env.TSEH_API_KEY = 'k';
});

describe('постановка в очередь', () => {
    it('без ИНН заказ уходит, а менеджер видит предупреждение', async () => {
        const res = await queueOrderForProduction(900000001);
        expect(res).toMatchObject({ queued: true, alreadyQueued: false });
        expect((res as any).warning).toContain('без заказчика');
        expect(h.inserted).toHaveLength(1);
    });

    it('данные не собрались — заказ всё равно в очереди', async () => {
        h.docFails = true; h.inn = '5315005668';
        expect(await queueOrderForProduction(900000001)).toMatchObject({ queued: true });
        expect(h.inserted[0]).toMatchObject({ order_number: '900001', items: [], customer_inn: '5315005668' });
    });
});

describe('отправка в ЦехУспех', () => {
    const answer = (body: any, status = 200) => {
        const f = vi.fn(async () => new Response(JSON.stringify(body), { status }));
        vi.stubGlobal('fetch', f);
        return f as any;
    };

    it('принят не полностью — номер записан, заказ остаётся в очереди', async () => {
        answer({ tsehOrderNo: '7060', incomplete: 'не передался заказчик' });
        const sql = fakeSql([row()]);
        expect(await pushProductionQueue(sql)).toMatchObject({ incomplete: 1, accepted: 0 });
        const last = sql.updates.at(-1);
        expect(last.values).toEqual(['7060', 'не передался заказчик', 1]);
        expect(last.text).not.toContain('processed_at');
    });

    it('после отказа уходит свежий ИНН и дата передачи', async () => {
        h.inn = '5315005668';
        const f = answer({ tsehOrderNo: '7060' });
        const sql = fakeSql([row({ error: 'не передался заказчик' })]);
        expect(await pushProductionQueue(sql)).toMatchObject({ accepted: 1 });
        const sent = JSON.parse(f.mock.calls.at(-1)[1].body);
        expect(sent).toMatchObject({ customerInn: '5315005668', queuedAt: '2026-11-26T13:10:45.000Z' });
        expect(sent.items).toHaveLength(1);
    });
});

describe('потерянные и застрявшие', () => {
    it('ищем только среди заказов ОКК, а не архива RetailCRM', async () => {
        const sql = fakeSql([]);
        await recoverLostOrders(sql);
        expect(sql.lostQuery.values).toContain(900_000_000);
        expect(sql.lostQuery.text).not.toContain('is_own');
    });

    it('сообщаем через час и дальше раз в день в 10:00 МСК', () => {
        const at = (iso: string) => ({ created_at: iso });
        const fresh = at('2026-12-22T07:40:00Z'), hour = at('2026-12-22T07:30:00Z'), old = at('2026-11-26T13:10:00Z');
        expect(stuckToReport([fresh, hour, old], new Date('2026-12-22T09:00:30Z'))).toEqual([fresh, hour]);
        expect(stuckToReport([old], new Date('2026-12-22T07:00:30Z'))).toEqual([old]);
        expect(stuckToReport([old, hour], new Date('2026-12-22T07:06:00Z'))).toEqual([]);
    });
});
