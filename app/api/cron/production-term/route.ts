import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { refreshProductionTerm } from '@/lib/sales-rop/production-term';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** GET /api/cron/production-term — раз в неделю: загрузка завода из ЦехУспеха и ориентир срока для Василисы. */
export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    try {
        return NextResponse.json({ ok: true, ...(await refreshProductionTerm()) });
    } catch (e: any) {
        console.error('[cron/production-term]', e?.message);
        return NextResponse.json({ ok: false, error: e?.message }, { status: 500 });
    }
}
