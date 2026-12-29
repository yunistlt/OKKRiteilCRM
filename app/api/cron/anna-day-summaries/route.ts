import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { logError } from '@/lib/error-monitor';
import { refreshDaySummaries } from '@/lib/sales-rop/anna-day';
import { localToday } from '@/lib/sales-rop/local-day';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// GET /api/cron/anna-day-summaries — Анна переделывает старые сводки по заказам «Моего дня».
//
// 08:10 МСК — сразу после плана Романа (rop-morning, 08:00); 10:10 — добор: вчерашний
// остаток встаёт в день, когда менеджер его открыл. Сводки делает сразу, в том числе
// по тендерам. Обычные заказы с событиями уже пересчитаны ночью (lib/insight-night.ts),
// здесь остаётся немного. Все свежие — модель не зовём.
export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const today = localToday();
    try {
        if (!isWorkingDay(today, await loadWorkCalendar())) {
            return NextResponse.json({ ok: true, date: today, skipped: 'Нерабочий день.' });
        }
        return NextResponse.json({ ok: true, date: today, ...(await refreshDaySummaries()) });
    } catch (e: any) {
        logError('sales-rop/anna-day-summaries', e, { step: 'сводки на день' });
        return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
    }
}
