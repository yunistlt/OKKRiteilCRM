import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildClientPrompt, checkPrep, dayErrors, fixSides, gateClosed, isQuote, mainErrors, parseCriteria, parseScenarios, parseTaskReason,
    passMark, pickClient, pickScenario, readVerdicts,
} from '@/lib/training/talk-rules';
import { clientDevReason } from '@/lib/sales-rop/client-dev-plan';
import { resolveTrainee } from '@/lib/training/trainee';
import { specFor } from '@/lib/sales-rop/settings-schema';
import { renderClientDevReview } from '@/lib/sales-rop/day-review';
import { formatClientDevLines } from '@/lib/sales-rop/format';

const h = vi.hoisted(() => ({
    settings: {} as Record<string, string>, dev: true, passed: false, rows: [] as any[], score: null as any, updates: [] as any[],
}));
vi.mock('@/lib/client-dev-managers', () => ({ isClientDevManager: async () => h.dev, getClientDevManagerIds: async () => new Set([139]) }));
vi.mock('@/lib/training/talk-score', () => ({ scoreTalk: async () => { if (h.score instanceof Error) throw h.score; return h.score; } }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from(table: string) {
            let patch: any = null;
            let passedOnly = false;
            let id: number | null = null;
            const result = () => {
                if (table === 'sales_rop_settings') return Object.entries(h.settings).map(([key, value]) => ({ key, value }));
                if (patch) { h.rows.find((r) => r.id === id).payload = patch; h.updates.push(patch); return null; }
                if (passedOnly) return h.passed ? [{ id: 1 }] : [];
                return id ? h.rows.find((r) => r.id === id) ?? null : h.rows;
            };
            const q: any = new Proxy({}, {
                get: (_t, key) => {
                    if (key === 'then') return (ok: any) => ok({ data: result(), error: null });
                    return (...a: any[]) => {
                        if (key === 'update') patch = a[0].payload;
                        if (key === 'eq' && a[0] === 'id') id = a[1];
                        if (key === 'eq' && a[0] === 'payload->>passed') passedOnly = true;
                        return q;
                    };
                },
            });
            return q;
        },
    },
}));

const sql = readFileSync('migrations/20261215_client_dev_talk_training.sql', 'utf8');
const setting = (key: string) => sql.match(new RegExp(`'${key}', (?:\\$txt\\$([\\s\\S]*?)\\$txt\\$|'([^']*)')`))!.slice(1).find((x) => x !== undefined)!;
const criteria = parseCriteria(setting('client_dev_talk_criteria'));
const scenarios = parseScenarios(setting('client_dev_talk_scenarios'));

