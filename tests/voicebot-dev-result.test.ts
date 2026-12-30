/** Итог звонка Василисы своему клиенту: заявка, сообщение менеджеру, «не звоните». */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ events: [] as any[], leads: [] as any[], notes: [] as string[], updates: [] as any[], call: null as any, saved: [] as any[], notes2: [] as any[], relation: null as any, tables: {} as Record<string, any[]>, wrong: [] as string[], history: [] as any[] }));

vi.mock('@/lib/client-contact', () => ({
    todayMsk: (now = new Date()) => new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10),
    clientRelationKey: async () => '7701234567',
    saveContactNote: async (x: any) => { s.notes2.push(x); return { relationUpdated: true }; },
}));

vi.mock('@/lib/own-crm/client-new-contact', async (orig) => {
    const real: any = await orig();
    return {
        ...real,
        addClientNumber: async (id: number, x: any, actor: any) => { s.saved.push({ id, ...x, by: actor.name }); return { phone: real.cleanPhone(x.phone), already: x.phone.endsWith('2233') }; },
        addClientEmail: async (id: number, x: any) => { s.saved.push({ id, ...x }); return { email: x.email, already: false }; },
    };
});

vi.mock('@/lib/own-crm/wrong-phone', () => ({
    setWrongPhone: async (_id: number, phone: string) => { s.wrong.push(phone); },
    loadWrongPhones: async () => s.wrong,
}));
vi.mock('@/lib/own-crm/client-history', () => ({ writeClientHistory: async (id: number, rows: any[]) => { s.history.push({ id, field: rows[0].field }); } }));
vi.mock('@/lib/client-dev-managers', () => ({ getClientDevManagerIds: async () => new Set([139]) }));
vi.mock('@/lib/notify/send', () => ({ sendNotification: async (_c: string, text: string) => { s.notes.push(text); } }));
vi.mock('@/lib/retailcrm/leads', () => ({ createBotDevLead: async (p: any) => { s.leads.push(p); return { id: 5, number: '900777', managerId: p.managerId ?? 98 }; } }));
vi.mock('@/lib/sales-rop/missed-calls', () => ({
    addEvent: async (kind: string, managerId: number | null, _at: string, _o: any, payload: any) => { s.events.push({ kind, managerId, payload }); return 1; },
    loadMissedSettings: async () => ({}),
    spamMarkOf: async () => null,
}));
vi.mock('@/lib/sales-rop/voicebot', () => ({
    freeExtensions: async (x: string[]) => ({ free: x, checked: true }),
    loadClientHours: async () => ({ from: 9, to: 18 }),
    loadTransferRoutes: async () => ({ sales: ['105'], complaint: ['118'], shipping: ['117'] }),
    gptCost: async (g: any) => (g ? { gpt_model: g.model, gpt_seconds: g.seconds, gpt_cost_usd: 0.1 } : {}),
    loadStaff: async () => [],
    withStaff: (r: any) => r,
    isSalesExtension: async (e: string) => e === '105' || e === '120',
    leadOwner: async (e: string) => (e === '120' ? { managerId: 98, reason: '' } : null),
}));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            const q: any = { patch: null, once: false };
            for (const m of ['select', 'eq', 'gte', 'in', 'not', 'order']) q[m] = () => q;
            // limit(1) в журнале — «итог уже записан?»: в этих проверках всегда нет.
            q.limit = (n: number) => { q.once = n === 1; return q; };
            q.update = (patch: any) => { q.patch = patch; s.updates.push({ table, patch }); return q; };
            q.maybeSingle = async () => ({
                data: table === 'managers' ? { id: 249 } : table === 'sales_client_relation' ? s.relation : table === 'sales_rop_now_event' ? s.call : null,
                error: null,
            });
            q.then = (ok: any, no: any) => Promise.resolve({ data: q.patch || q.once ? [] : (s.tables[table] ?? []), error: null }).then(ok, no);
            return q;
        },
    },
}));

const { saveDevBotResult } = await import('@/lib/sales-rop/voicebot-dev');
// Клиент ответил: иначе звонок считается неудачным и идёт поиск следующего номера.
const input = (over: any) => ({ taskId: 10, outcome: 'done', seconds: 20, facts: {}, dialog: [{ who: 'client', text: 'Слушаю' }], ...over }) as any;

