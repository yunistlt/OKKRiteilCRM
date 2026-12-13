/**
 * Менеджер по развитию клиентов (роль `client_dev`).
 *
 * Решение владельца 13.12.2026: такой менеджер работает только с клиентами
 * развития — покупали, потом замолчали. Новые заявки ему не попадают ни в
 * каком случае: ни из почты, ни с сайта, ни со звонка с незнакомого номера,
 * ни по правилу «менеджер последнего заказа клиента», и при любом составе
 * пула распределения.
 *
 * Держится не на том, что его «просто нет в пуле», а здесь: распределение
 * спрашивает этот модуль и выбрасывает таких менеджеров.
 *
 * Кто такой менеджер — решает роль учётки (users.role / profiles.role),
 * привязанной к карточке менеджера (retail_crm_manager_id). Отдельного флага в
 * managers нет, чтобы правда была в одном месте.
 */
import { supabase } from '@/utils/supabase';
import { CLIENT_DEV_ROLE } from '@/lib/sales-roles';

// Список меняется раз в месяцы, а спрашивают его на каждую заявку — держим
// минуту в памяти процесса (нагрузка: 1 запрос в минуту на инстанс вместо
// запроса на каждое письмо и чат).
const TTL_MS = 60_000;
let cache: { at: number; ids: Set<number> } | null = null;

/** Карточки менеджеров (managers.id), за которыми стоит учётка с ролью client_dev. */
export async function getClientDevManagerIds(opts: { fresh?: boolean } = {}): Promise<Set<number>> {
    if (!opts.fresh && cache && Date.now() - cache.at < TTL_MS) return cache.ids;

    const [users, profiles] = await Promise.all([
        supabase.from('users').select('retail_crm_manager_id').eq('role', CLIENT_DEV_ROLE),
        supabase.from('profiles').select('retail_crm_manager_id').eq('role', CLIENT_DEV_ROLE),
    ]);
    if (users.error && profiles.error) {
        // Не знаем, кто менеджер развития, — не роняем приём заявок, но и
        // старый список не выбрасываем: он безопаснее пустого.
        return cache?.ids ?? new Set();
    }

    const ids = new Set<number>();
    for (const row of [...(users.data ?? []), ...(profiles.data ?? [])] as any[]) {
        const id = Number(row?.retail_crm_manager_id);
        if (Number.isFinite(id) && id > 0) ids.add(id);
    }
    cache = { at: Date.now(), ids };
    return ids;
}

export async function isClientDevManager(managerId: unknown): Promise<boolean> {
    const id = Number(managerId);
    if (!Number.isFinite(id) || id <= 0) return false;
    return (await getClientDevManagerIds()).has(id);
}

/** Убирает менеджеров развития из списка кандидатов на новую заявку. */
export async function withoutClientDev(ids: number[]): Promise<number[]> {
    if (!ids.length) return ids;
    const dev = await getClientDevManagerIds();
    return dev.size ? ids.filter((id) => !dev.has(Number(id))) : ids;
}

/** Для тестов. */
export function resetClientDevCache(): void {
    cache = null;
}
