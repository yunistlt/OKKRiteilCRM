/**
 * Журнал действий в интерфейсе: общее для браузера и сервера.
 *
 * Зачем журнал: видеть, где люди спотыкаются, где им непонятно и какие клики
 * лишние (решение владельца 09.12.2026 — свой журнал, без внешних счётчиков,
 * пишем всех). Таблица `ui_events`, экран отчёта `/settings/ui-events`.
 *
 * Значения полей ввода не пишем никогда — только подпись элемента.
 */

export const UI_EVENT_TYPES = [
    'page_view',     // ушёл с экрана; duration_ms — сколько смотрел (вкладка видима)
    'click',         // щелчок по кнопке, ссылке, вкладке, полю
    'rage_click',    // 3+ щелчка в одно место за секунду: «не отвечает»
    'dead_click',    // щелчок, после которого на экране ничего не изменилось
    'form_abandon',  // заполнял поля и ушёл, ничего не сохранив
    'error',         // ошибка скрипта на странице
    'api_error',     // запрос к нашему API вернул ошибку
] as const;

export type UiEventType = (typeof UI_EVENT_TYPES)[number];

/** Одно событие так, как его шлёт браузер. */
export type UiEventInput = {
    /** Время в браузере, мс от 1970 года. */
    t: number;
    path: string;
    event: UiEventType;
    target?: string | null;
    durationMs?: number | null;
    details?: Record<string, unknown> | null;
};

export const UI_EVENTS_ENDPOINT = '/api/ui-events';

/** Сколько событий принимаем за один запрос — больше браузер не копит. */
export const UI_EVENTS_MAX_BATCH = 200;
/** Подпись элемента обрезаем: нужен смысл кнопки, а не абзац текста. */
export const UI_EVENTS_TARGET_MAX = 80;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Номер заказа или id: цифры, можно с буквой на конце («1038А»). */
const ID_RE = /^\d+[A-Za-zА-ЯЁа-яё]?$/;

/**
 * Адрес экрана без query и с [id] вместо номеров: «/orders/54932» и
 * «/orders/1038А» — один и тот же экран, считать их надо вместе.
 */
export function normalizeUiPath(pathname: string): string {
    const clean = (pathname || '/').split('?')[0].split('#')[0];
    const parts = clean.split('/').map((seg) => {
        if (!seg) return seg;
        let decoded = seg;
        try { decoded = decodeURIComponent(seg); } catch { /* оставляем как есть */ }
        return UUID_RE.test(decoded) || ID_RE.test(decoded) ? '[id]' : seg;
    });
    const joined = parts.join('/') || '/';
    return joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : joined;
}
