import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { supabase } from '@/utils/supabase';
import { PART_LABELS, type DoneParts } from '@/lib/sales-rop/now-rules';

export const dynamic = 'force-dynamic';

/**
 * GET /api/sales-rop/partial-next?from=ГГГГ-ММ-ДД&to=ГГГГ-ММ-ДД — неполная отработка.
 *
 * Временное правило (владелец 14.12.2026): «Дальше» открывается при 2 пунктах
 * из 3, заказ возвращается в конец дня. Здесь — где сбой: кто, по каким
 * заказам и какого пункта не хватило, и доделан ли заказ потом.
 * Источник — события «Дальше» с меткой partial в `sales_rop_now_event`.
 */
export async function GET(req: Request) {
    const session = await getSession();
    if (!hasAnyRole(session, ['admin', 'rop'])) {
        return NextResponse.json({ error: 'Доступ запрещен' }, { status: 403 });
    }
    const { searchParams } = new URL(req.url);
    const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const day = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : today);
    const from = day(searchParams.get('from'));
    const to = day(searchParams.get('to'));

    const { data, error } = await supabase
        .from('sales_rop_now_event')
        .select('id, manager_id, plan_date, kind, payload, created_at')
        .eq('preview', false)
        .eq('kind', 'next')
        .gte('plan_date', from)
        .lte('plan_date', to)
        .order('created_at', { ascending: true })
        .limit(5000);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const all = (data ?? []) as any[];
    const partial = all.filter((e) => e.payload?.partial === true);

    // Доделан ли потом: по тому же заказу в тот же день позже было полное «Дальше».
    const fixed = (e: any) => all.some((x) => x.id > e.id
        && x.manager_id === e.manager_id
        && x.plan_date === e.plan_date
        && String(x.payload?.key ?? '') === String(e.payload?.key ?? '')
        && x.payload?.partial !== true);

    const managerIds = Array.from(new Set(all.map((e) => Number(e.manager_id))));
    const names = new Map<number, string>();
    if (managerIds.length) {
        const { data: managers } = await supabase.from('managers').select('id, first_name, last_name').in('id', managerIds);
        for (const m of (managers ?? []) as any[]) {
            names.set(Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' ') || `Менеджер ${m.id}`);
        }
    }

    const parts = Object.keys(PART_LABELS) as Array<keyof DoneParts>;
    const byManager = new Map<number, { name: string; next: number; partial: number; fixed: number; missing: Record<string, number> }>();
    for (const e of all) {
        const id = Number(e.manager_id);
        const row = byManager.get(id) ?? {
            name: names.get(id) ?? `Менеджер ${id}`,
            next: 0, partial: 0, fixed: 0,
            missing: Object.fromEntries(parts.map((p) => [p, 0])),
        };
        row.next += 1;
        if (e.payload?.partial === true) {
            row.partial += 1;
            if (fixed(e)) row.fixed += 1;
            for (const p of (e.payload?.missing ?? []) as string[]) if (p in row.missing) row.missing[p] += 1;
        }
        byManager.set(id, row);
    }

    return NextResponse.json({
        from,
        to,
        labels: PART_LABELS,
        managers: Array.from(byManager.values()).sort((a, b) => b.partial - a.partial),
        events: partial.reverse().map((e) => ({
            at: e.created_at,
            manager: names.get(Number(e.manager_id)) ?? `Менеджер ${e.manager_id}`,
            orderNumber: e.payload?.orderNumber ?? null,
            missing: ((e.payload?.missing ?? []) as Array<keyof DoneParts>).map((p) => PART_LABELS[p] ?? p),
            fixed: fixed(e),
        })),
    });
}
