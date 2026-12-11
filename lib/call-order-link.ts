/**
 * Поиск в представлении call_order_link по звонку — только через эти функции.
 *
 * Фильтр по `telphin_call_id` база не может опустить внутрь представления и
 * перебирает все привязки (~1,1 с на запрос). Колонка `call_key` — тот же
 * идентификатор заглавными буквами из самой привязки, и фильтр по ней идёт в
 * индекс (~0,1 мс). См. migrations/20261210_call_order_link_call_key.sql.
 */

/** Ключ звонка в том виде, в каком его хранит call_key. */
export function callKeyOf(telphinCallId: unknown): string {
    return String(telphinCallId ?? '').toUpperCase();
}

/** Привязки одного звонка. Точное совпадение идентификатора сохраняется. */
export function whereCallId<Q>(query: Q, telphinCallId: unknown): Q {
    return (query as any).eq('call_key', callKeyOf(telphinCallId)).eq('telphin_call_id', String(telphinCallId ?? ''));
}

/**
 * Привязки нескольких звонков. Только по ключу: второй список того же размера
 * удвоил бы адрес запроса, а пачки здесь по 300 идентификаторов.
 */
export function whereCallIds<Q>(query: Q, telphinCallIds: unknown[]): Q {
    return (query as any).in('call_key', Array.from(new Set(telphinCallIds.map(callKeyOf))));
}
