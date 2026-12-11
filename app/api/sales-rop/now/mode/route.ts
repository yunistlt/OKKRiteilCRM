/**
 * Формат работы того, кто вошёл: «по Моему дню» или «по Списку заказов».
 * Нужен «Моему дню» и правой колонке, чтобы показать нужный экран.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { DEFAULT_WORK_MODE, normalizeWorkMode } from '@/lib/sales-rop/work-mode';
import { isDayDoneBy, loadDayProgress } from '@/lib/sales-rop/now';

export const dynamic = 'force-dynamic';

/**
 * ?day=1 — заодно сказать, отработан ли день (нужно разделу «Заказы»), и
 * счётчик дня для полосы над экраном: на сегодня / сделано / осталось.
 */
export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const managerId = Number(session.user.retail_crm_manager_id ?? 0) || null;
    if (!managerId) return NextResponse.json({ mode: DEFAULT_WORK_MODE });

    const { data } = await supabase.from('managers').select('work_mode').eq('id', managerId).maybeSingle();
    const mode = normalizeWorkMode((data as any)?.work_mode);
    const wantDay = new URL(request.url).searchParams.get('day') === '1';
    const progress = mode === 'my_day' && wantDay ? await loadDayProgress(managerId) : null;
    const dayDone = progress ? isDayDoneBy(progress) : null;
    return NextResponse.json({ mode, dayDone, progress });
}
