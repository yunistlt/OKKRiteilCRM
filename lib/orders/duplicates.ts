/**
 * Похожие заказы — кандидаты в дубли.
 *
 * Просьба владельца 11.12.2026: девочки часто проверяют новый заказ на дубль,
 * а в «Моём дне» этого нет. Один читатель на две точки входа: инструмент Семёна
 * «проверь на дубль» и пометка на новых заявках в «Моём дне».
 *
 * Правило совпадения живёт в базе (`order_duplicate_candidates_v2`): два
 * вида — повтор заявки клиента (карточка, ИНН, почта, телефон) и дубль на
 * тендер (другой клиент, та же позиция по товару и количеству), окно ±30
 * дней, закрытые заказы не предлагаем. Здесь — только подписи и порядок.
 *
 * Это подсказка человеку, а не приговор: ничего не помечаем и не отменяем.
 */
import { supabase } from '@/utils/supabase';
import { loadStatusNames } from '@/lib/own-crm/status-code';

export type DuplicateMatch = 'client' | 'inn' | 'email' | 'phone' | 'items';

/** Что совпало — словами человека (ЗАКОН «в интерфейсе только человеческий язык»). */
export const MATCH_LABEL: Record<DuplicateMatch, string> = {
    client: 'та же карточка клиента',
    inn: 'тот же ИНН',
    email: 'та же почта',
    phone: 'тот же телефон',
    items: 'тот же товар и количество',
};

/**
 * Два вида дублей (владелец 11.12.2026):
 *   repeat — повтор заявки этого клиента (скорее всего, сбой распознавания);
 *   tender — другая организация просит тот же товар в том же количестве:
 *            похоже на тендер, купит только один.
 */
export type DuplicateKind = 'repeat' | 'tender';

export const KIND_LABEL: Record<DuplicateKind, string> = {
    repeat: 'Повтор заявки этого клиента',
    tender: 'Возможный дубль на тендер: другая организация, тот же товар, количество и город доставки',
};

export type DuplicateCandidate = {
    orderNumber: string;
    client: string | null;
    statusName: string;
    manager: string | null;
    createdAt: string;
    matchedBy: DuplicateMatch[];
    /** «тот же телефон и та же почта» — готовая строка для подписи. */
    matchedText: string;
    kind: DuplicateKind;
    /** Какие позиции совпали: «Шкаф ШРС-П-205 — 16 шт.». */
    matchedItems: string | null;
    /** «Город доставки (менеджерам ОП)» похожего заказа, как его написал менеджер. */
    deliveryCity: string | null;
    /**
     * Дубль на тендер: город доставки совпал (`same`) или у одного из заказов
     * не заполнен (`unknown`) — тогда решает человек. Разные города — не дубль,
     * такой заказ не показываем. У повтора заявки клиента — null.
     */
    cityMatch: 'same' | 'unknown' | null;
};

/** Поле заказа «Город доставки (менеджерам ОП)». */
const CITY_FIELD = 'gorod_dostavki_menedzheram_op';

// Слова, которые не называют место: «г. Тюмень» и «Тюмень» — один город.
const CITY_NOISE = new Set([
    'город', 'обл', 'область', 'край', 'респ', 'республика', 'район', 'округ', 'улица',
    'поселок', 'посёлок', 'село', 'деревня', 'россия', 'заказчик', 'адрес', 'доставка',
]);

/**
 * Слова-названия из свободного текста поля «Город доставки»: «г. Тюмень,»,
 * «Тюмень.СНТ», «Санкт Петербург, Кемерово». Кириллицу режем явным классом —
 * \w в JS-регулярках её не видит.
 */
export function cityWords(raw: string | null | undefined): Set<string> {
    const text = String(raw ?? '').toLowerCase().replace(/ё/g, 'е');
    const words = text.split(/[^a-zа-я0-9]+/).filter((w) => w.length >= 4 && !CITY_NOISE.has(w));
    return new Set(words);
}

/**
 * Город тот же — есть общее слово-название. Пустой город у любого из двух —
 * `unknown`: сравнить нечем.
 */
export function compareCities(a: string | null | undefined, b: string | null | undefined): 'same' | 'different' | 'unknown' {
    const wa = cityWords(a);
    const wb = cityWords(b);
    if (!wa.size || !wb.size) return 'unknown';
    return Array.from(wa).some((w) => wb.has(w)) ? 'same' : 'different';
}

