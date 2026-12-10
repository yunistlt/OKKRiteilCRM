/**
 * Запчасти и комплектующие из номенклатуры ЦехУспеха.
 *
 * Зачем. Клиент просит заменить вентилятор в сушильном шкафу 2020 года. На
 * сайте запчастей нет, и раньше менеджер шёл к технологу за названием, потом
 * просил завести товар на сайт и только потом выставлял счёт (Лена Парфёнова,
 * 10.12.2026). Номенклатура завода целиком живёт в ЦУ — берём оттуда, живым
 * запросом, без своей копии.
 *
 * Цена = последняя закупочная цена ЦУ × (1 + наценка). Наценка — настройка
 * `tseh_part_markup_percent` (решение владельца 10.12.2026), в коде её нет.
 * Наценка не задана или закупочной цены нет — цену не подставляем, а говорим
 * об этом: продать по себестоимости по ошибке хуже, чем вписать цену руками.
 *
 * Схема ЦУ (MySQL, проверено на боевой 10.12.2026):
 *   details            — номенклатура: детали своего изготовления и покупное.
 *                        IsArch=1 — архив; LastPurchasePrice — закупка.
 *
 * Остатки склада (balancebase) НЕ показываем: складские данные ЦУ сейчас
 * неактуальны (владелец, 10.12.2026) — «на складе 83 шт.» соврало бы.
 *   itemsneedmaterialsinorder — что ушло в заказ: позиции номенклатуры на заказ
 *                        (вентилятор, ТЭН, кронштейн), TypeItem=1 — details.
 *   itemsorders        — изделия заказа; TypeItem=1 — products, 2 — sets
 *                        (комплект: «Шкаф сушильный RANGER 8.1…» — это sets).
 */
import { supabase } from '@/utils/supabase';
import { externalDbConfigured, queryExternal } from '@/lib/shtab/external/client';
import { tsehOrderUrl } from '@/lib/tseh-web';

export { TSEH_ITEM_PREFIX, tsehItemXmlId, tsehItemIdOf } from '@/lib/tseh-item-ref';

export const MARKUP_SETTING_KEY = 'tseh_part_markup_percent';

/** Наценка в процентах из настроек. null — не задана. */
export async function loadPartMarkup(): Promise<number | null> {
    const { data } = await supabase
        .from('sales_rop_settings')
        .select('value')
        .eq('key', MARKUP_SETTING_KEY)
        .maybeSingle();
    return parseMarkup((data as any)?.value);
}

