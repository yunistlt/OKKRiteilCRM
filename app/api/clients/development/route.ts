/**
 * Клиенты развития: отбор и перезакрепление на менеджера по развитию клиентов.
 *
 * ТЗ владельца 13.12.2026, п. 5. GET — отбор по фильтрам со сводкой «у кого
 * сколько»; POST без confirm — предпросмотр (сколько клиентов, у кого забираем,
 * на какую сумму); POST с confirm — перезакрепление одним действием. Меняется
 * менеджер карточки клиента, история заказов не трогается, каждая передача
 * пишется в журнал (client_dev_assignments) и историю карточки.
 *
 * Сотрудникам и клиентам ничего не отправляется.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';

export const dynamic = 'force-dynamic';

const MAX_ROWS = 1000;

const num = (v: string | null) => (v === null || v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const list = (v: string | null) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);

async function managerNames(): Promise<Map<number, string>> {
    const { data } = await supabase.from('managers').select('id, first_name, last_name, active');
    return new Map(((data ?? []) as any[]).map((m) => [
        Number(m.id),
        [m.last_name, m.first_name].filter(Boolean).join(' ') || `Менеджер ${m.id}`,
    ]));
}

async function guard() {
    const session = await getSession();
    if (!session?.user) return { error: NextResponse.json({ error: 'Неавторизован' }, { status: 401 }) };
    if (!hasAnyRole(session, ['admin', 'rop'])) {
        return { error: NextResponse.json({ error: 'Перезакреплять клиентов может владелец или РОП' }, { status: 403 }) };
    }
    return { session };
}

export async function GET(request: Request) {
    const g = await guard();
    if (g.error) return g.error;

    const sp = new URL(request.url).searchParams;
    const params = {
        p_min_months: num(sp.get('minMonths')) ?? 12,
        p_max_months: num(sp.get('maxMonths')),
        p_min_purchases: num(sp.get('minPurchases')) ?? 1,
        p_min_total: num(sp.get('minTotal')) ?? 0,
        p_min_revenue: num(sp.get('minRevenue')),
        p_alive_only: sp.get('aliveOnly') !== 'false',
        p_categories: list(sp.get('categories')),
        p_manager_ids: list(sp.get('managers')).map(Number).filter((x) => Number.isFinite(x)),
        p_silent_months: num(sp.get('silentMonths')) ?? 12,
    };

    const { data, error } = await supabase.rpc('client_dev_pool', params);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const rows = (data ?? []) as any[];
    const names = await managerNames();
    const dev = await getClientDevManagerIds({ fresh: true });

    const byManager = new Map<string, { managerId: number | null; name: string; count: number; summ: number }>();
    const categories = new Map<string, number>();
    let totalSumm = 0;
    for (const r of rows) {
        const id = r.manager_id === null ? null : Number(r.manager_id);
        const key = String(id);
        const b = byManager.get(key) ?? { managerId: id, name: id === null ? 'не закреплён' : names.get(id) ?? `Менеджер ${id}`, count: 0, summ: 0 };
        b.count += 1;
        b.summ += Number(r.total_summ ?? 0);
        byManager.set(key, b);
        totalSumm += Number(r.total_summ ?? 0);
        for (const c of (r.categories ?? []) as string[]) categories.set(c, (categories.get(c) ?? 0) + 1);
    }

    return NextResponse.json({
        total: rows.length,
        totalSumm,
        byManager: Array.from(byManager.values()).sort((a, b) => b.count - a.count),
        categories: Array.from(categories.entries()).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
        devManagers: Array.from(dev).map((id) => ({ id, name: names.get(id) ?? `Менеджер ${id}` })),
        rows: rows.slice(0, MAX_ROWS).map((r) => ({
            clientKey: r.client_key,
            name: r.client_name,
            inn: r.inn,
            managerId: r.manager_id === null ? null : Number(r.manager_id),
            managerName: r.manager_id === null ? null : names.get(Number(r.manager_id)) ?? null,
            isDev: r.manager_id !== null && dev.has(Number(r.manager_id)),
            purchases: Number(r.orders_count ?? 0),
            totalSumm: Number(r.total_summ ?? 0),
            lastPurchaseAt: r.last_purchase_at,
            monthsSilent: Number(r.months_silent ?? 0),
            revenue: r.revenue === null ? null : Number(r.revenue),
            alive: r.company_alive,
            categories: r.categories ?? [],
            cards: Number(r.cards ?? 1),
        })),
        truncated: rows.length > MAX_ROWS,
    });
}

const postSchema = z.object({
    keys: z.array(z.string().min(1)).min(1).max(5000),
    toManagerId: z.number().int().positive(),
    confirm: z.boolean().optional(),
});

export async function POST(request: Request) {
    const g = await guard();
    if (g.error) return g.error;
    const session = g.session!;

    const parsed = postSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Не выбраны клиенты или менеджер' }, { status: 400 });
    const { keys, toManagerId, confirm } = parsed.data;

    const dev = await getClientDevManagerIds({ fresh: true });
    if (!dev.has(toManagerId)) {
        return NextResponse.json({ error: 'Перезакреплять можно только на менеджера по развитию клиентов' }, { status: 400 });
    }

    // Кусками: длинный список ключей не влезает в адрес запроса.
    const rows: any[] = [];
    for (let i = 0; i < keys.length; i += 200) {
        const { data: rel, error } = await supabase
            .from('sales_client_relation')
            .select('client_key, client_name, manager_id, total_summ')
            .in('client_key', keys.slice(i, i + 200));
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        rows.push(...((rel ?? []) as any[]));
    }

    const names = await managerNames();
    const moving = rows.filter((r) => Number(r.manager_id) !== toManagerId);
    const from = new Map<string, { managerId: number | null; name: string; count: number; summ: number }>();
    for (const r of moving) {
        const id = r.manager_id === null ? null : Number(r.manager_id);
        const b = from.get(String(id)) ?? { managerId: id, name: id === null ? 'не закреплён' : names.get(id) ?? `Менеджер ${id}`, count: 0, summ: 0 };
        b.count += 1;
        b.summ += Number(r.total_summ ?? 0);
        from.set(String(id), b);
    }
    const preview = {
        selected: keys.length,
        moving: moving.length,
        already: rows.length - moving.length,
        notFound: keys.length - rows.length,
        totalSumm: moving.reduce((s, r) => s + Number(r.total_summ ?? 0), 0),
        from: Array.from(from.values()).sort((a, b) => b.count - a.count),
        toName: names.get(toManagerId) ?? `Менеджер ${toManagerId}`,
    };
    if (!confirm) return NextResponse.json({ preview });

    const actor = {
        name: [session.user.last_name, session.user.first_name].filter(Boolean).join(' ') || session.user.username || session.user.email || null,
        role: session.user.role ?? null,
    };
    const { data: done, error: assignError } = await supabase.rpc('client_dev_assign', {
        p_keys: moving.map((r) => String(r.client_key)),
        p_to: toManagerId,
        p_actor: actor,
    });
    if (assignError) return NextResponse.json({ error: assignError.message }, { status: 500 });

    const result = (done ?? []) as any[];
    return NextResponse.json({
        preview,
        assigned: result.length,
        cards: result.reduce((s, r) => s + Number(r.cards ?? 0), 0),
    });
}
