/**
 * Метка сводки Анны, собранной по нашей базе (`lib/insight-input.ts`, с 13.12.2026).
 *
 * Сводки без неё писала прежняя Анна по пустым данным — общими словами и с
 * выдуманным бюджетом. Роман и карточка заказа берут только сводки с меткой.
 * Отдельным модулем, чтобы метку могли читать и маршруты, и экран, не таща за
 * собой код агента.
 */
export const INSIGHT_SOURCE = 'own_db_2026_12';

/**
 * По каким правилам Анна писала сводку. Поменяли правила по существу — меняем
 * метку: старые сводки остаются на экране, а Анна по очереди переделывает их,
 * когда заказ встаёт в «Мой день» (lib/sales-rop/anna-day.ts).
 */
export const INSIGHT_RULES = '2026-12-15';

/** Подпись к человеку из сводки: снабженца не выдаём за того, кто решает. */
export function lprLabel(lpr: { influence?: string | null } | null | undefined): string {
    return lpr?.influence === 'influencer' || lpr?.influence === 'technical' ? 'Контактное лицо' : 'Кто решает';
}

/** Сводка есть и сделана по нынешним правилам. */
export function isFreshInsight(insights: unknown): boolean {
    return isCurrentInsight(insights) && (insights as { rules?: unknown }).rules === INSIGHT_RULES;
}

export function isCurrentInsight(insights: unknown): boolean {
    return Boolean(
        insights &&
            typeof insights === 'object' &&
            (insights as { source?: unknown }).source === INSIGHT_SOURCE &&
            String((insights as { summary?: unknown }).summary ?? '').trim(),
    );
}