export function parseMarkup(raw: unknown): number | null {
    const text = String(raw ?? '').trim().replace(',', '.');
    if (!text) return null;
    const value = Number(text);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Цена продажи из закупки. Округляем до рубля вверх: копейки в счёте на
 * запчасть никому не нужны, а вниз — значит отдать часть наценки.
 */
export function partSalePrice(purchasePrice: number, markupPercent: number | null): number | null {
    if (markupPercent == null) return null;
    if (!(purchasePrice > 0)) return null;
    return Math.ceil(purchasePrice * (1 + markupPercent / 100));
}

/** Слова запроса для поиска: каждое ищется отдельно, порядок не важен. */
export function searchWords(query: string): string[] {
    return query
        .toLowerCase()
        .replace(/[%_\\]/g, ' ')
        .split(/\s+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 2)
        .slice(0, 6);
}

const CYR_TO_LAT: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
    к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
    х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** «рангер» → «ranger»: в ЦУ модели записаны латиницей, менеджер пишет по-русски. */
export function transliterate(word: string): string {
    return word.replace(/[а-яё]/g, (ch) => CYR_TO_LAT[ch] ?? ch);
}

/**
 * Условие «название подходит под запрос» для SQL ЦУ.
 *
 * Две ловушки, на которых Семён не нашёл «Рангер 8» (10.12.2026):
 * - модели в ЦУ латиницей («RANGER 8.1»), а спрашивают кириллицей — каждое
 *   слово ищем и как есть, и транслитом;
 * - номер модели короткий («8») и раньше выбрасывался как слишком короткое
 *   слово — тогда «Рангер 8» находил RANGER 9.1 и 12. Число ищем целиком и
 *   вплотную к слову перед ним: «ranger 8» берёт «Ranger8.1», но не «Ranger 18».
 */
export function nameMatchSql(column: string, query: string): { sql: string; params: string[] } | null {
    const tokens = (query.toLowerCase().replace(/[%_\\]/g, ' ').match(/[a-zа-яё]+|\d+(?:[.,]\d+)?/g) ?? []).slice(0, 8);
    const clauses: string[] = [];
    const params: string[] = [];
    const col = `LOWER(${column})`;
    tokens.forEach((token, i) => {
        const isNumber = /^\d/.test(token);
        const next = tokens[i + 1];
        if (!isNumber) {
            if (next && /^\d/.test(next)) return; // слово уйдёт в пару «слово+номер»
            if (token.length < 2) return;
            const variants = Array.from(new Set([token, transliterate(token)]));
            clauses.push('(' + variants.map(() => `${col} LIKE ?`).join(' OR ') + ')');
            params.push(...variants.map((v) => `%${v}%`));
            return;
        }
        const num = token.replace(/[.,]/g, '[.,]');
        const tail = '([^0-9]|$)';
        const prev = tokens[i - 1];
        if (prev && !/^\d/.test(prev)) {
            const variants = Array.from(new Set([prev, transliterate(prev)]));
            clauses.push('(' + variants.map(() => `${col} REGEXP ?`).join(' OR ') + ')');
            params.push(...variants.map((v) => `${v}[- ]?${num}${tail}`));
        } else {
            clauses.push(`${col} REGEXP ?`);
            params.push(`(^|[^0-9.,])${num}${tail}`);
        }
    });
    return clauses.length ? { sql: clauses.join(' AND '), params } : null;
}

export type TsehPart = {
    id: number;
    name: string;
    unit: string | null;
    category: string | null;
    purchasePrice: number;
    /** Цена продажи с наценкой; null — подставить нельзя, см. `priceNote`. */
    price: number | null;
    priceNote: string | null;
};

export type PartsSearch =
    | { available: true; items: TsehPart[]; markupPercent: number | null; note: string | null }
    | { available: false; reason: string };

function priceNoteFor(purchasePrice: number, markup: number | null): string | null {
    if (markup == null) return 'Наценка на запчасти не задана в настройках — впишите цену руками';
    if (!(purchasePrice > 0)) return 'В ЦУ нет закупочной цены (деталь своего изготовления) — цену уточните у технолога';
    return null;
}

export async function searchTsehParts(query: string, limit = 20): Promise<PartsSearch> {
    const match = nameMatchSql('d.NameDetail', query);
    if (!match) return { available: true, items: [], markupPercent: null, note: 'Введите хотя бы два символа' };
    if (!externalDbConfigured('tseh')) {
        return { available: false, reason: 'База ЦехУспеха не подключена' };
    }

    const rows = await queryExternal<any>(
        'tseh',
        `SELECT d.ID, d.NameDetail, d.LastPurchasePrice, u.NameUnit, c.NameCategory
           FROM details d
           LEFT JOIN unitsofmeasure u ON u.ID = d.IDUnitOfMeasure
           LEFT JOIN categories c ON c.ID = d.IDCategory
          WHERE (d.IsArch IS NULL OR d.IsArch = 0)
            AND d.NameDetail NOT LIKE 'НЕ ИСПОЛЬЗ%'
            AND ${match.sql}
          ORDER BY (d.LastPurchasePrice > 0) DESC, d.NameDetail
          LIMIT ${Math.max(1, Math.min(50, Math.floor(limit)))}`,
        match.params,
    );

    const markup = await loadPartMarkup();
    const items: TsehPart[] = rows.map((row) => {
        const purchasePrice = Number(row.LastPurchasePrice) || 0;
        return {
            id: Number(row.ID),
            name: String(row.NameDetail ?? '').trim(),
            unit: row.NameUnit ? String(row.NameUnit) : null,
            category: row.NameCategory ? String(row.NameCategory) : null,
            purchasePrice,
            price: partSalePrice(purchasePrice, markup),
            priceNote: priceNoteFor(purchasePrice, markup),
        };
    });

    return {
        available: true,
        items,
        markupPercent: markup,
        note: items.length === 0
            ? 'В номенклатуре ЦУ ничего не нашлось — попробуйте другое слово'
            : markup == null
                ? 'Наценка на запчасти не задана (Настройки бота-РОПа → «Запчасти из ЦУ»): цена не подставляется'
                : null,
    };
}

// ─── Что стояло в заказе: для Семёна ───────────────────────────────────────

/**
 * Название изделия в заказе ЦУ. В позициях заказа TypeItem=1 — изделие
 * (products), 2 — комплект (sets): шкаф целиком заведён комплектом. В
 * потребности материалов коды другие: там 1 — details, 2 — products
 * (проверено на боевой 10.12.2026 сверкой с обеими таблицами).
 */
const ORDER_ITEM_NAME = 'COALESCE(CASE io.TypeItem WHEN 2 THEN st.NameSet ELSE pr.NameProduct END, \'\')';
const ORDER_ITEM_JOINS = `LEFT JOIN products pr ON io.TypeItem = 1 AND pr.ID = io.IDItem
                LEFT JOIN sets st ON io.TypeItem = 2 AND st.ID = io.IDItem`;

export type TsehOrderParts = {
    tsehOrderId: number;
    ourNumber: string | null;
    date: string | null;
    status: string | null;
    customer: string | null;
    inn: string | null;
    url: string;
    products: Array<{ name: string; quantity: number }>;
    parts: Array<{ id: number; name: string; quantity: number; category: string | null }>;
};

/**
 * Заказы ЦУ и покупные позиции, ушедшие в них.
 *
 * Ищем по нашему номеру заказа, по покупателю (название или ИНН) и по изделию
 * («Ranger 8.1»). `part` сужает состав до нужного («вентилятор»): весь состав
 * шкафа — сотня строк крепежа, человеку нужен один вентилятор.
 */
type OrderPartsArgs = {
    orderNumber?: string | null;
    customer?: string | null;
    product?: string | null;
    part?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    limit?: number;
};
type OrderPartsResult =
    | {
        available: true;
        orders: TsehOrderParts[];
        note: string | null;
        searchedAs?: string;
        /** Модель → какая позиция и сколько на изделие; только когда задан part. */
        summary?: PartSummaryRow[];
        totalOrders?: number;
    }
    | { available: false; reason: string };

/**
 * Опечатка в модели («Лангер 8» вместо «Рангер 8», 10.12.2026) давала «таких
 * заказов нет», хотя их сотни. Ничего не нашли по изделию — правим слова по
 * словарю названий изделий ЦУ и ищем ещё раз, честно говоря, как искали.
 */
export async function findTsehOrderParts(args: OrderPartsArgs): Promise<OrderPartsResult> {
    const first = await findTsehOrderPartsExact(args);
    const product = String(args.product ?? '').trim();
    if (!first.available || first.orders.length || !product) return first;

    const corrected = correctQuery(product, await productVocabulary());
    if (!corrected) return first;
    const second = await findTsehOrderPartsExact({ ...args, product: corrected });
    if (!second.available || !second.orders.length) return first;
    const hint = `«${product}» в названиях изделий ЦУ нет — искал как «${corrected}». Назови человеку модель так, как она записана в ЦУ.`;
    return { ...second, searchedAs: corrected, note: second.note ? `${hint} ${second.note}` : hint };
}

// ─── Словарь названий изделий: исправление опечатки ────────────────────────

let vocabularyCache: { at: number; words: Map<string, number> } | null = null;
const VOCABULARY_TTL_MS = 60 * 60 * 1000;

/**
 * Слова из названий изделий и комплектов, которые реально бывали в заказах
 * (~7 тыс. названий). Грузим только на промахе поиска и держим час.
 */
async function productVocabulary(): Promise<Map<string, number>> {
    if (vocabularyCache && Date.now() - vocabularyCache.at < VOCABULARY_TTL_MS) return vocabularyCache.words;
    const rows = await queryExternal<any>(
        'tseh',
        `SELECT ${ORDER_ITEM_NAME} AS Name, COUNT(*) AS Cnt
           FROM itemsorders io ${ORDER_ITEM_JOINS}
          GROUP BY io.TypeItem, io.IDItem`,
        [],
    );
    vocabularyCache = { at: Date.now(), words: buildVocabulary(rows.map((r) => [String(r.Name ?? ''), Number(r.Cnt) || 1])) };
    return vocabularyCache.words;
}

export function buildVocabulary(names: Array<[string, number]>): Map<string, number> {
    const words = new Map<string, number>();
    for (const [name, count] of names) {
        for (const word of name.toLowerCase().match(/[a-zа-яё]{4,}/g) ?? []) {
            words.set(word, (words.get(word) ?? 0) + count);
        }
    }
    return words;
}

function levenshtein(a: string, b: string, max: number): number {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        let rowMin = i;
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            rowMin = Math.min(rowMin, cur[j]);
        }
        if (rowMin > max) return max + 1;
        prev = cur;
    }
    return prev[b.length];
}

