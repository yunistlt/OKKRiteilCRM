import { describe, expect, it } from 'vitest';
import { humanError } from '@/lib/ui/human-error';

describe('humanError — ошибки по-русски', () => {
    it('Failed to fetch → нет связи', () => {
        expect(humanError('Failed to fetch').text).toMatch(/^Нет связи с сервером ОКК/);
        expect(humanError('Failed to fetch').detail).toBe('Failed to fetch');
    });
    it('битый JSON → сервер ответил ошибкой', () => {
        expect(humanError("Unexpected token 'R', \"Request En\"... is not valid JSON").text).toMatch(/^Сервер ответил ошибкой/);
    });
    it('русский текст не трогаем', () => {
        expect(humanError('Нет ИНН в карточке клиента')).toEqual({ text: 'Нет ИНН в карточке клиента', detail: null });
    });
    it('неизвестное английское → общая фраза', () => {
        expect(humanError('foreign_recipient').text).toMatch(/^Что-то пошло не так/);
    });
});
