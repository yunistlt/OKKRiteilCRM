import { describe, expect, it } from 'vitest';
import { latestComment, parseComment, prependComment, stampComment } from '@/lib/own-crm/comment-entries';

describe('лента комментариев менеджера', () => {
    // Время в метке московское, поэтому и ждём московское.
    const at = new Date('2026-10-05T14:30:00+03:00');

    it('ставит метку с датой, временем и автором', () => {
        expect(stampComment('недозвон', 'Гордеева Ирина', at)).toBe('05.10.2026 14:30 Гордеева Ирина: недозвон');
    });

    it('кладёт новую запись наверх', () => {
        const before = '01.10.2026 09:00 Гордеева Ирина: созвон';
        expect(prependComment(before, 'отправила счёт', 'Гордеева Ирина', at).split('\n')[0])
            .toBe('05.10.2026 14:30 Гордеева Ирина: отправила счёт');
    });

    it('читает старые записи без времени и без автора', () => {
        const entries = parseComment('29.09.2026 приостановка счетов\n05.10.2026 14:30 Гордеева Ирина: недозвон');
        expect(entries[0].text).toBe('недозвон');
        expect(entries[1].text).toBe('приостановка счетов');
    });

    it('не теряет текст, который писали как придётся', () => {
        const entries = parseComment('предприятие Росатом\nтехническое задание');
        expect(entries).toHaveLength(1);
        expect(entries[0].at).toBeNull();
        expect(entries[0].text).toContain('Росатом');
    });

    it('самая свежая запись — первая', () => {
        const text = '01.10.2026 09:00 Ирина: созвон\n05.10.2026 14:30 Ирина: счёт';
        expect(latestComment(text)?.text).toBe('счёт');
    });
});

describe('старые записи без года', () => {
    it('разбирает «29.09 созвон» и «01.10недозвон»', () => {
        const entries = parseComment('29.09 созвон\n01.10недозвон');
        expect(entries).toHaveLength(2);
        expect(entries[0].text).toBe('недозвон');
        expect(entries[1].text).toBe('созвон');
    });

    it('запись без года не уходит в будущее: «26.12», прочитанная 13.12, — прошлый год', () => {
        const now = new Date(2026, 11, 13, 12, 0);
        const entries = parseComment('26.12 ждёт ответа инженера\n10.12 недозвон', now);
        const byText = new Map(entries.map((e) => [e.text, e.at]));
        expect(byText.get('ждёт ответа инженера')).toBe('2025-12-26T00:00:00');
        expect(byText.get('недозвон')).toBe('2026-12-10T00:00:00');
    });

    it('год старых записей без года считается от заведения заказа и растёт при откате даты', () => {
        const now = new Date(2026, 11, 13);
        const text = '1200х640х1980-10шт\n17.09 созвон на ноябрь\n19.11 скорее всего на 2026 год\n20.01 дубль\n28.04 отправила запрос';
        const at = parseComment(text, now, '2025-09-16T18:36:00').map((e) => e.at?.slice(0, 10));
        expect(at).toEqual(['2026-04-28', '2026-01-20', '2025-11-19', '2025-09-17', undefined]);
    });

    it('без даты заведения год считается от последней записи назад', () => {
        const now = new Date(2026, 11, 13);
        const at = parseComment('17.09 созвон\n19.11 на 2026 год\n20.01 дубль\n28.04 запрос', now).map((e) => e.at?.slice(0, 10));
        expect(at).toEqual(['2026-04-28', '2026-01-20', '2025-11-19', '2025-09-17']);
    });

    it('новая запись с годом сверху не сдвигает годы старых записей', () => {
        const now = new Date(2026, 11, 13);
        const text = '05.11.2026 09:58 Гордеева Ирина: был ли тендер\n\n17.10 запросить доставку\n10.11 на согласовании\n09.02 нет закупки';
        const at = parseComment(text, now, '2025-10-17T19:27:00').map((e) => e.at?.slice(0, 10));
        expect(at).toEqual(['2026-11-05', '2026-02-09', '2025-11-10', '2025-10-17']);
    });
});
