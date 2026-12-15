/** Запись отметок об открытии письма. Правила — `open-marks.ts`. */
import { supabase } from '@/utils/supabase';
import { letterToken, messageIdOf } from '@/lib/email/open-marks';

const TABLES = ['order_email_sends', 'client_email_sends'] as const;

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

    await Promise.all(TABLES.flatMap((table) => columns.map(async (column) => {
        const { error } = await supabase
            .from(table)
            .update({ [column]: at })
            .eq('message_id', messageIdOf(token))
            .eq('tracked', true)
            .is(column, null);
        if (error) console.warn('[open-marks] отметка не записалась:', error.message);
    }))).catch((e) => console.warn('[open-marks] отметка не записалась:', e?.message ?? e));
}