/**
 * Запрос с исправленными словами или null, если править нечего. Слово, которое
 * есть в словаре (как есть или транслитом), не трогаем. Иначе берём ближайшее
 * по написанию латиницей: 1 ошибка на слово до 6 букв, 2 — длиннее; при
 * равенстве — то, что чаще встречается в заказах.
 */
export function correctQuery(query: string, vocabulary: Map<string, number>): string | null {
    let changed = false;
    const fixed = query.toLowerCase().replace(/[a-zа-яё]{4,}/g, (word) => {
        const latin = transliterate(word);
        if (vocabulary.has(word) || vocabulary.has(latin)) return word;
        const max = latin.length > 6 ? 2 : 1;
        let best: { word: string; dist: number; count: number } | null = null;
        for (const [candidate, count] of Array.from(vocabulary.entries())) {
            const dist = levenshtein(latin, transliterate(candidate), max);
            if (dist > max) continue;
            if (!best || dist < best.dist || (dist === best.dist && count > best.count)) best = { word: candidate, dist, count };
        }
        if (!best) return word;
        changed = true;
        return best.word;
    });
    return changed ? fixed : null;
}

const SUMMARY_ORDERS_MAX = 300;

export type PartSummaryRow = {
    /** Изделие так, как записано в ЦУ. */
    model: string;
    /** Позиция состава; null — в составе этих заказов позиции нет. */
    part: string | null;
    /** Штук на одно изделие; null — в заказе несколько изделий, не делим. */
    perUnit: number | null;
    orders: number;
    firstDate: string | null;
    lastDate: string | null;
    exampleOrders: string[];
};

