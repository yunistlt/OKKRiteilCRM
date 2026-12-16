/**
 * План дня — тот самый, который бот-РОП присылает утром в Telegram.
 *
 * Менеджеру — его собственные задачи: не сводка по отделу, а то, что делать
 * сегодня ему. Руководителю своих задач нет, и пустое окно ему без толку,
 * поэтому он видит план всего отдела, разложенный по людям (требование
 * владельца 01.10.2026).
 *
 * Состав берём из того же `sales_rop_task`, что и письмо бота: второй источник
 * правды разошёлся бы с чатом в первый же день.
 */
import { NextResponse } from 'next/server';
import { TASK_DONE_RULE } from '@/lib/sales-rop/touch-rules';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { compareByPriority, taskBlock } from '@/lib/sales-rop/rules';
import { isPlanGated, PLAN_GATED } from '@/lib/training/talk';
import { loadNow } from '@/lib/sales-rop/now';
import { planFromNowDay } from '@/lib/sales-rop/now-plan';
import { normalizeWorkMode } from '@/lib/sales-rop/work-mode';

export const dynamic = 'force-dynamic';

/** Роли, которые отвечают за отдел целиком, а не за свои заказы. */
const CHIEF_ROLES = new Set(['admin', 'rop', 'okk']);

type TaskRow = {
    order_id: number;
    order_number: string;
    client: string | null;
    amount: number | null;
    reason_text: string | null;
    status_name: string | null;
    touched: boolean | null;
    touch_kind: string | null;
    manager_id: number;
    reason_code: string | null;
    weight: number | null;
    client_card_id: number | null;
};

/**
 * Порядок — тот же, что в утреннем письме: блок «текущие активные заявки»,
 * потом «развитие клиента» (решение владельца 28.10.2026). Раньше панель
 * сортировала по сумме, и развитие клиента с его прошлыми покупками
 * оказывалось выше висящего счёта.
 */
function sortByPriority(rows: TaskRow[]): TaskRow[] {
    return [...rows].sort((a, b) =>
        compareByPriority(
            { reasonCode: String(a.reason_code ?? ''), weight: Number(a.weight ?? 0) },
            { reasonCode: String(b.reason_code ?? ''), weight: Number(b.weight ?? 0) },
        ),
    );
}

function toTask(row: TaskRow) {
    return {
        block: taskBlock(String(row.reason_code ?? '')),
        orderId: Number(row.order_id),
        orderNumber: String(row.order_number ?? ''),
        client: row.client || 'Покупатель не указан',
        clientCardId: row.client_card_id ? Number(row.client_card_id) : null,
        amount: Number(row.amount ?? 0),
        reason: row.reason_text || '',
        statusName: row.status_name || '',
        done: row.touched === true,
        doneBy: row.touch_kind || null,
    };
}