/**
 * Группы статусов (с доски, `crm_status_groups`), в которых в карточке заказа
 * доступна кнопка «Поиск дубля»: заявка ещё не решена — новая, согласование
 * или тендер.
 *
 * Было (14.12.2026): только «Новый» и «Заявка квалифицирована». Но у новой
 * заявки почти никогда нет состава — товар лежит текстом письма (на 14.12 у 13
 * из 16 новых ни одной позиции), а дубль на тендер ищется по товару и
 * количеству. Сравнивать было нечего, поиск молчал. Владелец 14.12.2026:
 * открыть кнопку дальше — туда, где состав уже внесён. Группой, а не списком
 * кодов: новый статус в этих группах получит кнопку сам.
 */
export const DUPLICATE_SEARCH_GROUPS: readonly string[] = ['Новый', 'Согласование', 'Тендер'];

/** Можно ли искать дубль у заказа в статусе этой группы. */
export function canSearchDuplicates(statusGroup: string | null | undefined): boolean {
    return DUPLICATE_SEARCH_GROUPS.includes(String(statusGroup ?? '').trim());
}

/** Окно поиска в днях: решение владельца 11.12.2026 («14 дней мало»). */
export const DUPLICATE_WINDOW_DAYS = 30;

/**
 * Совпадение по контакту весомее, чем по одному составу: тот же состав бывает
 * у разных покупателей одного тендера, а тот же телефон — почти всегда тот же
 * человек. Поэтому сначала контакты, внутри — по числу совпавших примет.
 */
function rank(matchedBy: DuplicateMatch[]): number {
    const byContact = matchedBy.filter((m) => m !== 'items').length;
    return (byContact > 0 ? 100 : 0) + matchedBy.length;
}

export function describeMatch(matchedBy: DuplicateMatch[]): string {
    return matchedBy.map((m) => MATCH_LABEL[m] ?? m).join(', ');
}

/**
 * Кандидаты в дубли для нескольких заказов разом (по `order_id`).
 * Ключ результата — `order_id` проверяемого заказа.
 */
export async function loadDuplicateCandidates(orderIds: number[]): Promise<Map<number, DuplicateCandidate[]>> {
    const ids = Array.from(new Set(orderIds.filter((id) => Number.isFinite(id) && id > 0)));
    const result = new Map<number, DuplicateCandidate[]>();
    if (!ids.length) return result;

    const { data, error } = await supabase.rpc('order_duplicate_candidates_v2', {
        p_order_ids: ids,
        p_window_days: DUPLICATE_WINDOW_DAYS,
    });
    if (error) throw new Error(`Поиск дублей не сработал: ${error.message}`);

    const rows = (data ?? []) as any[];
    if (!rows.length) return result;

    const managerIds = Array.from(new Set(rows.map((r) => Number(r.dup_manager_id)).filter(Boolean)));
    // Город доставки — у дубля на тендер (владелец 14.12.2026: тот же товар,
    // то же количество и тот же город). Нужен обоим заказам пары.
    const cityIds = Array.from(new Set(
        rows.filter((r) => r.kind === 'tender').flatMap((r) => [Number(r.order_id), Number(r.dup_order_id)]).filter(Boolean),
    ));
    const [statusNames, managers, cities] = await Promise.all([
        loadStatusNames(),
        managerIds.length
            ? supabase.from('managers').select('id, first_name, last_name').in('id', managerIds)
            : Promise.resolve({ data: [] as any[] }),
        cityIds.length
            ? supabase.from('orders').select(`order_id, city:raw_payload->customFields->>${CITY_FIELD}`).in('order_id', cityIds)
            : Promise.resolve({ data: [] as any[] }),
    ]);
    const cityById = new Map<number, string | null>(
        ((cities.data ?? []) as any[]).map((o) => [Number(o.order_id), o.city ? String(o.city).trim() || null : null]),
    );
    const managerById = new Map<number, string>(
        ((managers.data ?? []) as any[]).map((m) => [Number(m.id), [m.first_name, m.last_name].filter(Boolean).join(' ')]),
    );

    for (const row of rows) {
        const matchedBy = ((row.matched_by ?? []) as string[]).filter((m): m is DuplicateMatch => m in MATCH_LABEL);
        if (!matchedBy.length) continue;

        const kind: DuplicateKind = row.kind === 'tender' ? 'tender' : 'repeat';
        const dupCity = cityById.get(Number(row.dup_order_id)) ?? null;
        let cityMatch: DuplicateCandidate['cityMatch'] = null;
        if (kind === 'tender') {
            const cmp = compareCities(cityById.get(Number(row.order_id)), dupCity);
            if (cmp === 'different') continue; // другой город — другой покупатель
            cityMatch = cmp;
        }

        const candidate: DuplicateCandidate = {
            orderNumber: String(row.dup_number ?? row.dup_order_id),
            client: row.dup_client ?? null,
            statusName: statusNames.get(String(row.dup_status ?? '')) ?? 'Статус не указан',
            manager: managerById.get(Number(row.dup_manager_id)) ?? null,
            createdAt: String(row.dup_created_at ?? '').slice(0, 10),
            matchedBy,
            matchedText: describeMatch(matchedBy),
            kind,
            matchedItems: row.matched_items ? String(row.matched_items) : null,
            deliveryCity: dupCity,
            cityMatch,
        };

        const key = Number(row.order_id);
        const list = result.get(key) ?? [];
        list.push(candidate);
        result.set(key, list);
    }

    for (const list of Array.from(result.values())) {
        list.sort((a, b) => rank(b.matchedBy) - rank(a.matchedBy) || b.createdAt.localeCompare(a.createdAt));
    }

    return result;
}

