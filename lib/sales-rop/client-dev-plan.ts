/**
 * План дня менеджера по развитию клиентов (роль client_dev).
 *
 * Решение владельца 13.12.2026:
 *   • у такого менеджера в «Моём дне» только «Развитие клиента» — по клиентам,
 *     закреплённым за ним (sales_client_relation.manager_id, он же менеджер
 *     карточки клиента). Текущие заявки, счета, «добить по оплате» ему не
 *     ставятся;
 *   • норма дня — своя (client_dev_tasks_per_day), а не общая;
 *   • в задаче — что клиент покупал, что предложить из соседних категорий и
 *     вопрос «что ещё вам изготовить»;
 *   • клиента, отданного в развитие, не трогают другие менеджеры: работа вдолгую
 *     по нему уходит только менеджеру развития.
 *
 * Отбор кандидатов — SQL `sales_client_dev_candidates`
 * (migrations/20261213_client_dev_plan.sql).
 */
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { purchases } from '@/lib/sales-rop/rules';
import type { Task } from '@/lib/sales-rop/rules';

/** Блок «Развитие клиентов» — единственное, что ставится менеджеру развития. */
const DEVELOPMENT_CODES = new Set(['development', 'reactivation', 'client_touch']);

export type ClientDevCandidate = {
    client_key: string;
    client_name: string | null;
    manager_id: number | string;
    sphere_name: string | null;
    orders_count: number | string | null;
    total_summ: number | string | null;
    days_since: number | null;
    own_categories: string[] | null;
    suggest_categories: string[] | null;
    last_order_id: number | string | null;
    last_order_number: string | null;
};

const money = (n: number) => `${Math.round(n).toLocaleString('ru-RU')} ₽`;

/** Строка задачи: что брал, что предложить, и открытый вопрос. */
export function clientDevReason(r: ClientDevCandidate): string {
    const own = (r.own_categories ?? []).filter((c) => c !== 'Прочее' && c !== 'Доставка');
    const suggest = (r.suggest_categories ?? []).filter(Boolean);
    const parts = [
        `${purchases(Number(r.orders_count ?? 0))} на ${money(Number(r.total_summ ?? 0))}` +
            (r.days_since !== null && r.days_since !== undefined ? `, последняя ${r.days_since} дн назад.` : '.'),
        own.length ? `Берёт: ${own.join(', ')}.` : 'Что брал — посмотрите прошлые заказы в карточке клиента.',
        suggest.length
            ? `Предложить из соседних категорий: такие клиенты${r.sphere_name ? ` в сфере «${r.sphere_name}»` : ''} берут ещё ${suggest.join(', ')}.`
            : null,
        'Спросить: что ещё вам изготовить?',
    ];
    return parts.filter(Boolean).join(' ');
}

/** Кандидаты → задачи, не больше нормы на каждого менеджера развития. */
export function buildClientDevTasks(rows: ClientDevCandidate[], perDay: number): Task[] {
    const taken = new Map<number, number>();
    const tasks: Task[] = [];
    for (const r of rows) {
        const managerId = Number(r.manager_id);
        const orderId = Number(r.last_order_id);
        // Без заказа задачу не на что повесить: «Мой день» и итоги дня ведутся по заказу.
        if (!Number.isFinite(orderId) || orderId <= 0) continue;
        const n = taken.get(managerId) ?? 0;
        if (n >= perDay) continue;
        taken.set(managerId, n + 1);
        tasks.push({
            orderId,
            number: String(r.last_order_number ?? ''),
            client: r.client_name ?? '',
            statusCode: 'development',
            statusName: 'Развитие',
            amount: Number(r.total_summ ?? 0),
            managerId,
            reasonCode: 'development',
            reasonText: clientDevReason(r),
            weight: Number(r.total_summ ?? 0),
        } as Task);
    }
    return tasks;
}

/**
 * Переставляет план под менеджеров развития:
 *   1) у них — только их клиенты развития, сколько велит норма;
 *   2) у остальных — убирается работа вдолгую по клиентам, отданным в развитие
 *      (`devCustomerOrders` — заказы карточек таких клиентов).
 */
export function applyClientDevPlan(
    plan: Map<number | null, Task[]>,
    devManagerIds: Set<number>,
    devTasks: Task[],
    devCustomerOrders: Set<number>,
): Map<number | null, Task[]> {
    for (const [managerId, tasks] of Array.from(plan.entries())) {
        if (managerId !== null && devManagerIds.has(Number(managerId))) {
            plan.delete(managerId);
            continue;
        }
        plan.set(
            managerId,
            tasks.filter((t) => !(DEVELOPMENT_CODES.has(String(t.reasonCode)) && devCustomerOrders.has(Number(t.orderId)))),
        );
    }
    for (const task of devTasks) {
        const list = plan.get(task.managerId) ?? [];
        list.push(task);
        plan.set(task.managerId, list);
    }
    return plan;
}

/** Заказы всех карточек клиентов, закреплённых за менеджерами развития. */
async function ordersOfDevClients(devManagerIds: number[]): Promise<Set<number>> {
    const result = new Set<number>();
    const { data: cards } = await supabase
        .from('clients')
        .select('id')
        .in('manager_id', devManagerIds.map(String));
    const cardIds = ((cards ?? []) as any[]).map((c) => Number(c.id)).filter((id) => id > 0);
    for (let i = 0; i < cardIds.length; i += 500) {
        const { data: orders } = await supabase
            .from('orders')
            .select('id')
            .in('customer_id', cardIds.slice(i, i + 500));
        for (const o of (orders ?? []) as any[]) result.add(Number(o.id));
    }
    return result;
}

/**
 * Шаг утренней сборки: вызывается в конце collectTasks. Без менеджеров
 * развития ничего не меняет и в базу не ходит дальше одного (кэшированного)
 * запроса ролей.
 */
export async function arrangeClientDevPlan(
    plan: Map<number | null, Task[]>,
    opts: { perDay: number; skip?: (managerId: number) => boolean },
): Promise<Map<number | null, Task[]>> {
    const dev = Array.from(await getClientDevManagerIds());
    if (!dev.length) return plan;

    const working = dev.filter((id) => !opts.skip?.(id));
    const { data, error } = working.length
        ? await supabase.rpc('sales_client_dev_candidates', { p_manager_ids: working })
        : { data: [], error: null };
    if (error) throw new Error(error.message);

    const tasks = buildClientDevTasks((data ?? []) as ClientDevCandidate[], Math.max(0, Math.round(opts.perDay)));
    return applyClientDevPlan(plan, new Set(dev), tasks, await ordersOfDevClients(dev));
}
