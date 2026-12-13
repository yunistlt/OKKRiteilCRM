/**
 * Метка сводки Анны, собранной по нашей базе (`lib/insight-input.ts`, с 13.12.2026).
 *
 * Сводки без неё писала прежняя Анна по пустым данным — общими словами и с
 * выдуманным бюджетом. Роман и карточка заказа берут только сводки с меткой.
 * Отдельным модулем, чтобы метку могли читать и маршруты, и экран, не таща за
 * собой код агента.
 */
export const INSIGHT_SOURCE = 'own_db_2026_12';

export function isCurrentInsight(insights: unknown): boolean {
    return Boolean(
        insights &&
            typeof insights === 'object' &&
            (insights as { source?: unknown }).source === INSIGHT_SOURCE &&
            String((insights as { summary?: unknown }).summary ?? '').trim(),
    );
}