/**
 * Свободный поиск дубля — своими словами.
 *
 * Просьба Евгении Матвеевой и Ирины Гордеевой 14.12.2026 (заказ 900938, печь
 * 900/1100 на Омск): автопоиск ищет только тот же товар, количество и город, а
 * похожие запросы на печи у девочек лежали под другими названиями и городами —
 * нашли их через почту. Нужна «ячейка, в которую можно вписать наименование,
 * город, заказчика — любую информацию», как поиск в списке заказов.
 *
 * Ищет тем же поиском, что и список заказов (`orders_search_ranked`): товар,
 * покупатель, ИНН, почта, телефон, город доставки. Без окна в 30 дней и с
 * закрытыми заказами — решает человек, статус и дата видны в строке.
 */
export type FreeSearchHit = {
    orderNumber: string;
    client: string | null;
    statusName: string;
    manager: string | null;
    createdAt: string;
    deliveryCity: string | null;
    items: string | null;
};

/** Сколько строк показываем: человеку нужны верхние, а не весь перебор. */
export const FREE_SEARCH_LIMIT = 30;

export async function searchDuplicatesByText(query: string, excludeOrderId: number | null): Promise<FreeSearchHit[]> {
    const q = String(query ?? '').trim().slice(0, 200);
    if (!q) return [];

    const { data: ranked, error } = await supabase.rpc('orders_search_ranked', { q, max_rows: FREE_SEARCH_LIMIT + 1 });
    if (error) throw new Error(`Поиск не сработал: ${error.message}`);

    const ids = ((ranked ?? []) as Array<{ order_id: number }>)
        .map((r) => Number(r.order_id))
        .filter((id) => id && id !== excludeOrderId)
        .slice(0, FREE_SEARCH_LIMIT);
    if (!ids.length) return [];

    const { data: rows, error: rowsError } = await supabase
        .from('orders')
        .select(`order_id, number, status, created_at, manager_id, customer_name, contragent_name, items_text, city:raw_payload->customFields->>${CITY_FIELD}`)
        .in('order_id', ids);
    if (rowsError) throw new Error(`Поиск не сработал: ${rowsError.message}`);

    const list = (rows ?? []) as any[];
    const managerIds = Array.from(new Set(list.map((r) => Number(r.manager_id)).filter(Boolean)));
    const [statusNames, managers] = await Promise.all([
        loadStatusNames(),
        managerIds.length
            ? supabase.from('managers').select('id, first_name, last_name').in('id', managerIds)
            : Promise.resolve({ data: [] as any[] }),
    ]);
    const managerById = new Map<number, string>(
        ((managers.data ?? []) as any[]).map((m) => [Number(m.id), [m.first_name, m.last_name].filter(Boolean).join(' ')]),
    );
    const byId = new Map(list.map((r) => [Number(r.order_id), r]));

    // Порядок — как отдал поиск: сверху самые полные совпадения.
    return ids.flatMap((id) => {
        const r = byId.get(id);
        if (!r) return [];
        return [{
            orderNumber: String(r.number ?? r.order_id),
            client: r.contragent_name || r.customer_name || null,
            statusName: statusNames.get(String(r.status ?? '')) ?? 'Статус не указан',
            manager: managerById.get(Number(r.manager_id)) ?? null,
            createdAt: String(r.created_at ?? '').slice(0, 10),
            deliveryCity: r.city ? String(r.city).trim() || null : null,
            items: r.items_text ? String(r.items_text) : null,
        }];
    });
}

/**
 * С чего начать свободный поиск: первая позиция заказа без уточнений в скобках
 * и город доставки. «Камерная электропечь с выкатным подом (1100 °C, садка
 * 1000 кг)» + «Омск» → «Камерная электропечь с выкатным подом Омск».
 * Человек правит строку сам — это только заготовка.
 */
export function suggestDuplicateQuery(firstItemName: string | null | undefined, city: string | null | undefined): string {
    const item = String(firstItemName ?? '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const place = Array.from(cityWords(city)).join(' ');
    return [item, place].filter(Boolean).join(' ').trim();
}
