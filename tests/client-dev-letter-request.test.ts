import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Владелец 15.12.2026: Ярослав писем не отправляет, только звонит. Письмо
 * клиенту шлёт ИИ ОКК по его заявке.
 */
const h = vi.hoisted(() => ({
    answers: [] as any[],
    asked: [] as string[],
    sent: [] as any[],
    call: {} as any,
    mailed: 0,
}));

vi.mock('@/utils/supabase', () => {
    const rows: Record<string, () => any> = {
        client_call_bindings: () => [{ call_key: 'A1', phone: '+79270000001', bound_at: '2026-12-15T08:00:00Z' }],
        raw_telphin_calls: () => [h.call],
        clients: () => ({ email: 'client@example.com', contact_email: null }),
        orders: () => [],
        managers: () => ({ telphin_extension: '143' }),
        assistant_actions: () => ({ id: 'x', manager_id: 139, status: 'pending', kind: 'email', payload: {} }),
    };
    return {
        supabase: {
            from(table: string) {
                const q: any = new Proxy({}, {
                    get: (_t, key) => key === 'then'
                        ? (ok: any) => ok({ data: rows[table]?.() ?? null, error: null })
                        : () => q,
                });
                return q;
            },
        },
    };
});
vi.mock('@/utils/openai', () => ({
    isOpenAIConfigured: () => true,
    getOpenAIClient: () => ({
        chat: { completions: { create: async (p: any) => {
            h.asked.push(p.messages[1].content);
            return { model: 'm', usage: {}, choices: [{ message: { content: JSON.stringify(h.answers.shift()) } }] };
        } } },
    }),
}));
vi.mock('@/lib/ai-usage', () => ({ AiAgent: {}, recordAiUsage: async () => null }));
vi.mock('@/lib/shtab/lvz', () => ({ catalogSearch: async () => ({ items: [{ name: 'Верстак', url: 'https://zmktlt.ru/v/', price: 1000, priceSource: 'live' }] }) }));
vi.mock('@/lib/webasyst', () => ({ enrichWithLivePrice: async (i: any) => i }));
vi.mock('@/lib/templates/signature', () => ({ managerSignature: async () => null, withSignature: (b: string) => b }));
vi.mock('@/lib/own-crm/client-activity', () => ({ clientContacts: async () => [] }));
vi.mock('@/lib/client-contact', () => ({
    ClientLetterProblem: class extends Error {},
    sendClientLetter: async (p: any) => { h.sent.push(p); return { duplicate: false }; },
}));
vi.mock('@/lib/email', () => ({ sendOrderEmail: async () => { h.mailed += 1; return { sent: true }; } }));
vi.mock('@/lib/telphin', () => ({ initiateManagerOutgoingCall: async () => ({}) }));
vi.mock('@/lib/client-dev-managers', () => ({ isClientDevManager: async (id: number) => id === 139 }));

import { sendDevLetter } from '@/lib/own-crm/dev-letter';
import { runAssistantAction } from '@/lib/assistant/run-action';

const send = (request: string) => sendDevLetter({ clientId: 1, managerId: 139, sentBy: 'Ярослав', request });

beforeEach(() => {
    h.answers = []; h.asked = []; h.sent = []; h.mailed = 0;
    h.call = { telphin_call_id: 'A1', recording_url: 'r', transcript: '' };
});

describe('заявка на письмо клиенту развития', () => {
    it('пустая заявка — письма нет', async () => {
        expect((await send('  ')).ok).toBe(false);
        expect(h.asked).toHaveLength(0);
    });
    it('просьба из заявки доходит до ИИ, и ссылка на сайт уходит без ожидания расшифровки', async () => {
        h.answers = [{ kind: 'site', what: 'ссылка на сайт' }];
        expect(await send('ссылку на сайт')).toMatchObject({ ok: true, to: 'client@example.com', items: 0 });
        expect(h.asked[0]).toContain('ссылку на сайт');
        expect(h.sent[0].html).toContain('https://zmktlt.ru/');
        expect(h.sent[0].sentBy).toBe('ИИ ОКК по заявке: Ярослав');
    });
    it('товары — подборкой с сайта', async () => {
        h.answers = [{ kind: 'catalog', what: 'верстаки', queries: ['верстак'] }, { pick: [1], subject: 'Верстаки', text: 'Спасибо.' }];
        expect(await send('верстаки с ценами')).toMatchObject({ ok: true, items: 1 });
        expect(h.sent[0].html).toContain('https://zmktlt.ru/v/');
    });
    it('расчёт или счёт — не письмо, а новый заказ', async () => {
        h.answers = [{ kind: 'request', what: 'счёт' }];
        const r = await send('пришлите счёт');
        expect(r.ok).toBe(false);
        expect((r as any).reason).toContain('Новый заказ');
        expect(h.sent).toHaveLength(0);
    });
    it('разговора не было — письма нет', async () => {
        h.call = { telphin_call_id: 'A1', recording_url: null, transcript: null };
        expect((await send('ссылку на сайт')).ok).toBe(false);
        expect(h.sent).toHaveLength(0);
    });
});

describe('письмо через помощника', () => {
    it('менеджеру развития закрыто', async () => {
        expect((await runAssistantAction('x', 139)).ok).toBe(false);
        expect(h.mailed).toBe(0);
    });
});
