/**
 * Поиск по каталогу находит товар по полному названию — даже снятый с витрины.
 *
 * Ирина Гордеева 09.12.2026, заказ 900863: «Шкаф сушильный ШСО-22М ЗМК
 * Комфорт (1962х602х513 мм) разобранный» не находился, хотя шкаф в каталоге
 * есть (снят с витрины). Нашёлся только по «1962 602». Причины:
 *   - размеры с русской «х» не узнавались как размеры;
 *   - лишнее слово «разобранный» роняло поиск сразу до одной модели «ШСО-22М»;
 *   - снятые с витрины уходили вниз раньше, чем считалось совпадение, и
 *     40 опубликованных ШСО-22М других размеров вытесняли нужный.
 * Владелец: «мы ищем даже по снятым с витрины!!!»
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

/** Сравнение ILIKE у себя: «%» — что угодно, «_» — один знак, «\» — экранирует. */
function ilike(value: string, pattern: string): boolean {
    let re = '';
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\' && i + 1 < pattern.length) re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        else if (ch === '%') re += '[\\s\\S]*';
        else if (ch === '_') re += '[\\s\\S]';
        else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${re}$`, 'i').test(value);
}

const ROWS: Row[] = [];
const TARGET = {
    id: 23358,
    sku: 'ID-23358',
    // Как в каталоге: русская «х», хвостовые пробелы, снят с витрины.
    name: 'Шкаф сушильный ШСО-22М ЗМК Комфорт (1962х602х513 мм)  ',
    price: 55101.9,
    meta: { status: '-1' },
    raw_data: {},
};

vi.mock('@supabase/supabase-js', () => ({
    createClient: () => ({
        from: () => {
            const filters: Array<(row: Row) => boolean> = [];
            let max = Infinity;
            const builder: any = {
                select: () => builder,
                ilike: (column: string, pattern: string) => {
                    filters.push((row) => ilike(String(row[column] ?? ''), pattern));
                    return builder;
                },
                // «поле.ilike.образец» через запятую; поле — колонка или raw_data->>skus.
                or: (expr: string) => {
                    const parts = expr.split(',').map((part) => part.split('.ilike.') as [string, string]);
                    const value = (row: Row, field: string) => (field === 'raw_data->>skus'
                        ? JSON.stringify(row.raw_data?.skus ?? null)
                        : String(row[field] ?? ''));
                    filters.push((row) => parts.some(([field, p]) => ilike(value(row, field), p)));
                    return builder;
                },
                in: () => builder,
                limit: (n: number) => {
                    max = n;
                    return builder;
                },
                then: (resolve: (value: any) => void) =>
                    resolve({ data: ROWS.filter((row) => filters.every((f) => f(row))).slice(0, max), error: null }),
            };
            return builder;
        },
    }),
}));

beforeAll(() => {
    process.env.LVZ_SUPABASE_URL = 'http://catalog.test';
    process.env.LVZ_SUPABASE_ANON_KEY = 'test';
    // Опубликованные ШСО-22М других размеров — их больше, чем строк в выдаче.
    for (let i = 0; i < 40; i++) {
        ROWS.push({
            id: 1000 + i,
            sku: `ID-${1000 + i}`,
            name: `Шкаф сушильный ШСО-22М/600 ЗМК Комфорт (${1800 + i}x600x512мм) разобранный`,
            price: 48000 + i,
            meta: { status: '1' },
            raw_data: {},
        });
    }
    ROWS.push(TARGET);
});

async function search(query: string, options: { typing?: boolean } = {}) {
    const { catalogSearch } = await import('@/lib/shtab/lvz');
    return (await catalogSearch(query, 15, options)) as any;
}

describe('поиск по каталогу: полное название', () => {
    it('находит снятый с витрины шкаф по названию с лишним словом и русской «х»', async () => {
        const found = await search('Шкаф сушильный ШСО-22М ЗМК Комфорт (1962х602х513 мм) разобранный');
        expect(found.items[0]?.id).toBe(String(TARGET.id));
        // Ослабленный запрос называет, чего не нашлось.
        expect(found.weakened).toBe(true);
        expect(found.missedQuery).toContain('разобранный');
    });

    it('то же с латинской «x» в размерах', async () => {
        const found = await search('Шкаф сушильный ШСО-22М ЗМК Комфорт (1962x602x513 мм) разобранный');
        expect(found.items[0]?.id).toBe(String(TARGET.id));
    });

    it('точное название — первой строкой, хотя снято с витрины', async () => {
        const found = await search('Шкаф сушильный ШСО-22М ЗМК Комфорт (1962х602х513 мм)');
        expect(found.items[0]?.id).toBe(String(TARGET.id));
        expect(found.weakened).toBe(false);
    });
});

/**
 * Принцип программы завода: все куски запроса обязательны, порядок любой,
 * недописанное слово годится. Запросы — из лога поиска 1–15.12.2026.
 */
describe('поиск по каталогу: как набирают менеджеры', () => {
    const add = (id: number, name: string, skus: string[] = []) => ROWS.push({
        id, sku: `ID-${id}`, name, price: 100, meta: { status: '1' }, raw_data: { skus: skus.map((n, i) => ({ id: i, name: n })) },
    });

    beforeAll(() => {
        for (let i = 0; i < 600; i++) add(5000 + i, `Шкаф металлический №${i}`);
        add(22721, 'Шкаф сушильный ШСО-4-33 ЗМК Комфорт');
        add(23357, 'Шкаф сушильный ШСО-4-33 ЗМК Комфорт (2100х800х500мм)');
        add(7001, 'Шкаф сушильный ШСО-4-34 ЗМК Комфорт (1900х1200х550 мм)');
        add(7002, 'Шкаф сушильный Страж 8 ЖТ ЗМК (1900х1200х600 мм)');
        add(7003, 'Стеллаж SL1 Вираж', ['На 12 пар обуви', 'На 16 пар обуви']);
        add(7004, 'Стеллаж закрытый (2050х1975х680) для пар обуви');
        add(7005, 'Шкаф распашной 1735 усиленный');
    });

    const ids = (found: any) => found.items.map((i: any) => i.id).sort();

    it('«шсо 4 33» — только ШСО-4-33 (заказ 900951)', async () => {
        const found = await search('шсо 4 33', { typing: true });
        expect(ids(found)).toEqual(['22721', '23357']);
        expect(found.weakened).toBe(false);
    });

    it('недописанное последнее число находит по началу и говорит об этом', async () => {
        const found = await search('шсо 4 33 21', { typing: true });
        expect(ids(found)).toEqual(['23357']);
        expect(found.weakened).toBe(false);
        expect(found.completedNumber).toBe('21');
    });

    it('число не в конце запроса дописывать нельзя: «20 пар» не находит 2050', async () => {
        const found = await search('стеллаж на 20 пар', { typing: true });
        expect(found.completedNumber).toBeNull();
        expect(found.missedQuery).toContain('20');
    });

    it('вне окна поиска (письма, Тамара) число остаётся точным', async () => {
        expect((await search('шсо 4 33 21')).missedQuery).toContain('21');
    });

    it('двухбуквенное исполнение участвует в поиске', async () => {
        expect(ids(await search('1900х1200 ЖТ', { typing: true }))).toEqual(['7002']);
    });

    it('размер из модификации находится', async () => {
        expect(ids(await search('вираж 12 пар', { typing: true }))).toEqual(['7003']);
    });

    it('нужный товар не теряется за первыми 500 строками', async () => {
        expect(ids(await search('шкаф 1735', { typing: true }))).toEqual(['7005']);
    });
});