/** Строка заказа «Доставка» — услуга, а не изделие: в разбор состава не идёт. */
function isServiceLine(name: string): boolean {
    return /^доставка/i.test(name.trim());
}

/** Совпадает ли название с запросом — то же правило, что nameMatchSql в базе. */
export function nameMatchesQuery(name: string, query: string): boolean {
    const match = nameMatchSql('x', query);
    if (!match) return false;
    const lower = name.toLowerCase();
    let i = 0;
    const checks = match.sql.split(' AND ').map((clause) => {
        const n = (clause.match(/\?/g) ?? []).length;
        const params = match.params.slice(i, i + n);
        i += n;
        return clause.includes('REGEXP')
            ? params.some((re) => new RegExp(re).test(lower))
            : params.some((like) => lower.includes(like.slice(1, -1)));
    });
    return checks.every(Boolean);
}

/**
 * Сводка «модель → какая позиция и сколько на изделие» по всем заказам.
 *
 * Зачем. В заказах RANGER 8 за 2022 нашлись вентиляторы 60×300 и 60×360, и
 * менеджер спросил: «в одном шкафу два разных или как?» (10.12.2026). Список
 * заказов на это не отвечает — нужна раскладка по модификации и по годам.
 * Штуки на изделие считаем только там, где изделие в заказе одно: в смешанном
 * заказе («RANGER 8 + ШСО-02») вентилятор мог уйти в соседний шкаф.
 */
