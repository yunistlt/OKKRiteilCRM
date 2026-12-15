/** Отметки письма для экрана. Без зависимостей: читает и сервер, и браузер. */
export type LetterMarks = { openedAt: string | null; catalogAt: string | null };

/** null — письмо ушло без отметки (до вечера 15.12.2026): про него сказать нечего. */
export function letterMarks(row: { tracked?: unknown; opened_at?: unknown; catalog_at?: unknown }): LetterMarks | null {
    if (!row.tracked) return null;
    return {
        openedAt: row.opened_at ? String(row.opened_at) : null,
        catalogAt: row.catalog_at ? String(row.catalog_at) : null,
    };
}