beforeEach(() => {
    s.events = []; s.leads = []; s.notes = []; s.updates = []; s.saved = []; s.notes2 = []; s.relation = null; s.wrong = []; s.history = [];
    s.tables = { clients: [{ id: 7, inn: '7701234567' }] };
    s.call = { id: 10, kind: 'dev_bot_call', manager_id: 249, payload: { client_key: 'k', client_name: 'ООО Вектор', card_ids: [7], phone: '84951112233', phone_key: '4951112233', claimed_at: '2026-12-16T08:00:00Z' } };
});

describe('итог звонка своему клиенту', () => {
    it('соединила — заявка тому, кто взял трубку, сообщения нет', async () => {
        await saveDevBotResult(input({ outcome: 'transferred', answeredBy: '120', facts: { kind: 'client', product: 'шкаф' } }));
        expect(s.leads).toHaveLength(1);
        expect(s.leads[0]).toMatchObject({ managerId: 98, company: 'ООО Вектор' });
        expect(s.notes).toHaveLength(0);
    });
    it('нужна продукция, но не соединила — заявка и сообщение менеджеру клиента', async () => {
        await saveDevBotResult(input({ facts: { kind: 'client', product: 'шкаф', transfer: 'все заняты' } }));
        expect(s.leads[0].managerId).toBe(249);
        expect(s.notes[0]).toContain('900777');
    });
    it('обещала соединить, менеджер не взял трубку, потребность неясная — сообщение без заявки', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown', summary: 'может пригодиться шкаф', transfer: 'менеджер не взял трубку' } }));
        expect(s.leads).toHaveLength(0);
        expect(s.notes).toHaveLength(1);
        expect(s.notes[0]).toContain('обещали');
    });
    it('соединить не вышло, но просил не звонить — менеджера не зовём', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown', stop: 'не звоните', transfer: 'все заняты' } }));
        expect(s.notes).toHaveLength(0);
    });
    it('соединила по рекламации — заявки на продажу нет', async () => {
        await saveDevBotResult(input({ outcome: 'transferred', answeredBy: '118', facts: { kind: 'unknown' } }));
        expect(s.leads).toHaveLength(0);
    });
    it('поговорили, но не нужно — только запись в журнал', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown' } }));
        expect(s.events).toHaveLength(1);
        expect(s.leads.length + s.notes.length + s.updates.length + s.history.length).toBe(0);
    });
    it('просил не звонить — клиент снят с ритма, заявки нет', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown', stop: 'больше не звоните' } }));
        expect(s.updates[0]).toMatchObject({ table: 'sales_client_relation', patch: { muted: true } });
        expect(s.leads).toHaveLength(0);
    });
    it('говорил GPT — в итоге звонка секунды и стоимость; обычный голос — без них', async () => {
        await saveDevBotResult(input({ gpt: { model: 'gpt-live-1.1', seconds: 33 } }));
        await saveDevBotResult(input({}));
        expect(s.events[0].payload).toMatchObject({ gpt_seconds: 33, gpt_cost_usd: 0.1 });
        expect(s.events[1].payload).not.toHaveProperty('gpt_seconds');
    });
    it('не свой звонок — отдаём разбор перезвону по пропущенным', async () => {
        s.call = null;
        expect(await saveDevBotResult(input({}))).toBeNull();
    });
    it('продиктовали сотовый и имя — номер в карточку клиента, в итоге отмечено', async () => {
        await saveDevBotResult(input({ outcome: 'hung_up', facts: { kind: 'unknown', contact: 'Айрат Симаков', phone: '8 950 325 47 65' } }));
        expect(s.saved).toEqual([{ id: 7, phone: '8 950 325 47 65', name: 'Айрат Симаков', by: 'Василиса (голосовой помощник)' }]);
        const result = s.events.find((e) => e.kind === 'dev_bot_result');
        expect(result.payload.saved_contacts).toEqual(['+79503254765 — Айрат Симаков']);
    });
    it('продиктовали почту без имени — почта тому, кому звонили', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown', email: 'snab@vector.ru', name: 'Сергей' } }));
        expect(s.saved).toEqual([{ id: 7, email: 'snab@vector.ru', name: 'Сергей' }]);
    });
    it('номер уже есть или не номер вовсе — в итоге ничего не отмечаем', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown', phone: '84951112233' } }));
        await saveDevBotResult(input({ taskId: 11, facts: { kind: 'unknown', phone: 'сорок семь' } }));
        expect(s.events.filter((e) => e.kind === 'dev_bot_result').every((e) => !e.payload.saved_contacts)).toBe(true);
        expect(s.saved).toHaveLength(1);
    });
});