export function summarizeParts(orders: TsehOrderParts[], productQuery: string): PartSummaryRow[] {
    const rows = new Map<string, PartSummaryRow>();
    const add = (model: string, part: string | null, perUnit: number | null, order: TsehOrderParts) => {
        const key = `${model}\u0000${part ?? ''}\u0000${perUnit ?? ''}`;
        const row = rows.get(key) ?? { model, part, perUnit, orders: 0, firstDate: null, lastDate: null, exampleOrders: [] };
        row.orders += 1;
        if (order.date && (!row.firstDate || order.date < row.firstDate)) row.firstDate = order.date;
        if (order.date && (!row.lastDate || order.date > row.lastDate)) row.lastDate = order.date;
        if (row.exampleOrders.length < 3 && order.ourNumber) row.exampleOrders.push(order.ourNumber);
        rows.set(key, row);
    };
    for (const order of orders) {
        const items = order.products.filter((p) => !isServiceLine(p.name));
        const models = items.filter((p) => !productQuery || nameMatchesQuery(p.name, productQuery));
        if (!models.length) continue;
        const single = items.length === 1 ? items[0] : null;
        for (const model of models) {
            if (!order.parts.length) { add(model.name, null, null, order); continue; }
            for (const part of order.parts) {
                const perUnit = single && single.quantity > 0 ? Math.round((part.quantity / single.quantity) * 100) / 100 : null;
                add(model.name, part.name, perUnit, order);
            }
        }
    }
    return Array.from(rows.values()).sort((a, b) => a.model.localeCompare(b.model) || b.orders - a.orders);
}