describe('настройки урока', () => {
    it('восемь критериев, восемь сценариев, проходной балл — все восемь', () => {
        expect(criteria).toHaveLength(8);
        expect(scenarios).toHaveLength(8);
        expect(passMark(setting('client_dev_talk_pass'), criteria.length)).toBe(8);
        expect([passMark('', 8), passMark('0', 8), passMark('99', 8), passMark('6', 8)]).toEqual([8, 8, 8, 6]);
    });
    it('каждая настройка подписана и стоит в группе «Развитие клиентов»', () => {
        for (const key of Array.from(sql.matchAll(/^\('(client_dev_\w+)'/gm)).map((m) => m[1])) expect(specFor(key).group, key).toBe('Развитие клиентов');
    });
});

describe('клиент учебного звонка', () => {
    const reason = clientDevReason({
        client_key: '1', client_name: 'ЗАО «Малком»', client_manager_id: 1, sphere_name: 'Продажа сельхозтехники', orders_count: 18, total_summ: 6223528,
        days_since: 642, own_categories: ['Автокомплекты', 'Верстаки'], suggest_categories: ['Шкафы металлические', 'Сушильные стеллажи'],
        last_order_id: 1, last_order_number: '1', card_ids: [1], anna_reason: 'Много покупок.',
    });
    const r = parseTaskReason(reason);
    it('собирается из настоящей задачи дня', () => {
        expect(r.bought).toEqual(['Автокомплекты', 'Верстаки']);
        expect(r.suggest).toEqual(['Шкафы металлические', 'Сушильные стеллажи']);
        expect(r.sphere).toBe('Продажа сельхозтехники');
        expect(r.history).toMatch(/^18 покупок на 6.223.528 ₽, последняя 642 дн назад$/);
    });
    it('в роли не остаётся незаполненных мест ни в одном сценарии', () => {
        for (const s of scenarios) {
            const p = buildClientPrompt(setting('client_dev_talk_client_prompt'), s, { taskId: 1, cardId: 1, company: 'ЗАО «Малком»', contact: null, position: null, ...r }, 'Сушильные стеллажи');
            expect(p).not.toMatch(/[{}]/);
            expect(p).toContain('вам скоро понадобится: Сушильные стеллажи');
        }
    });
    it('сценарии идут по очереди, потом случайно и без повтора подряд', () => {
        expect([0, 1, 7].map((n) => pickScenario(8, n, n - 1))).toEqual([0, 1, 7]);
        for (let i = 0; i < 50; i += 1) expect(pickScenario(8, 20, 3)).not.toBe(3);
    });
    it('каждый раз новый клиент; кончились — самый давний', () => {
        const list = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
        expect(pickClient(list, ['a'])?.key).toBe('b');
        expect(pickClient(list, ['b', 'a', 'c', 'b'])?.key).toBe('a');
        expect(pickClient([], [])).toBeNull();
    });
});

describe('оценка', () => {
    const text = 'Менеджер: Здравствуйте, компания ЗМК. Есть ли у вас потребность на следующий год?\nКлиент: Нет.';
    const all = (over: Record<number, any>) => ({ items: criteria.map((_, i) => ({ n: i + 1, status: 'ok', why: 'да', ...over[i + 1] })) });
    it('не возникший критерий засчитан, но только с причиной', () => {
        expect(readVerdicts(all({ 6: { status: 'na', why: 'клиент не говорил, что занят' } }), criteria, text).done).toBe(8);
        expect(readVerdicts(all({ 6: { status: 'na', why: '' } }), criteria, text).done).toBe(7);
    });
    it('о чём модель промолчала — не выполнено', () => {
        expect(readVerdicts({ items: [] }, criteria, text).done).toBe(0);
    });
    it('выдуманной цитаты не показываем, настоящую — да', () => {
        const v = readVerdicts(all({
            3: { status: 'fail', said: 'Есть ли у вас потребность на следующий год', better: 'Что сейчас у вас в работе?' },
            4: { status: 'fail', said: 'У нас много товаров', better: 'Мы делаем верстаки и шкафы.' },
        }), criteria, text);
        expect(v.items[2].said).toBe('Есть ли у вас потребность на следующий год');
        expect(v.items[3].said).toBeNull();
        expect(mainErrors(v.items, 1)[0].n).toBe(3);
        expect(isQuote('нет', 'интернет')).toBe(false);
    });
    it('главные ошибки дня — самые частые, по одному примеру', () => {
        const fail = (n: number, said: string | null) => ({ n, criterion: 'x', status: 'fail' as const, why: 'w', said, better: 'b' });
        const e = dayErrors([{ client: 'А', items: [fail(7, null), fail(3, null)] }, { client: 'Б', items: [fail(3, 'есть ли')] }]);
        expect(e.map((x) => [x.best.n, x.times, x.client])).toEqual([[3, 2, 'Б'], [7, 1, 'А']]);
    });
    it('разбор дня и отчёт владельцу', () => {
        const score = readVerdicts(all({ 3: { status: 'fail', why: 'Закрытый вопрос.', said: 'Есть ли у вас потребность', better: 'Что сейчас у вас в работе?' } }), criteria, text);
        const body = renderClientDevReview([{ callId: '1', startedAt: '2026-12-15T08:56:00Z', seconds: 60, client: 'Малком', score }],
            { talks: 1, minutes: 1, firstTalk: '11:56', beforeLunch: 1, withTranscript: 1, inboundNoOrder: 0 }, 'Ярослав', '2026-12-15');
        expect(body).toContain('Вы сказали: «Есть ли у вас потребность»');
        expect(body).toContain('Как сказать: «Что сейчас у вас в работе?»');
        const row = { managerName: 'Ярослав', calls: 16, talks: 6, handedToday: 0, acceptedMonth: 0, amountMonth: 0 };
        const lines = formatClientDevLines([{ ...row, talkScore: { avg: 3.5, total: 8, calls: 6 }, training: { attempts: 2, best: 6, total: 8, admittedToday: false } }]).join('\n');
        expect(lines).toContain('средняя оценка разговоров 3,5 из 8 (оценено 6)');
        expect(lines).toContain('попыток 2, лучшая оценка 6 из 8 — ещё не допущен');
        expect(formatClientDevLines([row]).join('\n')).not.toContain('оценка');
    });
});

describe('кто говорит в расшифровке', () => {
    const swapped = 'Клиент: Добрый день, компания ЗМК, меня зовут Ярослав.\nМенеджер: Да, слушаю.';
    const right = 'Менеджер: Добрый день, компания ЗМК, меня зовут Ярослав.\nКлиент: Да, слушаю.';
    const silent = 'Менеджер: Тор-комплекс, добрый день.\nКлиент: Евгений Владимирович у вас?';
    it('перепутанные подписи меняет местами, верные не трогает', () => expect(fixSides([swapped, right])).toEqual([right, right]));
    it('без наших слов — как остальные звонки этого менеджера', () => {
        expect(fixSides([swapped, swapped, silent])[2]).toMatch(/^Клиент: Тор-комплекс/);
        expect(fixSides([right, right, silent])[2]).toBe(silent);
        expect(fixSides([silent])).toEqual([silent]);
    });
    it('подпись в цитату не попадает', () => {
        const v = readVerdicts({ items: [{ n: 1, status: 'fail', said: 'Менеджер: Тор-комплекс, добрый день.', better: 'x' }] }, ['a'], silent);
        expect(v.items[0].said).toBe('Тор-комплекс, добрый день.');
    });
});

describe('подготовка перед набором', () => {
    const client = { bought: ['Верстаки'], suggest: ['Шкафы металлические', 'Сушильные стеллажи', 'Муфельные печи'] };
    const good = { who: 'Аркадий, снабжение', categories: 'металлические шкафы и муфельную печь', question: 'Что сейчас у вас в работе?' };
    it('принимает своими словами', () => expect(checkPrep(good, client)).toEqual([]));
    it('закрытый вопрос, уже купленное и пустое имя — нет', () => {
        expect(checkPrep({ ...good, question: 'Есть ли у вас потребность?' }, client)).toHaveLength(1);
        expect(checkPrep({ ...good, question: 'Вам нужны ли шкафы?' }, client)).toHaveLength(1);
        expect(checkPrep({ ...good, categories: 'верстаки, шкафы металлические' }, client)).toHaveLength(1);
        expect(checkPrep({ who: '', categories: '', question: '' }, client)).toHaveLength(3);
    });
});

describe('допуск к плану дня', () => {
    it('закрывает только менеджеру развития, только с включённым и подключённым звонком', () => {
        const g = { enabled: true, voiceReady: true, isClientDev: true, passed: false };
        expect(gateClosed(g)).toBe(true);
        for (const x of [{ enabled: false }, { voiceReady: false }, { isClientDev: false }, { passed: true }]) expect(gateClosed({ ...g, ...x })).toBe(false);
    });

    beforeEach(() => {
        process.env.STT_WORKER_TOKEN = 'test';
        h.dev = true; h.passed = false; h.rows = []; h.updates = []; h.score = null;
        h.settings = Object.fromEntries(['client_dev_gate_enabled', 'client_dev_talk_pass', 'client_dev_talk_criteria', 'client_dev_talk_scenarios', 'client_dev_talk_client_prompt'].map((k) => [k, setting(k)]));
        h.settings.client_dev_voice_url = 'wss://example.test/trainer-voice';
    });
    it('не прошёл — закрыт; прошёл — открыт; звонок не подключён — работу не запираем', async () => {
        const { isPlanGated } = await import('@/lib/training/talk');
        expect(await isPlanGated(139)).toBe(true);
        h.passed = true;
        expect(await isPlanGated(139)).toBe(false);
        h.passed = false;
        h.settings.client_dev_voice_url = '';
        expect(await isPlanGated(139)).toBe(false);
        h.settings.client_dev_voice_url = 'wss://example.test/x';
        h.dev = false;
        expect(await isPlanGated(10)).toBe(false);
    });

    const dialog = [{ who: 'client' as const, text: 'Алло' }, { who: 'manager' as const, text: 'Завод ЗМК' }, { who: 'manager' as const, text: 'Что в работе?' }];
    const attempt = () => ({ id: 5, manager_id: 139, preview: false, created_at: '2026-12-16T08:00:00Z', payload: { status: 'waiting', scenario: 0, title: 'x', clientKey: '1', need: 'Столы', client: { company: 'А', contact: null, bought: ['Верстаки'], suggest: ['Столы', 'Печи'], sphere: null, history: null } } });
    it('роль отдаётся один раз; все критерии — допуск', async () => {
        const { claimTraining, finishTraining } = await import('@/lib/training/talk');
        h.rows = [attempt()];
        expect((await claimTraining(5))?.prompt).toContain('Столы');
        expect(await claimTraining(5)).toBeNull();
        h.score = { total: 8, done: 8, items: [] };
        await finishTraining({ id: 5, outcome: 'done', seconds: 60, dialog });
        expect(h.rows[0].payload).toMatchObject({ status: 'done', passed: true });
        expect(await finishTraining({ id: 5, outcome: 'done', seconds: 60, dialog })).toBe(false);
    });
    it('семь из восьми — не допуск; молчание и обрыв оценку не получают', async () => {
        const { claimTraining, finishTraining } = await import('@/lib/training/talk');
        h.score = { total: 8, done: 7, items: [] };
        h.rows = [attempt()];
        await claimTraining(5);
        await finishTraining({ id: 5, outcome: 'done', seconds: 60, dialog });
        expect(h.rows[0].payload.passed).toBe(false);
        for (const bad of [{ outcome: 'failed', dialog }, { outcome: 'hung_up', dialog: dialog.slice(0, 2) }]) {
            h.rows = [attempt()];
            await claimTraining(5);
            await finishTraining({ id: 5, seconds: 5, ...bad });
            expect(h.rows[0].payload.status).toBe('failed');
            expect(h.rows[0].payload.passed).toBeUndefined();
        }
    });
    it('модель не ответила — разговор сохранён, оценить можно ещё раз', async () => {
        const { claimTraining, finishTraining, scoreTraining } = await import('@/lib/training/talk');
        h.rows = [attempt()];
        h.score = new Error('сбой');
        await claimTraining(5);
        await finishTraining({ id: 5, outcome: 'done', seconds: 60, dialog });
        expect(h.rows[0].payload).toMatchObject({ status: 'scoring', dialog });
        h.score = { total: 8, done: 8, items: [] };
        await scoreTraining(5);
        expect(h.rows[0].payload.passed).toBe(true);
    });
});

it('чей урок: свой у менеджера развития, проверка у владельца, остальным нельзя', () => {
    const ids = new Set([139]);
    expect(resolveTrainee({ user: { role: 'client_dev', retail_crm_manager_id: 139 } }, ids)).toEqual({ managerId: 139, preview: false });
    expect(resolveTrainee({ user: { role: 'admin', retail_crm_manager_id: 999 } }, ids)).toEqual({ managerId: 139, preview: true });
    expect(resolveTrainee({ user: { role: 'manager', retail_crm_manager_id: 10 } }, ids)).toMatchObject({ status: 403 });
    expect(resolveTrainee(null, ids)).toMatchObject({ status: 401 });
});

it('учебный звонок не касается телефонии, карточки клиента, статистики и писем', () => {
    const src = readFileSync('lib/training/talk.ts', 'utf8') + readFileSync('app/api/telphin/training/route.ts', 'utf8');
    expect(src).not.toMatch(/@\/lib\/telphin|client_history_log|sales_rop_manager_day_stats|sendNotification|outgoing_emails/);
    const writes = Array.from(src.matchAll(/\.from\('(\w+)'\)\s*\.(insert|update|upsert|delete)/g)).map((m) => m[1]);
    expect(writes.length).toBeGreaterThan(0);
    expect(new Set(writes)).toEqual(new Set(['sales_rop_now_event']));
});

describe('ответ модели', () => {
    const ask = async (answers: any[]) => {
        vi.resetModules();
        const create = vi.fn(async () => ({ choices: [{ message: { content: JSON.stringify(answers.shift()) } }] }));
        vi.doMock('@/utils/openai', () => ({ isOpenAIConfigured: () => true, getOpenAIClient: () => ({ chat: { completions: { create } } }) }));
        vi.doMock('@/lib/ai-usage', () => ({ AiAgent: {}, recordAiUsage: async () => null }));
        const { scoreTalk } = await vi.importActual<typeof import('@/lib/training/talk-score')>('@/lib/training/talk-score');
        return { create, run: () => scoreTalk({ criteria: ['a', 'b'], text: 'Менеджер: да', about: {}, purpose: 'x' }) };
    };
    const ok = { status: 'ok', why: '', said: '', better: '' };
    it('неполный ответ не превращается в «не выполнено»: спрашиваем ещё раз, потом — ошибка', async () => {
        const part = { human: true, verdicts: { c1: ok } };
        const one = await ask([part, { human: true, verdicts: { c1: ok, c2: ok } }]);
        expect((await one.run())?.done).toBe(2);
        const two = await ask([part, part]);
        await expect(two.run()).rejects.toThrow('не по всем');
        expect(two.create).toHaveBeenCalledTimes(2);
    });
    it('живого человека не было — оценки нет', async () => expect(await (await ask([{ human: false }])).run()).toBeNull());
});
