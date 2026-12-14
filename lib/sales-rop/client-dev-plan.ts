/**
 * План дня менеджера по развитию клиентов (роль client_dev).
 *
 * Решения владельца 13.12.2026:
 *   • в «Моём дне» у него только «Развитие клиента» — клиенты, а не заказы
 *     (на экране открывается карточка клиента);
 *   • клиенты — покупатели ВСЕЙ компании, а не закреплённые за ним. Менеджера
 *     клиента не меняем: клиент остаётся у Лены, Иры, Жени. Нашлась
 *     потребность — менеджер развития заводит заказ и передаёт его в работу,
 *     менеджера ставит ОКК (lib/own-crm/dev-handoff.ts);
 *   • норма — не менее 100 контактов в день (client_dev_tasks_per_day);
 *   • клиента, которого ведёт менеджер развития, остальные по развитию не
 *     трогают — чтобы клиенту не звонили двое.
 *
 * Клиент — группа компаний, иначе ИНН, иначе карточка (как в зарплате).
 *
 * С 14.12.2026 клиентов отбирает Анна (`anna-client-dev.ts`): в фоне разбирает
 * пул развития и отмечает подходящих. Роман утром берёт только отмеченных и
 * проверяет их на сегодня — нет текущего заказа, не было звонка или письма за
 * `client_dev_touch_days` дней, не давали 90 дней — SQL `sales_client_dev_ready`;
 * «кого ведёт» — `sales_client_dev_busy_cards`
 * (migrations/20261214_client_dev_anna_marks.sql).
 */
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { purchases } from '@/lib/sales-rop/rules';
import type { Task } from '@/lib/sales-rop/rules';

/** Блок «Развитие клиентов» — единственное, что ставится менеджеру развития. */
const DEVELOPMENT_CODES = new Set(['development', 'reactivation', 'client_touch']);

export type ClientDevCandidate = {
    /** Клиент = группа компаний → ИНН → карточка (как в зарплате). */
    group_key?: string | null;
    client_key: string;
    client_name: string | null;
    /** Менеджер, за которым закреплён клиент (не меняется). */
    client_manager_id: number | string | null;
    sphere_name: string | null;
    orders_count: number | string | null;
    total_summ: number | string | null;
    days_since: number | null;
    own_categories: string[] | null;
    suggest_categories: string[] | null;
    last_order_id: number | string | null;
    last_order_number: string | null;
    /** Все карточки клиента (дубли по ИНН). */
    card_ids: Array<number | string> | null;
    /** Сколько юрлиц клиента покупали и как они называются. */
    entities?: number | null;
    entity_names?: string[] | null;
    /** Почему Анна отметила клиента для развития. */
    anna_reason?: string | null;
};

/** Сколько дней клиент не приходит менеджеру развития повторно и не возвращается другим в развитие. */
const NO_REPEAT_DAYS = 90;

const money = (n: number) => `${Math.round(n).toLocaleString('ru-RU')} ₽`;

/** Строка задачи: что брал, что предложить, и открытый вопрос. */
export function clientDevReason(r: ClientDevCandidate): string {
    const own = (r.own_categories ?? []).filter((c) => c !== 'Прочее' && c !== 'Доставка');
    const suggest = (r.suggest_categories ?? []).filter(Boolean);
    const names = (r.entity_names ?? []).filter(Boolean);
    const parts = [
        r.anna_reason ? `Анна: ${r.anna_reason.trim()}` : null,
        Number(r.entities ?? 1) > 1 && names.length ? `Группа из ${r.entities} юрлиц: ${names.join(', ')}.` : null,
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

/**
 * Кандидаты → задачи. Клиенты общие на всю компанию, поэтому делим их между
 * менеджерами развития по очереди, каждому — не больше нормы.
 */
export function buildClientDevTasks(rows: ClientDevCandidate[], devIds: number[], perDay: number): Task[] {
    const taken = new Map<number, number>();
    const tasks: Task[] = [];
    if (!devIds.length || perDay <= 0) return tasks;
    let turn = 0;
    for (const r of rows) {
        const orderId = Number(r.last_order_id);
        // Без заказа задачу не на что повесить: «Мой день» и итоги дня ведутся по заказу.
        if (!Number.isFinite(orderId) || orderId <= 0) continue;
        const free = devIds.filter((id) => (taken.get(id) ?? 0) < perDay);
        if (!free.length) break;
        const managerId = free[turn++ % free.length];
        taken.set(managerId, (taken.get(managerId) ?? 0) + 1);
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
 *   1) у них — только клиенты развития, сколько велит норма;
 *   2) у остальных — убирается работа вдолгую по клиентам, которых ведёт
 *      менеджер развития (`busyCards` — карточки таких клиентов; задачи
 *      развития к этому моменту уже привязаны к карточке клиента).
 */
export function applyClientDevPlan(
    plan: Map<number | null, Task[]>,
    devManagerIds: Set<number>,
    devTasks: Task[],
    busyCards: Set<number>,
): Map<number | null, Task[]> {
    for (const [managerId, tasks] of Array.from(plan.entries())) {
        if (managerId !== null && devManagerIds.has(Number(managerId))) {
            plan.delete(managerId);
            continue;
        }
        plan.set(
            managerId,
            tasks.filter((t) => !(DEVELOPMENT_CODES.has(String(t.reasonCode)) && t.clientCardId && busyCards.has(Number(t.clientCardId)))),
        );
    }
    for (const task of devTasks) {
        const list = plan.get(task.managerId) ?? [];
        list.push(task);
        plan.set(task.managerId, list);
    }
    return plan;
}

/**
 * Шаг утренней сборки: вызывается в конце collectTasks, после привязки задач
 * развития к карточкам клиентов. Без менеджеров развития ничего не меняет и в
 * базу не ходит дальше одного (кэшированного) запроса ролей. Нагрузка: два
 * запроса к базе раз в утро.
 */
export async function arrangeClientDevPlan(
    plan: Map<number | null, Task[]>,
    opts: { perDay: number; touchDays: number; skip?: (managerId: number) => boolean },
): Promise<Map<number | null, Task[]>> {
    const dev = Array.from(await getClientDevManagerIds());
    if (!dev.length) return plan;

    const working = dev.filter((id) => !opts.skip?.(id));
    const perDay = Math.max(0, Math.round(opts.perDay));
    // По очереди, а не разом: два запроса одновременно в 08:00 вместе с
    // остальным утренним прогоном и уронили план 14.12.2026.
    const picked = working.length && perDay
        ? await supabase.rpc('sales_client_dev_ready', {
              p_dev_ids: dev,
              p_limit: perDay * working.length,
              p_norepeat_days: NO_REPEAT_DAYS,
              p_touch_days: Math.max(0, Math.round(opts.touchDays)),
          })
        : { data: [], error: null };
    if (picked.error) throw new Error(picked.error.message);
    const busy = await supabase.rpc('sales_client_dev_busy_cards', { p_dev_ids: dev, p_days: NO_REPEAT_DAYS });
    if (busy.error) throw new Error(busy.error.message);

    const rows = (picked.data ?? []) as ClientDevCandidate[];
    const busyCards = new Set<number>(((busy.data ?? []) as Array<number | string>).map(Number));
    for (const r of rows) for (const id of r.card_ids ?? []) busyCards.add(Number(id));

    return applyClientDevPlan(plan, new Set(dev), buildClientDevTasks(rows, working, perDay), busyCards);
}