async function findTsehOrderPartsExact(args: OrderPartsArgs): Promise<OrderPartsResult> {
    if (!externalDbConfigured('tseh')) return { available: false, reason: 'База ЦехУспеха не подключена' };

    const conditions: string[] = ['(o.Deleted IS NULL OR o.Deleted = 0)', 'o.Basket = 0'];
    const params: unknown[] = [];

    const orderNumber = String(args.orderNumber ?? '').trim();
    if (orderNumber) {
        conditions.push('o.NumberSourceOrder = ?');
        params.push(orderNumber);
    }
    const customer = String(args.customer ?? '').trim();
    if (customer) {
        const digits = customer.replace(/\D/g, '');
        if (digits.length === 10 || digits.length === 12) {
            conditions.push('cp.INN = ?');
            params.push(digits);
        } else {
            for (const word of searchWords(customer)) {
                conditions.push('LOWER(cp.NameCounterParty) LIKE ?');
                params.push(`%${word}%`);
            }
        }
    }
    const product = String(args.product ?? '').trim();
    if (product) {
        const match = nameMatchSql(ORDER_ITEM_NAME, product);
        if (match) {
            conditions.push(`EXISTS (SELECT 1 FROM itemsorders io ${ORDER_ITEM_JOINS}
                WHERE io.IDOrder = o.ID AND ${match.sql})`);
            params.push(...match.params);
        }
    }
    if (args.dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(args.dateFrom)) {
        conditions.push('o.DateOrder >= ?');
        params.push(args.dateFrom);
    }
    if (args.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(args.dateTo)) {
        conditions.push('o.DateOrder <= ?');
        params.push(args.dateTo);
    }
    if (!orderNumber && !customer && !product) {
        return { available: false, reason: 'Нужен номер заказа, покупатель или изделие — иначе это весь архив завода' };
    }

    const limit = Math.max(1, Math.min(15, Math.floor(Number(args.limit) || 8)));
    // Спрашивают про позицию («какой вентилятор») — сводку считаем по всем
    // подходящим заказам, а подробно отдаём только первые `limit`.
    const hasPartFilter = Boolean(nameMatchSql('d.NameDetail', String(args.part ?? '')));
    const fetchLimit = hasPartFilter ? SUMMARY_ORDERS_MAX : limit;
    const orders = await queryExternal<any>(
        'tseh',
        `SELECT o.ID, o.NumberSourceOrder, o.DateOrder, s.NameStatus, cp.NameCounterParty, cp.INN
           FROM Orders o
           LEFT JOIN CounterParties cp ON cp.ID = o.IDPurchaser
           LEFT JOIN StatusesOrders s ON s.ID = o.IDStatus
          WHERE ${conditions.join(' AND ')}
          ORDER BY o.DateOrder DESC
          LIMIT ${fetchLimit}`,
        params,
    );
    if (!orders.length) {
        return { available: true, orders: [], note: 'В ЦУ таких заказов нет. Старые заказы могли заводиться под другим номером — попробуйте по покупателю или ИНН.' };
    }

    const ids = orders.map((o) => Number(o.ID));
    const marks = ids.map(() => '?').join(',');

    const products = await queryExternal<any>(
        'tseh',
        `SELECT io.IDOrder, io.Number, ${ORDER_ITEM_NAME} AS Name
           FROM itemsorders io ${ORDER_ITEM_JOINS}
          WHERE io.IDOrder IN (${marks})`,
        ids,
    );

    const partWords = searchWords(String(args.part ?? ''));
    const partMatch = nameMatchSql('d.NameDetail', String(args.part ?? ''));
    const partFilter = partMatch ? ` AND ${partMatch.sql}` : '';
    const parts = await queryExternal<any>(
        'tseh',
        `SELECT n.IDOrder, d.ID, d.NameDetail, SUM(n.Number) AS Qty, c.NameCategory
           FROM itemsneedmaterialsinorder n
           JOIN details d ON d.ID = n.IDItem
           LEFT JOIN categories c ON c.ID = d.IDCategory
          WHERE n.TypeItem = 1 AND n.IDOrder IN (${marks})${partFilter}
          GROUP BY n.IDOrder, d.ID, d.NameDetail, c.NameCategory
          ORDER BY n.IDOrder, d.NameDetail
          LIMIT 3000`,
        [...ids, ...(partMatch?.params ?? [])],
    );

    const result: TsehOrderParts[] = orders.map((o) => {
        const id = Number(o.ID);
        return {
            tsehOrderId: id,
            ourNumber: o.NumberSourceOrder ? String(o.NumberSourceOrder) : null,
            date: o.DateOrder ? String(o.DateOrder instanceof Date ? o.DateOrder.toISOString().slice(0, 10) : o.DateOrder).slice(0, 10) : null,
            status: o.NameStatus ? String(o.NameStatus) : null,
            customer: o.NameCounterParty ? String(o.NameCounterParty) : null,
            inn: o.INN ? String(o.INN) : null,
            url: tsehOrderUrl(id),
            products: products
                .filter((p) => Number(p.IDOrder) === id)
                .map((p) => ({ name: String(p.Name ?? '').trim(), quantity: Number(p.Number) || 0 })),
            parts: parts
                .filter((p) => Number(p.IDOrder) === id)
                .map((p) => ({
                    id: Number(p.ID),
                    name: String(p.NameDetail ?? '').trim(),
                    quantity: Number(p.Qty) || 0,
                    category: p.NameCategory ? String(p.NameCategory) : null,
                })),
        };
    });

    return {
        available: true,
        orders: result.slice(0, limit),
        summary: partMatch ? summarizeParts(result, String(args.product ?? '')) : undefined,
        totalOrders: result.length,
        note: partMatch && result.every((o) => !o.parts.length)
            ? `В составе найденных заказов нет позиций со словами «${partWords.join(' ')}». Возможно, в ЦУ позиция названа иначе.`
            : null,
    };
}
