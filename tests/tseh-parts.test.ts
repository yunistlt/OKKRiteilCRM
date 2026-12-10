import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { buildVocabulary, correctQuery, nameMatchSql, summarizeParts, parseMarkup, partSalePrice, searchWords, transliterate } from '@/lib/tseh-parts';
import { tsehItemIdOf, tsehItemXmlId } from '@/lib/tseh-item-ref';
import { TSEH_TOOL_NAMES } from '@/lib/okk-consultant-tseh-tools';

describe('запчасти из ЦУ: цена', () => {
    it('закупка × наценка, вверх до рубля', () => {
        expect(partSalePrice(1500, 40)).toBe(2100);
        expect(partSalePrice(1330, 33)).toBe(1769); // 1768.9 → 1769
    });

    it('наценка не задана — цену не подставляем', () => {
        expect(partSalePrice(1500, null)).toBeNull();
    });

    it('нет закупочной цены — цену не подставляем', () => {
        expect(partSalePrice(0, 40)).toBeNull();
    });

    it('наценка из настройки: пусто — не задана, запятая — дробь', () => {
        expect(parseMarkup('')).toBeNull();
        expect(parseMarkup(null)).toBeNull();
        expect(parseMarkup('35')).toBe(35);
        expect(parseMarkup('12,5')).toBe(12.5);
        expect(parseMarkup('-5')).toBeNull();
        expect(parseMarkup('abc')).toBeNull();
    });
});

describe('запчасти из ЦУ: поиск', () => {
    it('слова по отдельности, без подстановочных символов LIKE', () => {
        expect(searchWords('Тангенциальный  вентилятор 360')).toEqual(['тангенциальный', 'вентилятор', '360']);
        expect(searchWords('100% _x')).toEqual(['100']);
    });
});

describe('запчасти из ЦУ: модель изделия', () => {
    it('кириллица ищется и транслитом', () => {
        expect(transliterate('рангер')).toBe('ranger');
    });

    it('«Рангер 8» — номер вплотную к модели, не теряется', () => {
        const m = nameMatchSql('n', 'Рангер 8')!;
        expect(m.sql).toBe('(LOWER(n) REGEXP ? OR LOWER(n) REGEXP ?)');
        const re = new RegExp(m.params[1]);
        expect(re.test('шкаф сушильный ranger 8.1 змк')).toBe(true);
        expect(re.test('блок (ranger8.1-сз)')).toBe(true);
        expect(re.test('шкаф сушильный ranger 9.1')).toBe(false);
        expect(re.test('шкаф сушильный ranger 18')).toBe(false);
    });

    it('обычные слова — каждое через LIKE', () => {
        const m = nameMatchSql('n', 'вентилятор')!;
        expect(m.params).toEqual(['%вентилятор%', '%ventilyator%']);
    });
});

describe('запчасти из ЦУ: опечатка в модели', () => {
    const vocab = buildVocabulary([
        ['Шкаф сушильный RANGER 8.1 ЗМК Комфорт', 500],
        ['Шкаф сушильный РШС-4-80', 40],
    ]);

    it('«Лангер 8» → ranger 8', () => {
        expect(correctQuery('Лангер 8', vocab)).toBe('ranger 8');
    });

    it('слово из словаря (или его транслит) не трогаем', () => {
        expect(correctQuery('Рангер 8', vocab)).toBeNull();
        expect(correctQuery('шкаф сушильный', vocab)).toBeNull();
    });

    it('далёкое слово не подменяем', () => {
        expect(correctQuery('вентилятор', vocab)).toBeNull();
    });
});

describe('запчасти из ЦУ: сводка по модели', () => {
    const order = (n: string, products: Array<[string, number]>, parts: Array<[string, number]>) => ({
        tsehOrderId: 1, ourNumber: n, date: '2022-05-01', status: null, customer: null, inn: null, url: '',
        products: products.map(([name, quantity]) => ({ name, quantity })),
        parts: parts.map(([name, quantity], i) => ({ id: i, name, quantity, category: null })),
    });

    it('штук на шкаф — только где изделие одно, «Доставка» не мешает', () => {
        const rows = summarizeParts([
            order('1', [['Доставка', 1], ['Шкаф RANGER 8.1', 2]], [['Вентилятор 60*300', 4]]),
            order('2', [['Шкаф RANGER 8', 1], ['Шкаф ШСО-02', 1]], [['Вентилятор 60*300', 1]]),
            order('3', [['Шкаф RANGER 8', 1]], []),
        ], 'Рангер 8');
        expect(rows).toEqual([
            expect.objectContaining({ model: 'Шкаф RANGER 8', part: 'Вентилятор 60*300', perUnit: null, orders: 1 }),
            expect.objectContaining({ model: 'Шкаф RANGER 8', part: null, orders: 1 }),
            expect.objectContaining({ model: 'Шкаф RANGER 8.1', part: 'Вентилятор 60*300', perUnit: 2, orders: 1 }),
        ]);
    });
});

describe('метка позиции из ЦУ', () => {
    it('туда и обратно', () => {
        expect(tsehItemIdOf(tsehItemXmlId(6049))).toBe(6049);
    });

    it('обычный товар сайта — не позиция ЦУ', () => {
        expect(tsehItemIdOf('12345')).toBeNull();
        expect(tsehItemIdOf(null)).toBeNull();
        expect(tsehItemIdOf('tseh-item:abc')).toBeNull();
    });
});

describe('Семён видит ЦУ', () => {
    it('оба инструмента на месте', () => {
        expect(TSEH_TOOL_NAMES.has('tseh_order_parts')).toBe(true);
        expect(TSEH_TOOL_NAMES.has('tseh_parts_search')).toBe(true);
    });
});

describe('номер заказа в ответе Семёна — ссылка', async () => {
    const { splitOrderRefs } = await import('@/lib/order-refs');
    const links = (text: string) => splitOrderRefs(text).filter((p) => p.order).map((p) => p.order);
    const joined = (text: string) => splitOrderRefs(text).map((p) => p.text).join('');

    it('«№» и «заказ N» в любом падеже — ссылки', () => {
        expect(links('в №21244 и № 1038А')).toEqual(['21244', '1038А']);
        expect(links('Заказ 41989 сейчас; по заказу 52754 дубль')).toEqual(['41989', '52754']);
        expect(links('заказы 900725, 900696 и 54907 — RANGER')).toEqual(['900725', '900696', '54907']);
    });

    it('голые числа не трогаем: размеры, суммы, ИНН, «приказ»', () => {
        expect(links('вентилятор 60*300, сумма 589 900 ₽, ИНН 9706058182')).toEqual([]);
        expect(links('приказ 123 и заказов 15')).toEqual([]);
    });

    it('текст не теряется', () => {
        const text = 'По заказу №49373 и заказам 900725 и 54907.';
        expect(joined(text)).toBe(text);
    });
});