describe('номер не сработал', () => {
    // Номер из звонка уже в неудачных: итог записан раньше, чем ищем следующий.
    const failed = { outcome: 'no_answer', dialog: [], facts: null, phone_key: '4951112233' };
    it('есть другой номер — клиент снова в списке, заявки и сообщений нет', async () => {
        s.tables = { sales_rop_now_event: [failed], orders: [{ phone: '84951112233' }], client_contacts: [{ contact_id: 3 }], customers: [{ id: 3, phones: [{ number: '89272222222' }] }] };
        await saveDevBotResult(input({ outcome: 'no_answer', dialog: [] }));
        expect(s.events).toHaveLength(1);
        expect(s.updates).toEqual([{ table: 'sales_client_insight', patch: { dev_bot_called_at: null, dev_bot_rank: 1000 } }]);
        expect(s.leads.length + s.notes.length + s.history.length).toBe(0);
    });
    it('номеров не осталось — «Нет рабочего телефона» в карточку, в список не возвращаем', async () => {
        s.tables = { sales_rop_now_event: [failed], orders: [{ phone: '84951112233' }] };
        await saveDevBotResult(input({ outcome: 'no_answer', dialog: [] }));
        expect(s.history).toEqual([{ id: 7, field: 'Нет рабочего телефона' }]);
        expect(s.updates).toHaveLength(0);
    });
    it('не туда попали — номер помечен «не тот»', async () => {
        s.tables = { orders: [{ phone: '84951112233' }] };
        await saveDevBotResult(input({ facts: { kind: 'wrong' } }));
        expect(s.wrong).toEqual(['84951112233']);
        expect(s.history).toHaveLength(1);
    });
});

describe('договорились, когда созвониться', () => {
    const at = new Date('2026-12-21T10:00:00Z');
    it('назвал срок — дата в карточку, автор Василиса, заявки нет', async () => {
        await saveDevBotResult(input({ facts: { kind: 'unknown', callback: 'в конце февраля', callback_date: '2027-02-25', summary: 'пока не нужно' } }), at);
        expect(s.notes2).toEqual([expect.objectContaining({ clientId: 7, nextContactAt: '2027-02-25', author: 'Василиса (голосовой помощник)', managerId: null })]);
        expect(s.notes2[0].comment).toContain('в конце февраля');
        expect(s.leads).toHaveLength(0);
    });
    it('человек уже поставил дату в будущем — не трогаем', async () => {
        s.relation = { next_contact_at: '2027-01-15', next_contact_manual: true };
        await saveDevBotResult(input({ facts: { kind: 'unknown', callback_date: '2027-03-03' } }), at);
        expect(s.notes2).toHaveLength(0);
    });
    it('дата в прошлом, дальше года или не числом — не ставим', async () => {
        for (const [i, d] of ['2026-12-20', '2028-03-01', 'весной'].entries()) {
            await saveDevBotResult(input({ taskId: 20 + i, facts: { kind: 'unknown', callback_date: d } }), at);
        }
        expect(s.notes2).toHaveLength(0);
    });
    it('нужна продукция или просил не звонить — дату не ставим', async () => {
        await saveDevBotResult(input({ taskId: 30, facts: { kind: 'client', product: 'шкаф', callback_date: '2027-02-25' } }), at);
        await saveDevBotResult(input({ taskId: 31, facts: { kind: 'unknown', stop: 'не звоните', callback_date: '2027-02-25' } }), at);
        expect(s.notes2).toHaveLength(0);
    });
});

describe('номер и почта из разговора', async () => {
    const { cleanPhone, cleanEmail } = await vi.importActual<any>('@/lib/own-crm/client-new-contact');
    it('номер — к виду +7 и 10 цифр', () => {
        expect(cleanPhone('8 950 325-47-65')).toBe('+79503254765');
        expect(cleanPhone('+7 (495) 111-22-33')).toBe('+74951112233');
        expect(cleanPhone('9503254765')).toBe('+79503254765');
        expect(cleanPhone('325 47 65')).toBeNull();
    });
    it('почта — только похожая на адрес', () => {
        expect(cleanEmail(' Snab@Vector.ru ')).toBe('snab@vector.ru');
        expect(cleanEmail('снаб собака вектор')).toBeNull();
    });
});
