import { describe, it, expect, vi } from 'vitest';
vi.mock('@/utils/supabase', () => ({ supabase: {} }));
import { renderLetters, unansweredLetter } from '@/lib/insight-input';

const mail = (p: any) => ({ key: p.at, attachments: [], subject: 'Re: КП', from: 'a@client.ru', fromName: 'Анна', references: [], ...p });

describe('Анна читает переписку', () => {
    it('свежие сверху, направление подписано, цитата и письма роботов убраны', () => {
        const r = renderLetters([
            mail({ at: '2026-11-19T08:00:00Z', direction: 'out', body: 'Высылаем КП' }),
            mail({ at: '2026-11-23T08:00:00Z', direction: 'in', body: 'Давайте подпишем договор\n\n> Высылаем КП' }),
            mail({ at: '2026-11-24T08:00:00Z', direction: 'in', from: 'noreply@x.ru', body: 'Автоответ' }),
        ] as any);
        expect(r.total).toBe(2);
        expect(r.text.indexOf('подпишем договор')).toBeLessThan(r.text.indexOf('ОТ НАС'));
        expect(r.text).toContain('ПОСЛЕДНЕЕ ПИСЬМО');
        expect(r.text).not.toContain('Автоответ');
        expect(r.text).not.toContain('> Высылаем');
    });
    it('письмо клиента без ответа видно, разговор после письма его закрывает', () => {
        const inbound = [mail({ at: '2026-12-15T08:58:00Z', direction: 'in', body: 'реально сделать печь?' })] as any;
        expect(unansweredLetter(inbound, null)).toBe('2026-12-15');
        expect(unansweredLetter(inbound, '2026-12-15T10:00:00Z')).toBeNull();
        expect(unansweredLetter([...inbound, mail({ at: '2026-12-15T11:00:00Z', direction: 'out' })] as any, null)).toBeNull();
    });
    it('писем нет — так и сказано', () => expect(renderLetters([]).text).toBe('Писем по заказу нет.'));
});
