import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { nameMatchSql, parseMarkup, partSalePrice, searchWords, transliterate } from '@/lib/tseh-parts';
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
