/**
 * Ссылки в веб-версию ЦехУспеха.
 *
 * Карточку заказа ЦУ открывает адрес `/?order=<ID>` (ID — внутренний номер
 * заказа в ЦУ, не наш). Наш номер заказа ЦУ хранит в Orders.NumberSourceOrder:
 * 52073 → 6645, 900558 → 7048 (сверено 03.12.2026).
 *
 * Зачем: юрист из карточки дела открывает сам заказ в ЦУ — рекламации и
 * производство живут там (решение Андрея 03.12.2026, доработка 101).
 */
import { supabase } from '@/utils/supabase';
import { externalDbConfigured, queryExternal } from '@/lib/shtab/external/client';

export const TSEH_WEB_URL = 'https://erp.zmksoft.ru';

export function tsehOrderUrl(tsehOrderId: number): string {
    return `${TSEH_WEB_URL}/?order=${tsehOrderId}`;
}

/**
 * ID заказа в ЦУ по нашему номеру.
 *
 * Сначала — ответ ЦУ из нашей очереди отправки (заказы с октября 2026), без
 * похода в чужую базу. Старые заказы заводились в ЦУ руками — их ищем в базе
 * ЦУ по номеру. Не нашли или база недоступна — null: ссылки просто не будет.
 */
export async function findTsehOrderId(orderNumber: string | null | undefined): Promise<number | null> {
    const number = String(orderNumber ?? '').trim();
    if (!number) return null;

    const { data: sent } = await supabase
        .from('tseh_production_outbox')
        .select('tseh_order_no')
        .eq('order_number', number)
        .not('tseh_order_no', 'is', null)
        .order('processed_at', { ascending: false })
        .limit(1)
        .maybeSingle();
    const fromOutbox = Number((sent as any)?.tseh_order_no);
    if (Number.isFinite(fromOutbox) && fromOutbox > 0) return fromOutbox;

    if (!externalDbConfigured('tseh')) return null;
    try {
        const rows = await queryExternal<{ ID: number }>(
            'tseh',
            'SELECT ID FROM Orders WHERE NumberSourceOrder = ? AND (Deleted IS NULL OR Deleted = 0) ORDER BY ID DESC LIMIT 1',
            [number],
        );
        const id = Number(rows[0]?.ID);
        return Number.isFinite(id) && id > 0 ? id : null;
    } catch (error) {
        console.warn('[tseh-web] заказ в ЦУ не нашли:', number, (error as Error)?.message);
        return null;
    }
}
