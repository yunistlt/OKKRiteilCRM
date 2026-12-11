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
    tender: 'Возможный дубль на тендер: другая организация, тот же товар и количество',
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
};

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
    const [statusNames, managers] = await Promise.all([
        loadStatusNames(),
        managerIds.length
            ? supabase.from('managers').select('id, first_name, last_name').in('id', managerIds)
            : Promise.resolve({ data: [] as any[] }),
    ]);
    const managerById = new Map<number, string>(
        ((managers.data ?? []) as any[]).map((m) => [Number(m.id), [m.first_name, m.last_name].filter(Boolean).join(' ')]),
    );

    for (const row of rows) {
        const matchedBy = ((row.matched_by ?? []) as string[]).filter((m): m is DuplicateMatch => m in MATCH_LABEL);
        if (!matchedBy.length) continue;

        const candidate: DuplicateCandidate = {
            orderNumber: String(row.dup_number ?? row.dup_order_id),
            client: row.dup_client ?? null,
            statusName: statusNames.get(String(row.dup_status ?? '')) ?? 'Статус не указан',
            manager: managerById.get(Number(row.dup_manager_id)) ?? null,
            createdAt: String(row.dup_created_at ?? '').slice(0, 10),
            matchedBy,
            matchedText: describeMatch(matchedBy),
            kind: row.kind === 'tender' ? 'tender' : 'repeat',
            matchedItems: row.matched_items ? String(row.matched_items) : null,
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
