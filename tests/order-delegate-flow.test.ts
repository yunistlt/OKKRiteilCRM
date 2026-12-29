/** Путь переданного заказа целиком: письмо Семёна, звонок Василисы, комментарий в заказ, повторы. Модель, почта и база — подменные. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    events: [] as any[], seq: 100, answers: [] as any[], asked: 0, users: [] as string[], sent: [] as any[], notes: [] as string[], jobs: [] as any[],
    noteFails: 0, log: new Set<string>(), queue: [] as any[], calls: [] as any[], letters: [] as any[], settings: {} as Record<string, string>, order: {} as any, deliver: true, stale: true, fresh: [] as any[], insight: { status: 'updated' } as any,
}));

vi.mock('@/utils/supabase', () => {
    const rowsOf = (t: string): any[] =>
        t === 'sales_rop_now_event' ? h.events
            : t === 'orders' ? [h.order]
                : t === 'call_order_link' ? h.calls
                : t === 'sales_rop_settings' ? Object.entries(h.settings).map(([key, value]) => ({ key, value }))
                    : t === 'raw_telphin_calls' ? h.calls
                        : t === 'order_email_sends' ? h.letters
                            : t === 'managers' ? [{ id: 98, first_name: 'Елена', last_name: 'П' }] : [];
    const val = (r: any, c: string) => (c.startsWith('payload->>') ? (r.payload?.[c.slice(10)] == null ? null : String(r.payload[c.slice(10)])) : r[c]);
    const from = (t: string) => {
        let act: (rows: any[]) => any[] = (x) => x;
        let made: any = null;
        const f: Array<(r: any) => boolean> = [];
        const run = () => (made ? [made] : act(rowsOf(t).filter((r) => f.every((x) => x(r)))));
        const q: any = {
            select: () => q, not: () => q, order: () => q, limit: () => q, or: () => q, is: () => q,
            gt: (c: string, v: any) => { f.push((r) => Number(val(r, c)) > Number(v)); return q; },
            eq: (c: string, v: any) => { f.push((r) => String(val(r, c)) === String(v)); return q; },
            in: (c: string, v: any[]) => { if (c === 'kind' || c === 'key') f.push((r) => v.includes(val(r, c))); return q; },
            gte: () => q,
            insert: (row: any) => { made = { id: h.seq += 1, created_at: new Date(T).toISOString(), ...row }; h.events.push(made); return q; },
            update: (patch: any) => { act = (rows) => { rows.forEach((r) => Object.assign(r, patch)); return rows; }; return q; },
            delete: () => { act = (rows) => { h.events = h.events.filter((e) => !rows.includes(e)); return rows; }; return q; },
            maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
            single: async () => ({ data: run()[0], error: null }),
            then: (ok: any) => ok({ data: run(), error: null }),
        };
        return q;
    };
    return { supabase: { from } };
});
vi.mock('@/utils/openai', () => ({
    isOpenAIConfigured: () => true,
    getOpenAIClient: () => ({ chat: { completions: { create: async (q: any) => { h.asked += 1; h.users.push(q.messages[1].content); return { model: 'm', usage: {}, choices: [{ message: { content: JSON.stringify(h.answers.shift()) } }] }; } } } }),
}));
vi.mock('@/lib/insight-agent', () => ({ runInsightAnalysisDetailed: async (id: number, o: any) => { h.fresh.push([id, o, h.asked]); return h.insight; } }));
vi.mock('@/lib/sales-rop/anna-day', () => ({ pickStaleSummaries: async (ids: number[]) => (h.stale ? ids : []) }));
vi.mock('@/lib/ai-usage', () => ({ AiAgent: { SEMEN: 'semen', VASILISA: 'vasilisa' }, recordAiUsage: async () => undefined }));
vi.mock('@/lib/system-jobs', () => ({ enqueueSystemJob: async (j: any) => { h.jobs.push(j); } }));
vi.mock('@/lib/own-crm/edit-order', () => ({ appendOrderNote: async (_id: number, note: string, who: string) => { if (h.noteFails-- > 0) throw new Error('база занята'); h.notes.push(`${who}: ${note}`); } }));
vi.mock('@/lib/orders/deliver-letter', () => ({
    LetterProblem: class extends Error {}, nextThreadSeq: async () => 1,
    deliverOrderLetter: async (l: any) => { if (!h.deliver) return { ok: false }; h.sent.push(l); h.log.add(l.clientKey); return { ok: true }; },
}));
vi.mock('@/lib/order-email-log', () => ({ findSendByClientKey: async (k: string) => (h.log.has(k) ? {} : null) }));
vi.mock('@/lib/templates/signature', () => ({ managerSignature: async () => null, withSignature: (x: string) => x }));
vi.mock('@/lib/templates/render', () => ({ buildOrderContext: async () => ({ greeting: 'Добрый день, Иван Петрович!' }) }));
vi.mock('@/lib/sales-rop/task-advisor', () => ({ loadOrderContext: async () => ({}), renderTaskBrief: () => 'ЗАКАЗ' }));
vi.mock('@/lib/sales-rop/mail-reply', () => ({ clientPart: (x: string) => x }));
vi.mock('@/lib/sales-rop/now', () => ({
    moscowDate: (d: Date) => new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10),
    loadStatusBlocks: async () => ({ work: 'work', done: 'off' }),
    loadNow: async () => ({ queue: h.queue, current: null }),
}));
vi.mock('@/lib/sales-rop/missed-calls', () => ({ loadMissedSettings: async () => ({ hours: { startHour: 9, endHour: 21 } }), spamMarkOf: async () => null }));
vi.mock('@/lib/sales-rop/workdays', () => ({ isWorkingDay: () => true, loadWorkCalendar: async () => ({}) }));
vi.mock('@/lib/sales-rop/voicebot', () => ({
    freeExtensions: async (x: string[]) => ({ free: x }), gptCost: async () => ({}), loadClientHours: async () => ({ from: 9, to: 18 }),
    loadStaff: async () => [], loadTransferRoutes: async () => ({ sales: ['105'], complaint: [], shipping: [] }), withStaff: (r: any) => r,
}));

const T = Date.parse('2026-12-23T09:00:00Z');
const now = new Date(T + 60e3);
const { claimOrderCall, delegateOrders, processDelegate, saveOrderCallResult } = await import('@/lib/sales-rop/delegate');

const give = async (agent: 'semen' | 'vasilisa', note?: string) => {
    const r = await delegateOrders({ managerId: 98, agent, orderIds: [5], notes: note ? { 5: note } : undefined, actor: 'lena', now });
    return { r, id: Number(h.jobs[h.jobs.length - 1]?.payload.delegateId) };
};
const results = () => h.events.filter((e) => e.kind === 'delegate_result');
const good = { decision: 'go', reason: '', subject: 'По шкафам', text: 'Мы считали для вас шкафы по заказу 900123. Подскажите, пожалуйста, какое решение вы приняли?', summary: 'спросили о решении' };

beforeEach(() => {
    Object.assign(h, {
        events: [], answers: [], asked: 0, users: [], sent: [], notes: [], jobs: [], noteFails: 0, log: new Set(), calls: [], letters: [], deliver: true, stale: true, fresh: [], insight: { status: 'updated' },
        settings: { now_delegate_semen: 'true', now_delegate_vasilisa: 'true', voicebot_enabled: 'true' },
        order: { order_id: 5, number: '900123', status: 'work', manager_id: 98, first_name: 'Иван', patronymic: 'Петрович', phone: '84951112233', email: 'ivan@client.ru', data_kontakta: '2026-12-23', items: [] },
        queue: [{ orderId: 5, orderNumber: '900123', kind: 'call', block: 'work', client: 'ООО Р', reason: 'Дата контакта сегодня', phone: '84951112233', email: 'ivan@client.ru' }],
    });
});

describe('Семён', () => {
    it('пишет, проверяет, отправляет один раз и оставляет комментарий', async () => {
        const { id } = await give('semen');
        h.answers = [good, good];
        await processDelegate(id, now);
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]).toMatchObject({ to: 'ivan@client.ru', clientKey: `delegate-${id}` });
        expect(h.sent[0].html).toMatch('Добрый день, Иван Петрович!');
        expect(h.notes).toEqual(['Семён: Отправил клиенту письмо на ivan@client.ru: спросили о решении.']);
        expect(results()[0].payload).toMatchObject({ ok: true, noted: true });
        await processDelegate(id, now);
        expect(h.sent).toHaveLength(1);
        expect(h.notes).toHaveLength(1);
    });
    it('комментарий не записался — повтор дописывает его, второго письма нет', async () => {
        const { id } = await give('semen');
        h.answers = [good, good];
        h.noteFails = 1;
        await expect(processDelegate(id, now)).rejects.toThrow('база занята');
        await processDelegate(id, now);
        expect(h.sent).toHaveLength(1);
        expect(h.notes).toHaveLength(1);
        expect(results()).toHaveLength(1);
    });
    it('выдуманная цена или запрет проверки — письмо не уходит, комментария нет', async () => {
        const a = await give('semen');
        h.answers = [good, { ...good, text: `${good.text} Отдадим за 45 000 рублей.` }];
        await processDelegate(a.id, now);
        expect(h.sent).toHaveLength(0);
        expect(results()[0].payload).toMatchObject({ ok: false });
        expect(h.notes).toHaveLength(0);
    });
    it('цена из комментария менеджера — можно, и он виден обеим проверкам', async () => {
        const { id } = await give('semen', 'напиши, что отдадим за 45 000 рублей');
        h.answers = [good, { ...good, text: `${good.text} Отдадим за 45 000 рублей.` }];
        await processDelegate(id, now);
        expect(h.sent).toHaveLength(1);
        expect(h.users.every((u) => u.includes('отдадим за 45 000 рублей'))).toBe(true);
    });
    it('менеджер перенёс дату, закрыл или отдал заказ — письма нет, модель не спрашиваем', async () => {
        for (const patch of [{ data_kontakta: '2026-12-30' }, { status: 'done' }, { manager_id: 10 }]) {
            h.events = [];
            h.order = { ...h.order, data_kontakta: '2026-12-23', status: 'work', manager_id: 98 };
            const { id } = await give('semen');
            Object.assign(h.order, patch);
            await processDelegate(id, now);
            expect(results()[0].payload.ok).toBe(false);
        }
        expect(h.asked).toBe(0);
        expect(h.sent).toHaveLength(0);
    });
    it('почта не приняла — ждём, а через три часа возвращаем менеджеру', async () => {
        const { id } = await give('semen');
        h.answers = [good, good];
        h.deliver = false;
        expect((await processDelegate(id, now)).status).toBe('wait');
        expect(results()).toHaveLength(0);
        await processDelegate(id, new Date(T + 4 * 3600e3));
        expect(results()[0].payload.text).toMatch('не успел за 3 часа');
    });
    it('выключили в настройках — не пишет', async () => {
        const { id } = await give('semen');
        h.settings.now_delegate_semen = 'false';
        await processDelegate(id, now);
        expect(h.asked).toBe(0);
        expect(results()[0].payload.ok).toBe(false);
    });
});

describe('Василиса', () => {
    const plan = { decision: 'go', reason: '', goal: 'Узнать решение', question: 'Что решили?', facts: ['Считали шкафы'], tell: '' };
    it('комментарий менеджера доходит до звонка', async () => {
        const { id } = await give('vasilisa', 'скажи, что готовы отгрузить в январе');
        h.answers = [{ ...plan, tell: 'Готовы отгрузить в январе' }];
        await processDelegate(id, now);
        expect(h.users[0]).toContain('<указание_менеджера>\nскажи, что готовы отгрузить в январе');
        expect(((await claimOrderCall(now)) as any).texts.live.prompt).toContain('Менеджер поручил сказать клиенту (обязательно передай, своими словами и точно по смыслу): Готовы отгрузить в январе');
    });
    it('перед подготовкой звонка сводка пересчитывается и по тендеру; сбой сводки звонок не срывает', async () => {
        h.insight = { status: 'failed', errorMessage: 'модель молчит' };
        const { id } = await give('vasilisa');
        h.answers = [plan];
        await processDelegate(id, now);
        expect(h.fresh).toEqual([[5, { anyStatus: true }, 0]]);
        expect((await claimOrderCall(now)).task).not.toBeNull();
    });
    it('событий после сводки не было — сводку не пересчитывает', async () => {
        h.stale = false;
        const { id } = await give('vasilisa');
        h.answers = [plan];
        await processDelegate(id, now);
        expect(h.fresh).toHaveLength(0);
        expect((await claimOrderCall(now)).task).not.toBeNull();
    });
    it('свежие записи менеджера и разговоры доходят до подготовки звонка', async () => {
        h.order.comments = '25.12.2026 Елена: перенос на 27 год';
        const { id } = await give('vasilisa');
        h.answers = [plan];
        h.calls = [];
        await processDelegate(id, now);
        expect(h.users[0]).toContain('25.12.2026 Елена: перенос на 27 год');
    });
    it('готовится, звонит один раз, пишет итог в заказ', async () => {
        const { id } = await give('vasilisa');
        expect((await claimOrderCall(now)).task).toBeNull();
        h.answers = [plan];
        await processDelegate(id, now);
        const c = await claimOrderCall(now);
        expect(c.task).toMatchObject({ kind: 'order', orderNumber: '900123', extension: '105' });
        expect((c as any).texts.live.prompt).toContain('Считали шкафы');
        expect((await claimOrderCall(now)).task).toBeNull();
        const input = { taskId: c.task!.id, outcome: 'done', seconds: 60, facts: { kind: 'client', summary: 'Оплатят в пятницу' }, dialog: [{ who: 'client', text: 'Да' }] } as any;
        expect(await saveOrderCallResult(input)).toEqual({ ok: true });
        await saveOrderCallResult(input);
        expect(h.notes).toEqual(['Василиса: Звонила клиенту. Оплатят в пятницу.']);
        expect(results()).toHaveLength(1);
        expect(results()[0].payload.ok).toBe(true);
    });
    const cutTalk = [{ who: 'client', text: 'Алло, слушаю' }, { who: 'bot', text: 'Звоню по поводу шкафа' }];
    const min = (m: number) => new Date(now.getTime() + m * 60e3);
    const cutCall = async () => {
        const { id } = await give('vasilisa');
        h.answers = [plan];
        await processDelegate(id, now);
        const c = await claimOrderCall(now);
        const input = { taskId: c.task!.id, outcome: 'hung_up', seconds: 29, facts: { kind: 'client' }, dialog: cutTalk, endedAt: now.toISOString() } as any;
        expect(await saveOrderCallResult(input)).toEqual({ ok: true });
        return input;
    };
    it('разговор оборвался — перезванивает через две минуты и продолжает, итог один', async () => {
        const input = await cutCall();
        await saveOrderCallResult(input);
        expect(h.events.filter((e) => e.kind === 'delegate_redial')).toHaveLength(1);
        expect(h.notes).toHaveLength(0);
        expect((await claimOrderCall(min(0.5))).task).toBeNull();
        const again = (await claimOrderCall(min(3))) as any;
        expect(again.task.id).not.toBe(input.taskId);
        expect(again.texts.live.prompt).toContain('Клиент: Алло, слушаю\nТы: Звоню по поводу шкафа');
        expect(again.texts.live.opening).toContain('разъединило');
        expect((await claimOrderCall(min(3))).task).toBeNull();
        await saveOrderCallResult({ taskId: again.task.id, outcome: 'done', seconds: 60, facts: { kind: 'client', summary: 'Берут' }, dialog: cutTalk } as any);
        expect(h.notes).toEqual(['Василиса: Звонила клиенту. Берут.']);
        expect(results()[0].payload.ok).toBe(true);
    });
    it('оборвалось дважды — дальше менеджер, разговором не считается', async () => {
        const input = await cutCall();
        const again = await claimOrderCall(min(3));
        await saveOrderCallResult({ ...input, taskId: again.task!.id });
        expect(results()[0].payload.ok).toBe(false);
        expect(h.notes[0]).toMatch('дважды оборвался');
        expect((await claimOrderCall(min(30))).task).toBeNull();
    });
    it('на перезвоне не взяли трубку — ещё одна попытка, потом менеджер', async () => {
        const input = await cutCall();
        const second = await claimOrderCall(min(3));
        h.events.forEach((e) => { if (e.kind === 'delegate_redial') e.created_at = min(-10).toISOString(); });
        await saveOrderCallResult({ ...input, taskId: second.task!.id, outcome: 'no_answer', facts: {}, dialog: [] });
        expect(results()).toHaveLength(0);
        expect((await claimOrderCall(min(5))).task).toBeNull();
        const third = (await claimOrderCall(min(12))) as any;
        expect(third.texts.live.prompt).toContain('Алло, слушаю');
        await saveOrderCallResult({ ...input, taskId: third.task.id, outcome: 'no_answer', facts: {}, dialog: [] });
        expect(results()[0].payload.ok).toBe(false);
        expect(h.notes).toEqual(['Василиса: Звонила клиенту: разговор оборвался, перезвонила — не дозвонилась. Позвоните сами.']);
    });
    it('после обрыва клиенту уже позвонили — не перезванивает, в заказе запись', async () => {
        await cutCall();
        h.calls = [{ telphin_call_id: 'x', direction: 'outgoing' }];
        expect((await claimOrderCall(min(3))).task).toBeNull();
        expect(h.notes[0]).toMatch('Перезванивать не стала');
    });
    it('перезвонить не успела за час — заказ менеджеру', async () => {
        await cutCall();
        expect((await claimOrderCall(min(70))).task).toBeNull();
        expect(results()[0].payload.ok).toBe(false);
        expect(h.notes[0]).toMatch('перезвонить не успела');
    });
    it('чужой звонок не трогает', async () => {
        expect(await saveOrderCallResult({ taskId: 1, outcome: 'done', seconds: 1, facts: {}, dialog: [] })).toBeNull();
    });
    it('клиенту уже позвонили — не звонит', async () => {
        const { id } = await give('vasilisa');
        h.answers = [plan];
        await processDelegate(id, now);
        h.calls = [{ telphin_call_id: 'x', direction: 'outgoing' }];
        expect((await claimOrderCall(now)).task).toBeNull();
        expect(results()[0].payload.ok).toBe(false);
    });
});

describe('передача', () => {
    it('повторное нажатие не заводит второго поручения', async () => {
        await give('semen');
        const { r } = await give('semen');
        expect(r).toEqual({ accepted: [], refused: [{ orderNumber: '900123', reason: 'уже передан' }] });
        expect(h.events.filter((e) => e.kind === 'delegate')).toHaveLength(1);
        expect(h.jobs).toHaveLength(1);
    });
    it('чужой заказ не передать', async () => {
        const r = await delegateOrders({ managerId: 98, agent: 'semen', orderIds: [777], actor: null, now });
        expect(r.accepted).toHaveLength(0);
        expect(h.jobs).toHaveLength(0);
    });
});