const RULE =
    TASK_DONE_RULE;

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) {
        return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    }

    const url = new URL(request.url);
    const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
    const isChief = CHIEF_ROLES.has(String(session.user.role));
    // Руководитель проверяет день менеджера («Что делать сейчас», ?as=) — и план
    // видит его глазами, а не весь отдел.
    const asManager = isChief ? Number(url.searchParams.get('as') ?? 0) || 0 : 0;
    const ownManagerId = asManager || Number(session.user.retail_crm_manager_id ?? 0);

    const columns =
        'order_id, order_number, client, amount, reason_text, status_name, touched, touch_kind, manager_id, reason_code, weight, client_card_id';

    // Менеджеру развития до тренировки «Разговор» клиентов не выдаём.
    if (ownManagerId && !isChief && await isPlanGated(ownManagerId)) {
        return NextResponse.json({ scope: 'own', date, tasks: [], total: 0, done: 0, rule: PLAN_GATED, letter: null });
    }

    // «Работа по Моему дню»: план — тот же, что у экрана, со всеми заказами дня
    // (дата контакта, задачи в карточках, ИИ-РОП) и отложенными (владелец 11.12.2026).
    if (ownManagerId && (!isChief || asManager)) {
        const { data: m } = await supabase.from('managers').select('work_mode').eq('id', ownManagerId).maybeSingle();
        if (normalizeWorkMode((m as any)?.work_mode) === 'my_day') {
            const own = Number(session.user.retail_crm_manager_id ?? 0);
            const day = await loadNow({ managerId: ownManagerId, preview: Boolean(asManager) && asManager !== own, peek: true });
            const { data: message } = await supabase
                .from('sales_rop_morning_message')
                .select('text')
                .eq('plan_date', day.date)
                .eq('manager_id', ownManagerId)
                .maybeSingle();
            return NextResponse.json({
                scope: 'own',
                date: day.date,
                ...planFromNowDay(day),
                rule: day.rule,
                letter: (message as any)?.text ?? null,
            });
        }
    }

    // Менеджер со своим планом видит только его — чужие задачи ему не работа.
    if (ownManagerId && (!isChief || asManager)) {
        const { data, error } = await supabase
            .from('sales_rop_task')
            .select(columns)
            .eq('plan_date', date)
            .eq('manager_id', ownManagerId);

        if (error) return NextResponse.json({ error: error.message }, { status: 500 });

        const tasks = sortByPriority((data ?? []) as TaskRow[]).map(toTask);

        // Текст утреннего сообщения — тот же, что ушёл в Telegram, с пояснениями
        // и советами. Его читают утром целиком, прежде чем браться за работу.
        const { data: message } = await supabase
            .from('sales_rop_morning_message')
            .select('text')
            .eq('plan_date', date)
            .eq('manager_id', ownManagerId)
            .maybeSingle();

        return NextResponse.json({
            scope: 'own',
            date,
            tasks,
            total: tasks.length,
            done: tasks.filter((t) => t.done).length,
            rule: RULE,
            letter: (message as any)?.text ?? null,
        });
    }

    // Руководитель — весь отдел, по людям: кто сколько должен отработать сегодня.
    const { data, error } = await supabase
        .from('sales_rop_task')
        .select(columns)
        .eq('plan_date', date);

    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const rows = sortByPriority((data ?? []) as TaskRow[]);
    const managerIds = Array.from(new Set(rows.map((r) => Number(r.manager_id)).filter(Boolean)));

    const names = new Map<number, string>();
    if (managerIds.length) {
        const { data: managers } = await supabase
            .from('managers')
            .select('id, first_name, last_name')
            .in('id', managerIds);

        for (const m of ((managers ?? []) as any[])) {
            names.set(Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' ') || `Менеджер ${m.id}`);
        }
    }

    const byManager = new Map<number, ReturnType<typeof toTask>[]>();
    for (const row of rows) {
        const id = Number(row.manager_id);
        if (!byManager.has(id)) byManager.set(id, []);
        byManager.get(id)!.push(toTask(row));
    }

    const managers = Array.from(byManager.entries())
        .map(([managerId, tasks]) => ({
            managerId,
            name: names.get(managerId) || `Менеджер ${managerId}`,
            tasks,
            total: tasks.length,
            done: tasks.filter((t) => t.done).length,
        }))
        .sort((a, b) => b.total - a.total);

    // Руководителю — письма всех менеджеров подряд: он читает то же, что и они.
    const { data: messages } = await supabase
        .from('sales_rop_morning_message')
        .select('manager_id, text')
        .eq('plan_date', date);

    const letterByManager = new Map<number, string>(
        ((messages ?? []) as any[]).map((m) => [Number(m.manager_id), String(m.text)]),
    );

    const letter = managers
        .map((m) => letterByManager.get(m.managerId))
        .filter(Boolean)
        .join('\n\n— — —\n\n') || null;

    return NextResponse.json({
        scope: 'department',
        date,
        managers,
        total: rows.length,
        done: rows.filter((r) => r.touched === true).length,
        rule: RULE,
        letter,
    });
}
