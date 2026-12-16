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
 * пул развития и отмечает подходящих. С 15.12.2026 список на день готовит
 * фон до 08:00 МСК (`prepareClientDevDay`), Роман утром берёт готовое. Фон
 * проверяет отмеченных на сегодня — нет текущего заказа, не было звонка или письма за
 * `client_dev_touch_days` дней, не давали 90 дней — SQL `sales_client_dev_ready`;
 * «кого ведёт» — `sales_client_dev_busy_cards`
 * (migrations/20261214_client_dev_anna_marks.sql).
 */
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { purchases, taskRow } from '@/lib/sales-rop/rules';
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
export const NO_REPEAT_DAYS = 90;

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
 * Выход на мощность (владелец 14.12.2026): 100 контактов в день — целевая
 * норма, выход на неё за первый месяц работы. Норма дня — по неделе от даты
 * выхода: шаги `ramp` по неделям (25, 50, 75, 90), дальше — полная норма.
 * Даты выхода нет — сразу полная норма. Шаг выше полной нормы её не превышает.
 */
export function clientDevNormForDay(params: {
    fullNorm: number;
    startDate: string | null | undefined;
    ramp: number[];
    today: string;
}): number {
    const full = Math.max(0, Math.round(params.fullNorm));
    const start = String(params.startDate ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return full;
    const days = Math.floor((Date.parse(`${params.today}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);
    if (!Number.isFinite(days) || days < 0) return full;
    const step = params.ramp[Math.floor(days / 7)];
    return step == null ? full : Math.min(full, Math.max(0, Math.round(step)));
}

/** «139:2026-12-14, 200:2027-01-10» → менеджер → дата выхода. */
export function parseClientDevStarts(raw: unknown): Map<number, string> {
    const out = new Map<number, string>();
    for (const part of String(raw ?? '').split(',')) {
        const m = part.trim().match(/^(\d+)\s*:\s*(\d{4}-\d{2}-\d{2})$/);
        if (m) out.set(Number(m[1]), m[2]);
    }
    return out;
}

/** «25,50,75,90» → [25, 50, 75, 90]. */
export function parseClientDevRamp(raw: unknown): number[] {
    return String(raw ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .map(Number)
        .filter((x) => Number.isFinite(x) && x >= 0);
}

/**
 * Кандидаты → задачи. Клиенты общие на всю компанию, поэтому делим их между
 * менеджерами развития по очереди, каждому — не больше его нормы дня.
 */
export function buildClientDevTasks(
    rows: ClientDevCandidate[],
    devIds: number[],
    perDay: number | ((managerId: number) => number),
): Task[] {
    const taken = new Map<number, number>();
    const tasks: Task[] = [];
    const normOf = (id: number) => Math.max(0, Math.round(typeof perDay === 'function' ? perDay(id) : perDay));
    if (!devIds.length || devIds.every((id) => normOf(id) <= 0)) return tasks;
    let turn = 0;
    for (const r of rows) {
        const orderId = Number(r.last_order_id);
        // Без заказа задачу не на что повесить: «Мой день» и итоги дня ведутся по заказу.
        if (!Number.isFinite(orderId) || orderId <= 0) continue;
        const free = devIds.filter((id) => (taken.get(id) ?? 0) < normOf(id));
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

/** Сколько раз повторить тяжёлый подбор. Оборванная попытка не пропадает: прочитанное с диска остаётся в памяти базы, следующая идёт быстрее. */
const PICK_ATTEMPTS = 3;

async function rpcWithRetry<T>(name: string, args: Record<string, unknown>, attempts = PICK_ATTEMPTS): Promise<T> {
    let last = '';
    for (let i = 0; i < attempts; i += 1) {
        const { data, error } = await supabase.rpc(name, args);
        if (!error) return data as T;
        last = error.message;
        // Повтор помогает только от таймаута; остальные ошибки повтором не лечатся.
        if (!/timeout/i.test(last)) break;
    }
    throw new Error(last);
}

/** Строка готового списка (`sales_client_insight`) → кандидат с «дней назад» на день плана. */
export function readyRowToCandidate(
    row: { client_key: string; dev_reason: string | null; dev_candidate: any },
    today: string,
): ClientDevCandidate {
    const { last_purchase_on: last, ...snapshot } = row.dev_candidate ?? {};
    const days = last ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86_400_000) : NaN;
    return {
        ...snapshot,
        client_key: row.client_key,
        days_since: Number.isFinite(days) ? days : null,
        anna_reason: row.dev_reason,
    } as ClientDevCandidate;
}

/** Готовый список на день по порядку выдачи. Пусто — фон его не подготовил. */
async function loadPreparedClients(today: string, limit: number): Promise<ClientDevCandidate[]> {
    const { data, error } = await supabase
        .from('sales_client_insight')
        .select('client_key, dev_reason, dev_candidate')
        .eq('dev_ready_on', today)
        .not('dev_candidate', 'is', null)
        .order('dev_ready_rank', { ascending: true })
        .limit(limit);
    if (error) throw new Error(error.message);
    return ((data ?? []) as any[]).map((r) => readyRowToCandidate(r, today));
}

/** Задача перенесена со вчера — по этой пометке её ставит «Мой день» (ensureCarryOver). */
export const CARRIED_PREFIX = 'Перенесено с ';

/** Клиент вернулся в день, который менеджер назначил сам (владелец 16.12.2026). */
export const DUE_PREFIX = 'По вашей дате ';

export type ClientDevDue = {
    manager_id: number | string;
    client_id: number | string;
    due_on: string;
    comment: string | null;
    order_id: number | string;
    order_number: string | null;
    client_name: string | null;
    amount: number | string | null;
    reason_text: string | null;
};

/** Прошлое пояснение задачи — без пометок о переносе и прежней дате. */
const plainReason = (text: string | null | undefined) =>
    String(text ?? '')
        .replace(/^Перенесено с \d\d\.\d\d, не сделано\. /, '')
        .replace(/^По вашей дате [^\n]*\n/, '');

/** Дата следующего контакта наступила — задача тому, кто её поставил. */
export function dueTask(r: ClientDevDue): Task {
    const ddmm = String(r.due_on).slice(0, 10).split('-').reverse().slice(0, 2).join('.');
    const comment = String(r.comment ?? '').replace(/\s+/g, ' ').trim();
    return {
        orderId: Number(r.order_id),
        number: String(r.order_number ?? ''),
        client: r.client_name ?? '',
        statusCode: 'development',
        statusName: 'Развитие',
        amount: Number(r.amount ?? 0),
        managerId: Number(r.manager_id),
        reasonCode: 'development',
        reasonText: `${DUE_PREFIX}${ddmm}${comment ? `: «${comment}»` : ''}.\n${plainReason(r.reason_text)}`.trim(),
        weight: Number(r.amount ?? 0),
        clientCardId: Number(r.client_id),
    } as Task;
}

/**
 * Менеджер развития прозвонил перенесённый остаток — пора выдать новых
 * (владелец 15.12.2026: «завтрашних не даём, пока не прозвонит вчерашних»).
 * Да, только если весь план дня — перенос и клиенты по его же датам, и ни одного несделанного в нём нет:
 * новых сегодня уже давали — второй раз не выдаём.
 */
export function shouldIssueAfterLeftovers(
    tasks: Array<{ reason_code?: string | null; reason_text?: string | null }>,
    openDevelopment: number,
): boolean {
    const dev = tasks.filter((t) => t.reason_code === 'development');
    const notNew = (text: string) => text.startsWith(CARRIED_PREFIX) || text.startsWith(DUE_PREFIX);
    return openDevelopment === 0 && dev.length > 0 && dev.every((t) => notNew(String(t.reason_text ?? '')));
}

/**
 * Выдаёт менеджеру развития норму дня из готового списка. Только список,
 * подготовленный фоном: тяжёлый подбор с экрана не запускаем. Клиентов, которые
 * сегодня уже стоят в чьём-то плане, пропускаем. Возвращает, сколько выдано.
 */
export async function issueClientDevDay(managerId: number, today: string): Promise<number> {
    const { data: settings, error: setErr } = await supabase
        .from('sales_rop_settings')
        .select('key, value')
        .in('key', ['client_dev_tasks_per_day', 'client_dev_start_dates', 'client_dev_ramp']);
    if (setErr) throw new Error(setErr.message);
    const map = new Map(((settings ?? []) as any[]).map((r) => [String(r.key), r.value]));
    const norm = clientDevNormForDay({
        fullNorm: Number(map.get('client_dev_tasks_per_day') ?? 0) || 0,
        startDate: parseClientDevStarts(map.get('client_dev_start_dates')).get(managerId),
        ramp: parseClientDevRamp(map.get('client_dev_ramp') ?? '25,50,75,90'),
        today,
    });
    if (norm <= 0) return 0;

    const [prepared, { data: planned, error: planErr }] = await Promise.all([
        loadPreparedClients(today, 1000),
        supabase.from('sales_rop_task').select('order_id, client_card_id, manager_id, reason_text').eq('plan_date', today),
    ]);
    if (planErr) throw new Error(planErr.message);
    // Клиенты по датам менеджера — часть его нормы, а не сверх неё.
    const due = ((planned ?? []) as any[]).filter((t) =>
        Number(t.manager_id) === managerId && String(t.reason_text ?? '').startsWith(DUE_PREFIX)).length;
    if (norm - due <= 0) return 0;
    const cards = new Set(((planned ?? []) as any[]).map((t) => Number(t.client_card_id)).filter(Boolean));
    const orders = new Set(((planned ?? []) as any[]).map((t) => Number(t.order_id)));
    const free = prepared.filter((r) =>
        (r.card_ids ?? []).length > 0
        && !orders.has(Number(r.last_order_id))
        && !(r.card_ids ?? []).some((id) => cards.has(Number(id))));
    const tasks = buildClientDevTasks(free, [managerId], norm - due);
    if (!tasks.length) return 0;

    // Карточка клиента — владелец последнего заказа, она же в списке карточек клиента.
    const { data: owners } = await supabase.from('orders').select('order_id, customer_id').in('order_id', tasks.map((t) => t.orderId));
    const ownerOf = new Map(((owners ?? []) as any[]).map((o) => [Number(o.order_id), Number(o.customer_id)]));
    const cardsOf = new Map(free.map((r) => [Number(r.last_order_id), (r.card_ids ?? []).map(Number)]));
    const rows = tasks.map((t) => {
        const own = cardsOf.get(t.orderId) ?? [];
        const owner = ownerOf.get(t.orderId);
        return taskRow(today, { ...t, clientCardId: owner && own.includes(owner) ? owner : own[0] });
    });
    const { data, error } = await supabase
        .from('sales_rop_task')
        .upsert(rows, { onConflict: 'plan_date,task_key', ignoreDuplicates: true })
        .select('id');
    if (error) throw new Error(error.message);
    return (data ?? []).length;
}

/**
 * Фоновая подготовка списка на день — до утреннего плана, крон
 * `/api/cron/client-dev-prepare`. Список уже есть — в базу за подбором не ходим.
 *
 * Зачем отдельно: подбор читает заказы, звонки и письма, и на холодном диске не
 * укладывается в 8 с. 15.12.2026 в 08:00 он оборвался, и менеджер развития
 * остался без плана на весь день. Готовим на полную норму: сколько взять из
 * списка сегодня, решает утренняя сборка.
 */
export async function prepareClientDevDay(opts: {
    today: string;
    fullNorm: number;
    touchDays: number;
}): Promise<{ prepared: number; already: boolean }> {
    const dev = Array.from(await getClientDevManagerIds());
    const limit = Math.max(0, Math.round(opts.fullNorm)) * dev.length;
    if (!limit) return { prepared: 0, already: false };

    const { data: have, error } = await supabase
        .from('sales_client_insight')
        .select('client_key')
        .eq('dev_ready_on', opts.today)
        .limit(1);
    if (error) throw new Error(error.message);
    if (have?.length) return { prepared: 0, already: true };

    const prepared = await rpcWithRetry<number>('sales_client_dev_prepare', {
        p_day: opts.today,
        p_dev_ids: dev,
        p_limit: limit,
        p_norepeat_days: NO_REPEAT_DAYS,
        p_touch_days: Math.max(0, Math.round(opts.touchDays)),
    });
    return { prepared: Number(prepared ?? 0), already: false };
}

/**
 * Шаг утренней сборки: вызывается в конце collectTasks, после привязки задач
 * развития к карточкам клиентов. Без менеджеров развития ничего не меняет и в
 * базу не ходит дальше одного (кэшированного) запроса ролей. Нагрузка: два
 * лёгких запроса раз в утро; тяжёлый подбор — только если фон не успел.
 */
export async function arrangeClientDevPlan(
    plan: Map<number | null, Task[]>,
    opts: {
        today: string;
        perDay: number | ((managerId: number) => number);
        touchDays: number;
        /** Новых клиентов сегодня не даём (не прозвонен остаток). Клиентов по его датам — даём. */
        skip?: (managerId: number) => boolean;
        /** Менеджера сегодня нет: не даём ничего, клиенты по датам придут в первый рабочий день. */
        absent?: (managerId: number) => boolean;
    },
): Promise<Map<number | null, Task[]>> {
    const dev = Array.from(await getClientDevManagerIds());
    if (!dev.length) return plan;

    // Сначала клиенты, которым менеджер сам назначил дату: они входят в норму.
    const dueRows = (await rpcWithRetry<ClientDevDue[] | null>('sales_client_dev_due', { p_dev_ids: dev, p_today: opts.today })) ?? [];
    const dueTasks = dueRows.filter((r) => !opts.absent?.(Number(r.manager_id))).map(dueTask);
    const dueCount = (id: number) => dueTasks.filter((t) => Number(t.managerId) === id).length;

    const working = dev.filter((id) => !opts.skip?.(id) && !opts.absent?.(id));
    const normOf = (id: number) => Math.max(0, Math.round(typeof opts.perDay === 'function' ? opts.perDay(id) : opts.perDay) - dueCount(id));
    const limit = working.reduce((sum, id) => sum + normOf(id), 0);

    let rows: ClientDevCandidate[] = [];
    if (limit > 0) {
        rows = await loadPreparedClients(opts.today, limit);
        if (!rows.length) {
            rows = (await rpcWithRetry<ClientDevCandidate[] | null>('sales_client_dev_ready', {
                p_dev_ids: dev,
                p_limit: limit,
                p_norepeat_days: NO_REPEAT_DAYS,
                p_touch_days: Math.max(0, Math.round(opts.touchDays)),
            })) ?? [];
        }
    }
    const busy = await rpcWithRetry<Array<number | string> | null>('sales_client_dev_busy_cards', { p_dev_ids: dev, p_days: NO_REPEAT_DAYS });

    const busyCards = new Set<number>((busy ?? []).map(Number));
    for (const r of rows) for (const id of r.card_ids ?? []) busyCards.add(Number(id));
    for (const r of dueRows) busyCards.add(Number(r.client_id));

    return applyClientDevPlan(plan, new Set(dev), [...dueTasks, ...buildClientDevTasks(rows, working, normOf)], busyCards);
}
