import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/notify/send', () => ({ sendNotification: vi.fn() }));

const { inboundGate, inboundDecision, SERVER_SILENT_MINUTES } = await import('@/lib/sales-rop/voicebot-inbound');

const now = new Date('2026-12-22T09:00:00Z');
const on = { enabled: true, extension: '121', max: 4 };
const fresh = new Date(now.getTime() - 60e3).toISOString();

describe('inboundGate — отдавать ли входящий Василисе', () => {
    it('включено, сервер на связи, есть место — ей', () => {
        expect(inboundGate(on, fresh, 1, now)).toEqual({ ok: true });
    });
    it('выключено — как раньше', () => {
        expect(inboundGate({ ...on, enabled: false }, fresh, 0, now).ok).toBe(false);
    });
    it('нет добавочного — как раньше', () => {
        expect(inboundGate({ ...on, extension: '' }, fresh, 0, now).ok).toBe(false);
    });
    it('сервер молчит дольше порога — как раньше', () => {
        const old = new Date(now.getTime() - (SERVER_SILENT_MINUTES + 1) * 60e3).toISOString();
        expect(inboundGate(on, old, 0, now).ok).toBe(false);
        expect(inboundGate(on, null, 0, now).ok).toBe(false);
    });
    it('занята под завязку — как раньше', () => {
        expect(inboundGate(on, fresh, 4, now).ok).toBe(false);
    });
});

describe('inboundDecision — что делать по итогу', () => {
    const base = { outcome: 'done' as const, answeredIsSales: false, known: false, service: null };
    it('нужна продукция — заявка', () => {
        expect(inboundDecision({ ...base, kind: 'client' })).toBe('lead');
    });
    it('свой клиент с вопросом, менеджер не взял — сообщение менеджеру', () => {
        expect(inboundDecision({ ...base, kind: 'question', known: true })).toBe('notify');
    });
    it('соединила своего клиента — ничего: разговор у менеджера', () => {
        expect(inboundDecision({ ...base, kind: 'client', known: true, outcome: 'transferred', answeredBy: '105', answeredIsSales: true })).toBe('nothing');
    });
    it('новый номер соединила с продавцом — заявка ему', () => {
        expect(inboundDecision({ ...base, kind: 'client', outcome: 'transferred', answeredBy: '105', answeredIsSales: true })).toBe('lead_to_answered');
    });
    it('новый номер соединила с логистом — не заявка', () => {
        expect(inboundDecision({ ...base, kind: 'question', outcome: 'transferred', answeredBy: '117', answeredIsSales: false })).toBe('nothing');
    });
    it('реклама с нового номера — пометка спама; со знакомого — ничего', () => {
        expect(inboundDecision({ ...base, kind: 'spam' })).toBe('spam');
        expect(inboundDecision({ ...base, kind: 'spam', known: true })).toBe('nothing');
    });
    it('заказ в производстве, специалист не ответил — сообщение ему, даже если клиент отключился молча', () => {
        const s = { ...base, known: true, service: 'shipping' };
        expect(inboundDecision({ ...s, kind: 'question' })).toBe('notify_specialist');
        expect(inboundDecision({ ...s, kind: undefined, outcome: 'hung_up' })).toBe('notify_specialist');
        expect(inboundDecision({ ...s, kind: undefined, outcome: 'failed' })).toBe('notify_specialist');
        expect(inboundDecision({ ...s, kind: 'question', outcome: 'transferred', answeredBy: '117' })).toBe('nothing');
        expect(inboundDecision({ ...s, kind: 'wrong' })).toBe('nothing');
        expect(inboundDecision({ ...s, kind: 'client' })).toBe('lead');
    });
    it('заказ в производстве, но просил своего менеджера — сообщение менеджеру, не логисту', () => {
        const s = { ...base, known: true, service: 'shipping', askedSales: true };
        expect(inboundDecision({ ...s, kind: 'question' })).toBe('notify');
        expect(inboundDecision({ ...s, kind: undefined, outcome: 'hung_up' })).toBe('notify');
        expect(inboundDecision({ ...s, kind: 'client' })).toBe('lead');
    });
    it('ошибся номером или непонятно — ничего', () => {
        expect(inboundDecision({ ...base, kind: 'wrong' })).toBe('nothing');
        expect(inboundDecision({ ...base, kind: 'unknown' })).toBe('nothing');
    });
});
