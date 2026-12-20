/**
 * Итоги недели отдела продаж — для РопИИ на планёрке в ЦехУспехе.
 *
 * Андрей, 20.12.2026: на еженедельной планёрке (созвон в чате ЦехУспеха) РопИИ голосом
 * отчитывается по результатам недели. Голос и созвон живут в ЦехУспехе, а цифры — здесь,
 * поэтому ЦехУспех забирает их отсюда тем же ключом, что и заказы (x-api-key = TSEH_API_KEY).
 *
 * Ничего нового не считаем: отдаём то, что уже считает бот-РОП по одной методике —
 * недельный разбор нагрузки (load-review: прошлая ПОЛНАЯ неделя, пн–вс) и план/факт месяца
 * (loadChiefShared: планы из «Настройки мотивации → Планы», факт — продажи по менеджерам).
 * Только чтение: ни предложений по нагрузке, ни сообщений в Telegram отсюда не уходит.
 */
import { NextRequest, NextResponse } from 'next/server';
import { formatWeekReview, lastWeek, loadWeek, recommend } from '@/lib/sales-rop/load-review';
import { loadChiefShared, loadSettings } from '@/lib/sales-rop/service';
import { localToday } from '@/lib/sales-rop/local-day';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(req: NextRequest) {
    const key = process.env.TSEH_API_KEY;
    const given = req.headers.get('x-api-key');
    // Ключа нет в окружении — связь не настроена, и «пускаем всех» тут недопустимо.
    if (!key || !given || given !== key) {
        return NextResponse.json({ error: 'Доступ запрещён' }, { status: 401 });
    }

    const today = req.nextUrl.searchParams.get('date') || localToday();
    const from = req.nextUrl.searchParams.get('from');
    const to = req.nextUrl.searchParams.get('to');
    const period = from && to ? { from, to } : lastWeek(today);

    try {
        const [weeks, shared] = await Promise.all([
            loadWeek(period.from, period.to),
            loadSettings().then((s) => loadChiefShared(today, s)).catch(() => null),
        ]);

        const managers = weeks.map((m) => ({
            id: m.managerId,
            name: m.name,
            absent: m.absent,
            workDays: m.workDays,
            tasksIssued: m.tasksIssued,
            tasksTouched: m.tasksTouched,
            tasksCommentOnly: m.tasksCommentOnly,
            tasksConfirmed: m.tasksConfirmed,
            tasksReplied: m.tasksReplied,
            tasksMoved: m.tasksMoved,
            calls: m.calls,
            callMinutes: m.callMinutes,
            emails: m.emails,
            productionCount: m.productionCount,
            productionAmount: Math.round(m.productionAmount),
            monthPlan: shared ? Math.round(shared.personalPlans.get(m.managerId) ?? 0) : null,
            monthFact: shared ? Math.round(shared.personalFacts.get(m.managerId) ?? 0) : null,
            recommendation: recommend(m).title,
        }));

        return NextResponse.json({
            period,
            today,
            month: shared
                ? {
                      plan: Math.round(shared.departmentPlan),
                      fact: Math.round(shared.departmentFact),
                      workdaysLeft: shared.workdaysLeft,
                  }
                : null,
            managers,
            text: formatWeekReview(period.from, period.to, weeks),
        });
    } catch (e: any) {
        console.error('[tseh/sales-week]', e?.message);
        return NextResponse.json({ error: 'Итоги недели не собрались' }, { status: 500 });
    }
}
