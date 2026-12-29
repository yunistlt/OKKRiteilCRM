import { NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';
import { loadStatusDirectory } from '@/lib/own-crm/status-code';
import { loadPriorityOrders } from '@/lib/okk/priority-orders';

export const dynamic = 'force-dynamic';

/** Сумма из адреса: пусто или не число — фильтра нет. */
function sumParam(value: string | null): number | null {
    if (!value) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** Ключевые заказы экрана «Эффективность» — всё из нашей базы. */
export async function GET(request: Request) {
    try {
        const { searchParams } = new URL(request.url);
        const statuses = searchParams.get('statuses')?.split(',').filter(Boolean) ?? [];
        const controlParam = searchParams.get('control');
        const control = controlParam === 'yes' || controlParam === 'no' ? controlParam : 'all';
        const sumMin = sumParam(searchParams.get('sumMin'));
        const sumMax = sumParam(searchParams.get('sumMax'));

        const [{ data: controlled }, { data: working }, board] = await Promise.all([
            supabase.from('manager_settings').select('id').eq('is_controlled', true),
            supabase.from('status_settings').select('code').eq('is_working', true),
            loadStatusDirectory({ withInactive: true }),
        ]);

        const { data: managers } = await supabase
            .from('managers').select('id, first_name, last_name')
            .in('id', ((controlled ?? []) as any[]).map((s) => s.id));
        const activeManagers = ((managers ?? []) as any[]).map((m) => ({
            id: m.id,
            name: [m.last_name, m.first_name].filter(Boolean).join(' '),
        }));

        // Рабочие статусы с именами — с доски «Статусы и переходы».
        const workingCodes = new Set(((working ?? []) as any[]).map((s) => String(s.code)));
        const activeStatuses = board
            .filter((row) => workingCodes.has(row.code) || workingCodes.has(String(row.externalCode ?? '')))
            .map((row) => ({ code: row.code, name: row.name, group_name: row.groupName }));

        // Без фильтра список не показываем: экран открывают, чтобы выбрать своё.
        if (!statuses.length && control === 'all' && sumMin == null && sumMax == null) {
            return NextResponse.json({ success: true, orders: [], total: 0, activeManagers, activeStatuses });
        }

        // Заказ узнаём по обоим кодам статуса и отдаём экрану наш.
        const ownCode = new Map<string, string>();
        for (const row of board) {
            ownCode.set(row.code, row.code);
            if (row.externalCode) ownCode.set(row.externalCode, row.code);
        }
        const statusCodes = Array.from(new Set([
            ...statuses,
            ...board.filter((r) => statuses.includes(r.code)).flatMap((r) => (r.externalCode ? [r.externalCode] : [])),
        ]));

        const { orders, total } = await loadPriorityOrders({ statusCodes, control, sumMin, sumMax });
        const names = new Map(board.map((r) => [r.code, { name: r.name, group_name: r.groupName }]));

        return NextResponse.json({
            success: true,
            orders: orders.map((o) => ({ ...o, statusInfo: names.get(ownCode.get(o.status) ?? o.status) ?? null })),
            total,
            activeManagers,
            activeStatuses,
        });
    } catch (error: any) {
        console.error('Priority API Error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
