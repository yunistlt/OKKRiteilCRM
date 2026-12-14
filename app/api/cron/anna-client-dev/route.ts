import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { logError } from '@/lib/error-monitor';
import { runAnnaClientDev } from '@/lib/sales-rop/anna-client-dev';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// GET /api/cron/anna-client-dev — Анна отбирает клиентов для развития.
//
// Раз в сутки берёт пул развития в свою очередь, каждые 15 минут в рабочие
// часы разбирает порцию: подходит ли клиент для звонка менеджера по развитию.
// Утром Роман раздаёт отмеченных (lib/sales-rop/anna-client-dev.ts).
//
// ?batch=N — разобрать N клиентов за этот запуск (для проверки руками).

export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const batchParam = req.nextUrl.searchParams.get('batch');
    const batch = batchParam !== null && Number.isFinite(Number(batchParam)) ? Number(batchParam) : undefined;
    try {
        const result = await runAnnaClientDev({ batch });
        return NextResponse.json({ ok: true, ...result });
    } catch (e: any) {
        // Фоновая работа: не вышло сейчас — выйдет через 15 минут. В журнал
        // ошибок кладём, чтобы сбой был виден, но владельца не будим.
        logError('anna/client-dev', e, { step: 'запуск' });
        return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
    }
}
