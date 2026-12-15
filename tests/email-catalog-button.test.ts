/**
 * Кнопка «Посмотрите наш каталог продукции» — в каждом письме клиенту.
 *
 * Проверяем на уровне подписи: она приклеивается ко всем письмам (ответ в
 * переписку, письмо по шаблону, рассылка), поэтому кнопка живёт там же, а не
 * в одиннадцати шаблонах, семь из которых пишет модель.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: () => ({
            select: () => ({
                eq: () => ({
                    maybeSingle: async () => ({
                        data: { first_name: 'Ирина', last_name: 'Гордеева', telphin_extension: '119' },
                        error: null,
                    }),
                }),
            }),
        }),
    },
}));

import { managerSignature, withCatalog, withSignature } from '@/lib/templates/signature';

describe('каталог в письме', () => {
    it('кнопка есть в письме с подписью', async () => {
        const sig = await managerSignature(119);
        const html = withSignature('<p>Счёт во вложении.</p>', sig, true);

        expect(html).toContain('ПОСМОТРИТЕ НАШ КАТАЛОГ ПРОДУКЦИИ');
        expect(html).toContain('/katalog');
        expect(html).toContain('Гордеева');
    });

    it('в простом тексте — строкой со ссылкой', async () => {
        const sig = await managerSignature(119);
        const text = withSignature('Счёт во вложении.', sig, false);

        expect(text).toContain('ПОСМОТРИТЕ НАШ КАТАЛОГ ПРОДУКЦИИ: ');
        expect(text).toContain('/katalog');
    });

    it('без менеджера письмо всё равно с каталогом', () => {
        const text = withSignature('Здравствуйте!', null, false);
        expect(text).toContain('/katalog');
    });

    it('письма Елены и бота тоже с каталогом', async () => {
        const { readFileSync } = await import('node:fs');
        for (const file of ['app/api/widget/wishlist-email/route.ts', 'app/api/cron/lead-reminders/route.ts', 'lib/sales-bot/outreach.ts']) {
            expect(readFileSync(file, 'utf8'), file).toContain('${catalogButtonHtml}');
        }

        const { composeInviteEmail } = await import('@/lib/sales-bot/outreach');
        const { html } = composeInviteEmail({ orderId: 1, number: '1', firstName: null, siteBaseUrl: 'https://zmktlt.ru' });
        expect(html.match(/\/katalog"/g)).toHaveLength(1);
    });

    it('по умолчанию: нет каталога — добавили, есть — не удвоили, из цитаты не считаем', async () => {
        const count = (html: string) => (html.match(/\/katalog"/g) ?? []).length;
        expect(count(withCatalog('<p>Добрый день!</p>'))).toBe(1);
        expect(count(withCatalog(withSignature('<p>Добрый день!</p>', await managerSignature(119), true)))).toBe(1);
        expect(count(withCatalog('<p>Ответ</p><blockquote><a href="https://okk.zmksoft.com/katalog">старое</a></blockquote>'))).toBe(2);
        expect(count(withCatalog('Ответ<br>&gt; КАТАЛОГ: <a href="https://okk.zmksoft.com/katalog">старое</a>'))).toBe(2);
    });

    it('своя подпись модели не удваивается', async () => {
        const sig = await managerSignature(119);
        const text = withSignature('Текст.\n\nС уважением,\nбот', sig, false);
        expect(text.match(/С уважением/g)).toHaveLength(1);
    });
});
