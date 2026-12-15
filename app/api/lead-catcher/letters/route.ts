/** Письма Елены посетителю сайта и отметки об их открытии — для экрана диалога. */
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { clientDevNoLeads } from '@/lib/own-crm/client-dev-guard';
import { loadElenaLetters } from '@/lib/leads/elena-letters';
import { letterToken } from '@/lib/email/open-marks';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
    const session = await getSession(req);
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    const devBlocked = clientDevNoLeads(session);
    if (devBlocked) return devBlocked;

    const id = letterToken(req.nextUrl.searchParams.get('session'));
    if (!id) return NextResponse.json({ error: 'Диалог не найден' }, { status: 400 });

    try {
        return NextResponse.json({ letters: await loadElenaLetters([id]) });
    } catch {
        return NextResponse.json({ error: 'Письма не загрузились' }, { status: 500 });
    }
}
