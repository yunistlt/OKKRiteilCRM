/**
 * Файлы заказа и вкладка «Для производства» — в историю заказа.
 *
 * Раньше эти действия историю не писали вовсе: Ирина Гордеева отметила КП
 * для цеха в чужом заказе 54665, и в истории не осталось ни следа — «любой
 * сотрудник может внести изменения, и это не будет заметно» (доработка 106,
 * 08.12.2026). Пишем той же `writeOwnHistory`, что и правки заказа, с
 * автором из сессии.
 */
import { resolveOrderRef } from '@/lib/own-crm/order-ref';
import { writeOwnHistory, type HistoryEntry } from '@/lib/own-crm/history-write';

export async function logOrderFileHistory(
    orderNumber: string,
    entries: HistoryEntry[],
    actor: { actorId: number | null; actorName: string | null },
): Promise<void> {
    try {
        const ref = await resolveOrderRef(orderNumber);
        if (!ref) return;
        await writeOwnHistory(ref.orderId, entries, actor.actorId, null, actor.actorName);
    } catch (e: any) {
        // Действие с файлом важнее строки истории — не роняем его.
        console.warn('[order-file-history] не записал историю:', e?.message || e);
    }
}
