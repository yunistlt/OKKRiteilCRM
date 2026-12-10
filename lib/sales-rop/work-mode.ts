/**
 * Формат работы менеджера — пофамильно (решение владельца 10.12.2026).
 *
 *   orders_list — «Работа по Списку заказов»: как было, менеджер сам выбирает заказ;
 *   my_day      — «Работа по Моему дню»: план дня → одна карточка заказа → «Дальше».
 *
 * Хранится в `managers.work_mode`. Коды — только для логики, людям — названия.
 */
export type WorkMode = 'orders_list' | 'my_day';

export const WORK_MODES: Array<{ code: WorkMode; name: string }> = [
    { code: 'orders_list', name: 'Работа по Списку заказов' },
    { code: 'my_day', name: 'Работа по Моему дню' },
];

export const DEFAULT_WORK_MODE: WorkMode = 'orders_list';

export function normalizeWorkMode(value: unknown): WorkMode {
    return value === 'my_day' ? 'my_day' : DEFAULT_WORK_MODE;
}
