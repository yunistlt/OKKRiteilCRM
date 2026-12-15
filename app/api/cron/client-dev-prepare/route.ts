import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { logError } from '@/lib/error-monitor';
import { prepareClientDevDay } from '@/lib/sales-rop/client-dev-plan';
import { localToday } from '@/lib/sales-rop/local-day';
import { prepareVoicebotDevDay } from '@/lib/sales-rop/voicebot-dev';
import { loadSettings } from '@/lib/sales-rop/service';
import { isWorkingDay, loadWorkCalendar } from '@/lib/sales-rop/workdays';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// GET /api/cron/client-dev-prepare — список клиентов менеджеру развития на сегодня.
//
// 06:00–06:50 МСК, каждые 10 минут: первый удачный запуск готовит список,
// остальные видят его и выходят после одного лёгкого запроса. В 08:00 план
// («Мой день») берёт готовое и от скорости диска базы не зависит.
// Здесь же готовится список своих клиентов для Василисы (voicebot-dev.ts).
export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const today = localToday();
    try {
        if (!isWorkingDay(today, await loadWorkCalendar())) {
            return NextResponse.json({ ok: true, date: today, skipped: 'Нерабочий день.' });
        }
        const settings = await loadSettings();
        const result = await prepareClientDevDay({
            today,
            fullNorm: settings.clientDevTasksPerDay,
            touchDays: settings.clientDevTouchDays,
        });
        // Следом — отдельный список Василисы: каждый рабочий день, включён обзвон или нет.
        const voicebot = await prepareVoicebotDevDay({ today, touchDays: settings.clientDevTouchDays });
        return NextResponse.json({ ok: true, date: today, ...result, voicebot });
    } catch (e: any) {
        logError('sales-rop/client-dev-prepare', e, { step: 'список на день' });
        return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
    }
}
