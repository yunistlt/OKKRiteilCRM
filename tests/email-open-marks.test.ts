/** Отметки «открыто» и «смотрел каталог» — в письме клиенту, но не в нашей копии. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sent: [] as string[], copies: [] as string[], updates: [] as any[] }));

vi.mock('nodemailer', async (original) => {
    const real: any = await original();
    const createTransport = () => ({ sendMail: async (m: any) => { h.sent.push(m.raw.toString()); } });
    return { ...real, default: { ...(real.default ?? real), createTransport }, createTransport };
});
vi.mock('@/lib/system-jobs', () => ({ safeEnqueueSystemJob: async () => ({ id: 1 }) }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        storage: { from: () => ({ upload: async (_p: string, raw: Uint8Array) => { h.copies.push(Buffer.from(raw).toString()); return { error: null }; } }) },
        from: (table: string) => ({
            update: (values: any) => {
                const q: any = { table, values, eq: (k: string, v: any) => { q[k] = v; return q; }, is: async (k: string) => { q.onlyEmpty = k; h.updates.push(q); return { error: null }; } };
                return q;
            },
        }),
    },
}));

import { letterToken, withOpenMarks } from '@/lib/email/open-marks';
import { letterMarks } from '@/lib/email/letter-marks';
import { markLetter } from '@/lib/email/open-marks-store';
import { GET } from '@/app/api/public/mail-open/[token]/route';

const T = '03f6d2fe-08b7-49f8-be07-bb3ba582b4c5';
const decode = (raw: string) => raw.split(/\r?\n\r?\n/).map((p) => {
    const body = p.split(/\r?\n--/)[0].replace(/\s/g, '');
    return /^[A-Za-z0-9+/=]{40,}$/.test(body) ? Buffer.from(body, 'base64').toString() : p.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
}).join('\n');

beforeEach(() => { h.sent.length = 0; h.copies.length = 0; h.updates.length = 0; });

describe('отметки в письме', () => {
    it('картинка и номер письма в каждой ссылке на каталог, остальные ссылки не тронуты', () => {
        const out = withOpenMarks('<a href="https://okk.zmksoft.com/katalog">1</a><a href="https://okk.zmksoft.com/katalog?p=старый">2</a><a href="https://zmktlt.ru">3</a>', T);
        expect(out.match(new RegExp(`/katalog\\?p=${T}"`, 'g'))).toHaveLength(2);
        expect(out).toContain('href="https://zmktlt.ru"');
        expect(out).toContain(`/api/public/mail-open/${T}"`);
    });

    it('в письме-странице (письма Елены) картинка стоит внутри страницы', () => {
        expect(withOpenMarks('<html><body><p>Привет</p></body></html>', T)).toMatch(/<img [^>]+><\/body><\/html>$/);
    });

    it('каждое место, откуда уходит письмо клиенту, ставит отметку', async () => {
        const { readFileSync } = await import('node:fs');
        for (const file of ['lib/email.ts', 'app/api/cron/lead-reminders/route.ts', 'app/api/widget/wishlist-email/route.ts']) {
            expect(readFileSync(file, 'utf8'), file).toContain('withOpenMarks(');
        }
        for (const file of ['lib/assistant/run-action.ts', 'lib/sales-bot/outreach.ts', 'lib/orders/deliver-letter.ts']) {
            expect(readFileSync(file, 'utf8'), file).toContain('recordOrderEmailSend(');
        }
    });

    it('клиенту — с отметкой, в «Отправленные» — без неё, номер письма один', async () => {
        vi.stubEnv('SMTP_USER', 'rop@zmktlt.ru');
        vi.stubEnv('SMTP_PASS', 'test');
        const { sendTrackedEmail } = await import('@/lib/email');
        const res = await sendTrackedEmail({ to: 'a@b.ru', subject: 'Тема', html: '<p>Привет</p><a href="https://okk.zmksoft.com/katalog">КАТАЛОГ</a>' });
        expect(res.sent).toBe(true);
        const id = res.messageId!.slice(1, 37);
        expect(decode(h.sent[0])).toContain(`/mail-open/${id}`);
        expect(decode(h.sent[0])).toContain(`/katalog?p=${id}`);
        expect(decode(h.copies[0])).toContain('/katalog"');
        expect(decode(h.copies[0])).not.toContain('mail-open');
        expect(decode(h.copies[0])).not.toContain('?p=');
        expect(h.copies[0]).toContain(res.messageId!);
    });
});

describe('каталог по умолчанию', () => {
    it('письмо без каталога уходит с каталогом — и клиенту, и в копию', async () => {
        vi.stubEnv('SMTP_USER', 'rop@zmktlt.ru');
        vi.stubEnv('SMTP_PASS', 'test');
        const { sendTrackedEmail } = await import('@/lib/email');
        const res = await sendTrackedEmail({ to: 'a@b.ru', subject: 'Тема', html: '<p>Добрый день!</p>' });
        expect(decode(h.sent[0])).toContain(`/katalog?p=${res.messageId!.slice(1, 37)}`);
        expect(decode(h.copies[0])).toContain('/katalog"');
    });
});

describe('запись отметки', () => {
    it('чужой номер в базу не идёт, а картинка всё равно отдаётся', async () => {
        expect(letterToken("x' or 1=1")).toBeNull();
        const res = await GET(new Request('https://x/y'), { params: Promise.resolve({ token: 'мусор' }) });
        expect(res.headers.get('content-type')).toBe('image/gif');
        expect(h.updates).toHaveLength(0);
    });

    it('пишем только первый раз; каталог заодно значит «открыто»', async () => {
        await markLetter(T, 'catalog_at');
        expect(h.updates.map((u) => `${u.table}:${u.onlyEmpty}`).sort()).toEqual([
            'client_email_sends:catalog_at', 'client_email_sends:opened_at',
            'lead_reminders:catalog_at', 'lead_reminders:opened_at',
            'order_email_sends:catalog_at', 'order_email_sends:opened_at',
            'widget_wishlist_requests:catalog_at', 'widget_wishlist_requests:opened_at',
        ]);
        // Письма Елены ищем по номеру записи, остальные — по Message-ID.
        expect(h.updates.every((u) => (u.id === T || u.message_id === `<${T}@zmktlt.ru>`) && u.tracked === true)).toBe(true);
    });

    it('HEAD от проверяльщика ссылок — не открытие', async () => {
        await GET(new Request('https://x/y', { method: 'HEAD' }), { params: Promise.resolve({ token: T }) });
        expect(h.updates).toHaveLength(0);
    });

    it('у старых писем отметок нет совсем', () => {
        expect(letterMarks({ tracked: false })).toBeNull();
        expect(letterMarks({ tracked: true, opened_at: null })).toEqual({ openedAt: null, catalogAt: null });
    });
});
