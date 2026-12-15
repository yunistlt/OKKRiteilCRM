import { describe, expect, it } from 'vitest';
import { awaitingBot, botSummary, clientWorkHour, dialNumber, isBotTask, pickBotTask, transferTalk, withoutBotCalls, type BotCandidate } from '@/lib/sales-rop/voicebot-rules';

const now = new Date('2026-12-14T08:00:00Z'); // 11:00 МСК
const base: BotCandidate = {
    id: 1, state: 'open', orderCreated: true, clientKnown: false, attempts: 0,
    firstMissedAt: '2026-12-14T07:50:00Z', lastMissedAt: '2026-12-14T07:50:00Z', botCalled: false,
};
const opts = { graceSeconds: 60 };

describe('pickBotTask — кому звонит помощник', () => {
    it('новый номер, менеджер не набирал — берёт', () => {
        expect(pickBotTask([base], now, opts)?.id).toBe(1);
    });
    it('свой клиент, уже звонил бот, менеджер уже набирал, закрыта — не берёт', () => {
        expect(pickBotTask([{ ...base, clientKnown: true }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, botCalled: true }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, attempts: 1 }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, state: 'talked' }], now, opts)).toBeNull();
    });
    it('новый номер без заказа (с 13.12.2026) — тоже звонит Василиса', () => {
        expect(pickBotTask([{ ...base, orderCreated: false }], now, opts)?.id).toBe(1);
        expect(isBotTask({ orderCreated: false, clientKnown: false })).toBe(true);
        expect(isBotTask({ orderCreated: false, clientKnown: true })).toBe(false);
    });
    it('пауза после пропущенного; давность не ограничена (владелец 13.12.2026)', () => {
        expect(pickBotTask([{ ...base, lastMissedAt: '2026-12-14T07:59:30Z' }], now, opts)).toBeNull();
        expect(pickBotTask([{ ...base, lastMissedAt: '2026-11-23T08:00:00Z' }], now, opts)?.id).toBe(1);
    });
    it('у клиента нерабочее время — не берёт (11:00 МСК: Владивосток 18:00, Калининград 10:00)', () => {
        const hours = { graceSeconds: 60, clientHours: { from: 9, to: 18 } };
        expect(pickBotTask([{ ...base, clientShift: 7 }], now, hours)).toBeNull();
        expect(pickBotTask([{ ...base, clientShift: -1 }], now, hours)?.id).toBe(1);
        expect(pickBotTask([{ ...base, clientShift: null }], now, hours)?.id).toBe(1);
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
        expect(botSummary(b)).toBe('Василиса поговорила: нужен шкаф ЛВЖ.');
        expect(botSummary({ ...b, facts: { kind: 'spam', summary: 'реклама сайта' } })).toContain('не клиент');
        expect(botSummary({ ...b, outcome: null })).toBe('Василиса (голосовой помощник) сейчас звонит клиенту.');
        expect(botSummary(null)).toBeNull();
    });
});

describe('clientWorkHour — рабочее время у клиента', () => {
    const h = { from: 9, to: 18 };
    it('Москва 08:30 — рано, 09:00 — можно, 18:00 — поздно', () => {
        expect(clientWorkHour(0, new Date('2026-12-14T05:30:00Z'), h)).toBe(false);
        expect(clientWorkHour(0, new Date('2026-12-14T06:00:00Z'), h)).toBe(true);
        expect(clientWorkHour(0, new Date('2026-12-14T15:00:00Z'), h)).toBe(false);
    });
    it('Новосибирск +4: 10:00 МСК = 14:00 — можно; 15:00 МСК = 19:00 — нельзя', () => {
        expect(clientWorkHour(4, new Date('2026-12-14T07:00:00Z'), h)).toBe(true);
        expect(clientWorkHour(4, new Date('2026-12-14T12:00:00Z'), h)).toBe(false);
    });
    it('пояс не известен — решает рабочее время Москвы', () => {
        expect(clientWorkHour(null, new Date('2026-12-14T20:00:00Z'), h)).toBe(true);
    });
});

