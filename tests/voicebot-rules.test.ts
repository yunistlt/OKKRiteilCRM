import { describe, expect, it } from 'vitest';
import { botSummary, dialNumber, pickBotTask, withoutBotCalls, type BotCandidate } from '@/lib/sales-rop/voicebot-rules';

const now = new Date('2026-12-14T08:00:00Z'); // 11:00 МСК
const base: BotCandidate = {
    id: 1, state: 'open', orderCreated: true, clientKnown: false, attempts: 0,
    firstMissedAt: '2026-12-14T07:50:00Z', lastMissedAt: '2026-12-14T07:50:00Z', botCalled: false,
};
const opts = { graceSeconds: 60, maxAgeMinutes: 120 };

describe('pickBotTask — кому звонит помощник', () => {
    it('новый номер, менеджер не набирал — берёт', () => {
        expect(pickBotTask([base], now, opts)?.id).toBe(1);
    });
    it('свой клиент, уже звонил бот, менеджер уже набирал, закрыта — не берёт', () => {
        expect(pickBotTask([{ ...base, clientKnown: true }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, orderCreated: false }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, botCalled: true }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, attempts: 1 }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, state: 'talked' }], now, opts)).toBeNull();
    });
    it('пауза после пропущенного и предел давности', () => {
        expect(pickBotTask([{ ...base, lastMissedAt: '2026-12-14T07:59:30Z' }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, lastMissedAt: '2026-12-14T05:00:00Z' }], now, opts)).toBeNull();
    });
    it('свежий — первым', () => {
        const pick = pickBotTask([base, { ...base, id: 2, lastMissedAt: '2026-12-14T07:55:00Z' }], now, opts);
        expect(pick?.id).toBe(2);
    });
});

describe('withoutBotCalls — разговор бота не закрывает задачу', () => {
    const bot = { claimedAt: '2026-12-14T08:00:00Z', endedAt: '2026-12-14T08:01:00Z' };
    const calls = [
        { direction: 'outgoing', started_at: '2026-12-14T08:00:10Z', duration_sec: 50 },
        { direction: 'outgoing', started_at: '2026-12-14T08:30:00Z', duration_sec: 120 },
        { direction: 'incoming', started_at: '2026-12-14T08:00:20Z', duration_sec: 30 },
    ] as any[];
    it('вырезает только исходящий в окне бота', () => {
        const left = withoutBotCalls(calls, [bot]);
        expect(left.map((c) => c.started_at)).toEqual(['2026-12-14T08:30:00Z', '2026-12-14T08:00:20Z']);
    });
    it('без бота — всё как было', () => {
        expect(withoutBotCalls(calls, [])).toHaveLength(3);
    });
});

describe('dialNumber и botSummary', () => {
    it('номер — 7 и десять цифр', () => {
        expect(dialNumber('+7 (912) 345-67-89')).toBe('79123456789');
        expect(dialNumber('89123456789')).toBe('79123456789');
        expect(dialNumber('123')).toBeNull();
    });
    it('итог для менеджера', () => {
        const b = { taskId: 1, claimedAt: '', endedAt: '', seconds: 20, outcome: 'done' as const, facts: { kind: 'client' as const, summary: 'нужен шкаф ЛВЖ' } };
        expect(botSummary(b)).toBe('Голосовой помощник поговорил: нужен шкаф ЛВЖ.');
        expect(botSummary({ ...b, facts: { kind: 'spam', summary: 'реклама сайта' } })).toContain('не клиент');
        expect(botSummary({ ...b, outcome: null })).toBe('Голосовой помощник сейчас звонит клиенту.');
        expect(botSummary(null)).toBeNull();
    });
});
