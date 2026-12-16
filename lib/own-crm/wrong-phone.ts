/**
 * «Не тот номер»: в карточке клиента записан телефон чужой компании.
 *
 * 15.12.2026 под контактом Тракресурса был номер «Торкомплекса» — ОКК предлагала
 * звонить туда снова и снова. Менеджер отмечает такой номер одним нажатием, и
 * «Позвонить» его больше не предлагает. Из карточки номер не удаляем: отметку
 * можно снять, если ошиблись.
 *
 * Отдельной таблицы нет: отметка — запись в истории клиента (`client_history_log`,
 * поле «Не тот номер»), последняя по номеру решает. Видно, кто и когда отметил.
 */
import { supabase } from '@/utils/supabase';

const FIELD = 'Не тот номер';
export const phoneKey = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);

/** Записи — от свежих к старым; отмечен номер, чья последняя запись — отметка, а не снятие. */
export function wrongPhonesFrom(rows: Array<{ old_value: string | null; new_value: string | null }>): string[] {
    const seen = new Set<string>();
    const wrong: string[] = [];
    for (const row of rows) {
        const key = phoneKey(row.new_value ?? row.old_value);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (row.new_value) wrong.push(key);
    }
    return wrong;
}

export async function loadWrongPhones(clientId: number | string): Promise<string[]> {
    const { data, error } = await supabase
        .from('client_history_log')
        .select('old_value, new_value')
        .eq('client_id', Number(clientId))
        .eq('field', FIELD)
        .order('occurred_at', { ascending: false })
        .limit(100);
    if (error) throw new Error(error.message);
    return wrongPhonesFrom((data ?? []) as any[]);
}

export async function setWrongPhone(
    clientId: number,
    phone: string,
    wrong: boolean,
    actor: { name: string | null; role: string | null },
): Promise<void> {
    const { error } = await supabase.from('client_history_log').insert({
        client_id: clientId,
        field: FIELD,
        old_value: wrong ? null : phone,
        new_value: wrong ? phone : null,
        actor,
        occurred_at: new Date().toISOString(),
    });
    if (error) throw new Error(error.message);
}
