/**
 * Автор строки истории заказа — из сессии того, кто правит.
 *
 * Менеджера показываем по номеру из справочника. У кого номера менеджера нет
 * (владелец, ОКК, юрист), пишем имя: иначе правка читалась бы как «Система»
 * (доработка 105, 08.12.2026).
 */
type SessionUser = {
    retail_crm_manager_id?: number | null;
    first_name?: string | null;
    last_name?: string | null;
    username?: string | null;
    email?: string | null;
};

export type HistoryActor = { actorId: number | null; actorName: string | null };

export function historyActor(user: SessionUser | null | undefined): HistoryActor {
    const actorId = Number(user?.retail_crm_manager_id) || null;
    const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim()
        || String(user?.username ?? '').trim()
        || String(user?.email ?? '').trim();
    return { actorId, actorName: name || null };
}
