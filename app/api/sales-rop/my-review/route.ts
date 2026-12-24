/**
 * Последний разбор дня менеджера — перечитать в любое время (Ярослав,
 * 16.12.2026: утром прочитал и больше не найти). Тот же документ, что
 * показывает шлюз чтения. `?calls=1` — вместо текста разговоры того дня с записями. Руководитель смотрит день менеджера через ?as=.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { loadDayCalls } from '@/lib/analytics/my-day';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';

const CHIEF_ROLES = new Set(['admin', 'rop', 'okk']);

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const as = CHIEF_ROLES.has(String(session.user.role))
        ? Number(new URL(request.url).searchParams.get('as') ?? 0) || 0
        : 0;
    const managerId = as || Number(session.user.retail_crm_manager_id ?? 0);
    if (!managerId) return NextResponse.json({ review: null });

    const { data, error } = await supabase
        .from('sales_rop_day_review')
        .select('review_date, body')
        .eq('manager_id', managerId)
        .order('review_date', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) {
        console.error('[my-review]', error.message);
        return NextResponse.json({ error: 'Разбор не загрузился — попробуйте ещё раз' }, { status: 500 });
    }
    const row = data as { review_date: string; body: string | null } | null;
    if (new URL(request.url).searchParams.get('calls')) {
        return NextResponse.json({ calls: row ? await loadDayCalls(managerId, String(row.review_date).slice(0, 10)) : [] });
    }
    return NextResponse.json({ review: row?.body ? { date: row.review_date, body: row.body } : null });
}
