/**
 * «Мой день» руководителя: день каждого менеджера отдела.
 *
 * Только руководству — менеджер видит свой день, а не чужой.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { loadTeamDay } from '@/lib/analytics/team-day';

export const dynamic = 'force-dynamic';

const LEADERS = ['admin', 'rop'];

export async function GET() {
    const session = await getSession();
    if (!session?.user) {
        return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    }
    if (!LEADERS.includes(String(session.user.role))) {
        return NextResponse.json({ error: 'Только для руководителя' }, { status: 403 });
    }

    try {
        return NextResponse.json(await loadTeamDay());
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
