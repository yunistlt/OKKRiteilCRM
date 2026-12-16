/**
 * Чей урок «Разговор» открыт. Менеджер развития — свой. Владелец проверяет урок
 * на данных первого менеджера развития: его попытки пишутся отдельно и допуска не дают.
 */
export function resolveTrainee(
    session: { user?: { role?: string | null; retail_crm_manager_id?: unknown } | null } | null,
    devIds: Set<number>,
): { managerId: number; preview: boolean } | { error: string; status: number } {
    if (!session?.user) return { error: 'Неавторизован', status: 401 };
    const own = Number(session.user.retail_crm_manager_id ?? 0);
    if (own && devIds.has(own)) return { managerId: own, preview: false };
    if (session.user.role !== 'admin') return { error: 'Урок — для менеджера по развитию клиентов', status: 403 };
    const first = Array.from(devIds).sort((a, b) => a - b)[0];
    return first ? { managerId: first, preview: true } : { error: 'Менеджеров по развитию клиентов нет', status: 409 };
}
