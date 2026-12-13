import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { clientPart } from '@/lib/sales-rop/mail-reply';

describe('clientPart — текст клиента без цитаты нашего письма', () => {
    it('отрезает цитату Outlook «From:»', () => {
        const body = 'Подскажите стоимость доставки?\n\nFrom: ЗМК <rop@zmktlt.ru>\nSent: Friday\nSubject: КП';
        expect(clientPart(body)).toBe('Подскажите стоимость доставки?');
    });

    it('отрезает цитату «>» и «написал:»', () => {
        expect(clientPart('Ещё в работе\n\n> Актуально?')).toBe('Ещё в работе');
        expect(clientPart('Спасибо\n\n12 дек. 2026 г., ЗМК написал:\nАктуально?')).toBe('Спасибо');
    });

    it('без цитаты возвращает всё письмо', () => {
        expect(clientPart('Добрый день!\n\nЕщё в работе')).toBe('Добрый день!\n\nЕщё в работе');
    });
});
