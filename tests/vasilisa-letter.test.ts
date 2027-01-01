/** Письмо Василисы после звонка: без проверки GPT не уходит, лишнего не обещает, дважды не шлёт. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bouncedAddresses, letterAddress, letterDraft, letterHtml, letterKind, letterProblem, validEmail } from '@/lib/sales-rop/vasilisa-letter-rules';

const s = vi.hoisted(() => ({ sent: [] as any[], notes: [] as string[], asked: [] as any[], key: true, card: 'btr@mail.ru' as string | null, orders: [] as any[], answer: null as any }));
vi.mock('@/utils/openai', () => ({
    isOpenAIConfigured: () => s.key,
    getOpenAIClient: () => ({ chat: { completions: { create: async (q: any) => { s.asked.push(q); if (s.answer instanceof Error) throw s.answer; return s.answer; } } } }),
}));
vi.mock('@/utils/supabase', () => {
    const q: any = { maybeSingle: async () => ({ data: { email: s.card }, error: null }), limit: async () => ({ data: s.orders, error: null }) };
    for (const m of ['select', 'eq', 'is', 'not', 'order', 'like', 'gte']) q[m] = () => q;
    return { supabase: { from: () => q } };
});
vi.mock('@/lib/ai-usage', () => ({ AiAgent: {}, recordAiUsage: async () => {} }));
vi.mock('@/lib/system-jobs', () => ({ enqueueSystemJob: async () => null }));
vi.mock('@/lib/notify/send', () => ({ sendNotification: async (_c: string, t: string) => { s.notes.push(t); } }));
vi.mock('@/lib/client-contact', () => ({ sendClientLetter: async (p: any) => { s.sent.push(p); return { duplicate: false, appendedToSent: true }; } }));

const { processVasilisaLetter, reportBouncedLetters } = await import('@/lib/sales-rop/vasilisa-letter');
const NOW = new Date('2026-12-15T12:30:00Z');
const job = (over: any = {}) => ({
    taskId: 7, clientId: 8983, clientName: 'ООО Вектор', managerId: 13, kind: 'write', email: null, name: null,
    bought: 'Вы у нас в 2018 году покупали складские лотки.', dialog: [{ who: 'client', text: 'напишите на почту' }], calledAt: '2026-12-15T12:17:00Z', ...over,
}) as any;
const reply = (over: any = {}) => {
    const d = letterDraft({ kind: 'write', bought: job().bought, sameDay: true });
    return { model: 'm', choices: [{ message: { content: JSON.stringify({ decision: 'send', reason: '', ...d, ...over }) } }] };
};
beforeEach(() => { s.sent = []; s.notes = []; s.asked = []; s.key = true; s.card = 'btr@mail.ru'; s.orders = []; s.answer = reply(); });

describe('нужно ли письмо', () => {
    it('просил написать или ждёт каталог — да; потребность, соединение, «не звоните» — нет', () => {
        expect(letterKind('done', { letter: 'write' })).toBe('write');
        expect(letterKind('hung_up', { letter: 'catalog' })).toBe('catalog');
        expect(letterKind('done', { letter: 'catalog', kind: 'client' })).toBeNull();
        expect(letterKind('transferred', { letter: 'write' })).toBeNull();
        expect(letterKind('done', { letter: 'write', stop: 'не звоните' })).toBeNull();
        expect(letterKind('done', {})).toBeNull();
    });
    it('адрес с ошибкой распознавания не берём', () => {
        expect(validEmail('Info@Zavod.ru')).toBe('info@zavod.ru');
        for (const bad of ['', 'инфо@завод.ру', 'info zavod.ru', 'a@b', null]) expect(validEmail(bad)).toBeNull();
    });
});

describe('отправка', () => {
    it('уходит исправленный GPT текст, с подписью и каталогом', async () => {
        s.answer = reply({ subject: 'ЗМК: вы просили написать', reason: 'поправил тему' });
        expect((await processVasilisaLetter(job(), NOW)).status).toBe('sent');
        expect(s.sent[0]).toMatchObject({ to: 'btr@mail.ru', subject: 'ЗМК: вы просили написать', clientKey: 'vasilisa-letter-7' });
        expect(s.sent[0].html).toContain('/katalog');
        expect(s.asked[0].messages[1].content).toContain('напишите на почту');
    });
    it('продиктованный адрес важнее карточки', async () => {
        await processVasilisaLetter(job({ email: 'new@zavod.ru' }), NOW);
        expect(s.sent[0].to).toBe('new@zavod.ru');
    });
    it('GPT не подключён или не ответил — письмо ждёт, через сутки пишем менеджеру', async () => {
        s.key = false;
        expect((await processVasilisaLetter(job(), NOW)).status).toBe('wait');
        s.key = true; s.answer = new Error('503');
        expect((await processVasilisaLetter(job(), NOW)).status).toBe('wait');
        expect(s.notes).toHaveLength(0);
        expect((await processVasilisaLetter(job(), new Date('2026-12-16T13:00:00Z'))).status).toBe('manager');
        expect(s.notes).toHaveLength(1);
        expect(s.sent).toHaveLength(0);
    });
    it('GPT не пропустил, отказался или дописал цену — клиенту не уходит', async () => {
        for (const a of [reply({ decision: 'hold', reason: 'просил счёт' }), { model: 'm', choices: [{ message: { refusal: 'нет', content: null } }] }, reply({ text: `${letterDraft({ kind: 'write', sameDay: true }).text} Скидка 15%.` })]) {
            s.answer = a;
            expect((await processVasilisaLetter(job(), NOW)).status).toBe('manager');
        }
        expect(s.sent).toHaveLength(0);
        expect(s.notes[0]).toContain('просил счёт');
    });
    it('в карточке почты нет — берём из заказа с тем номером, на который звонили', async () => {
        s.card = null;
        s.orders = [{ phone: '78126144014', email: 'tender@zavod.ru' }, { phone: '+79627047331', email: 'nikolay@zavod.ru' }];
        // «info» — обрывок, который записало распознавание: адресом не считаем.
        expect((await processVasilisaLetter(job({ email: 'info', phone: '89627047331' }), NOW)).status).toBe('sent');
        expect(s.sent[0].to).toBe('nikolay@zavod.ru');
    });
    it('номера нет ни в одном заказе — самая свежая рабочая почта', () => {
        const list = [{ phone: '1', email: 'нет' }, { phone: '2', email: 'New@zavod.ru' }, { phone: '3', email: 'old@zavod.ru' }];
        expect(letterAddress({ orders: list, calledPhone: '89990000000' })).toBe('new@zavod.ru');
        expect(letterAddress({ orders: list })).toBe('new@zavod.ru');
        expect(letterAddress({ orders: [], calledPhone: '89990000000' })).toBeNull();
    });
    it('почта из заказа с тем же телефоном важнее карточки, чужой заказ — нет («Офис ПРО» 30.12.2026)', async () => {
        s.card = 'cea@defo.ru';
        s.orders = [{ phone: '83842901550', email: 'other@office-pro.ru' }, { phone: '89835956326', email: 'roman@office-pro.ru' }];
        await processVasilisaLetter(job({ phone: '+7 983 595-63-26' }), NOW);
        expect(s.sent[0].to).toBe('roman@office-pro.ru');
        await processVasilisaLetter(job({ phone: '89990000000' }), NOW);
        expect(s.sent[1].to).toBe('cea@defo.ru');
    });
    it('почты нет — сообщаем менеджеру, GPT не зовём', async () => {
        s.card = null;
        expect((await processVasilisaLetter(job(), NOW)).status).toBe('manager');
        expect(s.asked).toHaveLength(0);
    });
});

describe('возврат письма', () => {
    const body = (action = 'failed') => `Reporting-MTA: dns; forward102e.mail.yandex.net\n\nFinal-Recipient: rfc822; cea@defo.ru\nOriginal-Recipient: rfc822;cea@defo.ru\nAction: ${action}\nStatus: 5.1.1\n`;
    it('адрес берём только из отказа почтового сервера', () => {
        expect(bouncedAddresses('mailer-daemon@yandex.ru', body())).toEqual(['cea@defo.ru']);
        expect(bouncedAddresses('mailer-daemon@yandex.ru', body('delayed'))).toEqual([]);
        expect(bouncedAddresses('client@zavod.ru', body())).toEqual([]);
        expect(bouncedAddresses('mailer-daemon@yandex.ru', null)).toEqual([]);
    });
    it('вернулось письмо Василисы — пишем менеджеру; чужое письмо и обычная почта — молчим', async () => {
        const mail = [{ from_email: 'mailer-daemon@yandex.ru', body_text: body() }];
        s.orders = [{ client_key: 'vasilisa-letter-4609' }];
        expect(await reportBouncedLetters(mail, NOW)).toBe(1);
        expect(s.notes[0]).toContain('cea@defo.ru');
        s.orders = [];
        expect(await reportBouncedLetters(mail, NOW)).toBe(0);
        expect(await reportBouncedLetters([{ from_email: 'client@zavod.ru', body_text: 'привет' }], NOW)).toBe(0);
        expect(s.notes).toHaveLength(1);
    });
});

describe('текст', () => {
    it('обе заготовки сами проходят последнюю проверку', () => {
        for (const kind of ['write', 'catalog'] as const) {
            const d = letterDraft({ kind, name: 'Андрей', bought: job().bought, sameDay: false });
            expect(letterProblem(d, d)).toBeNull();
            expect(d.text).toContain('и прочее');
        }
    });
    it('чужая ссылка и разметка не проходят', () => {
        const d = letterDraft({ kind: 'write', sameDay: true });
        expect(letterProblem(d, { ...d, text: `${d.text} https://x.ru` })).not.toBeNull();
        expect(letterProblem(d, { ...d, text: `${d.text} [имя]` })).not.toBeNull();
        expect(letterHtml('a <b>\n\nв')).toBe('<p>a &lt;b&gt;</p><p>в</p>');
    });
});
