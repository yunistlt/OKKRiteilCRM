/** Запись отметок об открытии письма. Правила — `open-marks.ts`. */
import { supabase } from '@/utils/supabase';
import { letterToken, messageIdOf } from '@/lib/email/open-marks';

/**
 * Где искать письмо: письма менеджеров и Василисы — по Message-ID, письма
 * Елены посетителям сайта — по номеру самой записи.
 */
const PLACES: Array<{ table: string; key: 'message_id' | 'id' }> = [
    { table: 'order_email_sends', key: 'message_id' },
    { table: 'client_email_sends', key: 'message_id' },
    { table: 'lead_reminders', key: 'id' },
    { table: 'widget_wishlist_requests', key: 'id' },
];

/**
 * Пишем только ПЕРВЫЙ раз: повторные загрузки ничего не меняют.
 * Не бросает — клиент получает картинку и каталог, даже если база молчит.
 */
export async function markLetter(value: unknown, what: 'opened_at' | 'catalog_at'): Promise<void> {
    const token = letterToken(value);
    if (!token) return;

    const at = new Date().toISOString();
    // Нажал на каталог — значит, письмо открыл, даже если картинки у него отключены.
    const columns = what === 'catalog_at' ? (['catalog_at', 'opened_at'] as const) : (['opened_at'] as const);

    await Promise.all(PLACES.flatMap(({ table, key }) => columns.map(async (column) => {
        const { error } = await supabase
            .from(table)
            .update({ [column]: at })
            .eq(key, key === 'id' ? token : messageIdOf(token))
            .eq('tracked', true)
            .is(column, null);
        if (error) console.warn('[open-marks] отметка не записалась:', error.message);
    }))).catch((e) => console.warn('[open-marks] отметка не записалась:', e?.message ?? e));
}