describe('рекламация и производство — тоже Василиса (владелец 13.12.2026)', () => {
    it('известный номер с рекламацией — задача Василисы; просто известный — нет', () => {
        expect(isBotTask({ orderCreated: false, clientKnown: true, service: 'complaint' })).toBe(true);
        expect(isBotTask({ orderCreated: false, clientKnown: true, service: null })).toBe(false);
        expect(pickBotTask([{ ...base, orderCreated: false, clientKnown: true, service: 'shipping' }], now, opts)?.id).toBe(1);
    });
});

describe('awaitingBot — новый номер менеджеру только после Василисы', () => {
    const o = { enabled: true };
    const t = { ...base, bot: null as any };
    it('Василиса ещё может позвонить — менеджер не видит', () => {
        expect(awaitingBot(t, now, o)).toBe(true);
    });
    it('помощник выключен, свой клиент, менеджер уже набирал — видит', () => {
        expect(awaitingBot(t, now, { ...o, enabled: false })).toBe(false);
        expect(awaitingBot({ ...t, clientKnown: true, orderCreated: false }, now, o)).toBe(false);
        expect(awaitingBot({ ...t, attempts: 1 }, now, o)).toBe(false);
    });
    it('Василиса вернула итог или сорвалась — видит; звонит сейчас — ждёт', () => {
        expect(awaitingBot({ ...t, bot: { claimedAt: '2026-12-14T07:58:00Z', outcome: 'no_answer' } }, now, o)).toBe(false);
        expect(awaitingBot({ ...t, bot: { claimedAt: '2026-12-14T07:58:00Z', outcome: null } }, now, o)).toBe(true);
        expect(awaitingBot({ ...t, bot: { claimedAt: '2026-12-14T07:40:00Z', outcome: null } }, now, o)).toBe(false);
    });
    it('старый пропущенный — тоже ждёт Василису', () => {
        expect(awaitingBot({ ...t, lastMissedAt: '2026-11-23T08:00:00Z' }, now, o)).toBe(true);
    });
});

describe('transferTalk — соединила ещё не значит поговорили', () => {
    // 14.12.2026: №900920 — клиент отключился через 8 секунд; в тот же день по другому номеру говорили три минуты.
    const bot = { claimedAt: '2026-12-14T06:01:30Z', endedAt: '2026-12-14T06:02:26Z', outcome: 'transferred' as const };
    const leg = (start: string, sec: number) => ({ telphin_call_id: start, direction: 'outgoing', started_at: start, duration_sec: sec });
    const later = new Date('2026-12-14T06:10:00Z');
    it('связь оборвалась сразу — не разговор, задача видна менеджеру', () => {
        expect(transferTalk(bot, [leg('2026-12-14T06:01:45Z', 49)], later)).toBe('dropped');
        expect(awaitingBot({ ...base, bot: { ...bot, talk: 'dropped' } }, later, { enabled: true })).toBe(false);
        expect(botSummary({ taskId: 1, ...bot, facts: {}, seconds: 41, talk: 'dropped' })).toContain('связь сразу оборвалась');
    });
    it('поговорили — разговор', () => {
        expect(transferTalk(bot, [leg('2026-12-14T06:01:45Z', 240)], later)).toBe('talked');
    });
    it('звонок ещё не подкачан — ждём полчаса, потом показываем', () => {
        expect(transferTalk(bot, [], later)).toBe('pending');
        expect(awaitingBot({ ...base, bot: { ...bot, talk: 'pending' } }, later, { enabled: true })).toBe(true);
        expect(transferTalk(bot, [], new Date('2026-12-14T06:40:00Z'))).toBe('dropped');
    });
    it('не соединяла — не про это', () => {
        expect(transferTalk({ ...bot, outcome: 'no_answer' }, [], later)).toBeNull();
    });
    it('менеджер перезвонил сразу после обрыва — это его звонок, не Василисы', () => {
        const own = leg('2026-12-14T06:03:00Z', 120);
        expect(withoutBotCalls([leg('2026-12-14T06:01:45Z', 49), own], [bot])).toEqual([own]);
    });
});
