import { describe, expect, it } from 'vitest';
import { splitConsultantText } from '@/lib/consultant-links';

describe('ссылки в ответе Семёна', () => {
    it('клиент ссылкой на карточку, номер заказа — на заказ', () => {
        const pieces = splitConsultantText('Клиент [ООО «Ромашка»](/clients/4512), последний заказ №54932.');
        expect(pieces).toEqual([
            { kind: 'text', text: 'Клиент ' },
            { kind: 'client', clientId: '4512', label: 'ООО «Ромашка»' },
            { kind: 'text', text: ', последний заказ №' },
            { kind: 'order', number: '54932' },
            { kind: 'text', text: '.' },
        ]);
    });

    it('чужой адрес в скобках остаётся текстом', () => {
        const pieces = splitConsultantText('[тык](https://evil.example/clients/1) и [тут](/settings)');
        expect(pieces.every((p) => p.kind === 'text')).toBe(true);
        expect(pieces.map((p) => (p.kind === 'text' ? p.text : '')).join('')).toBe('[тык](https://evil.example/clients/1) и [тут](/settings)');
    });

    it('ссылка на заказ разметкой: слово текстом, номер ссылкой', () => {
        expect(splitConsultantText('[заказ 41989](/orders?order=41989)')).toEqual([
            { kind: 'text', text: 'заказ ' },
            { kind: 'order', number: '41989' },
        ]);
    });

    it('обычный текст без ссылок не меняется', () => {
        expect(splitConsultantText('Шкаф 1200 мм, ИНН 7701234567')).toEqual([
            { kind: 'text', text: 'Шкаф 1200 мм, ИНН 7701234567' },
        ]);
    });
});
