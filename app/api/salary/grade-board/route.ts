import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { buildGradeBoard } from '@/lib/salary/grade-board';
import { ensurePeriodForMonth, loadPeriodView } from '@/lib/salary/period-view';

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // открытый период считается на лету (с кэшем на минуту)

/**
 * GET /api/salary/grade-board — табло грейдов на текущий месяц для блока
 * «Рейтинг за грейд» на «Моём дне»: у кого какой грейд и почему, место в гонке
 * месяца и выполнение плана по дням.
 *
 * Только чтение. Экран зовёт его один раз при открытии, без опроса.
 * Табло отдела открыто всем менеджерам — как и зарплаты коллег на «Моей зарплате».
 */
export async function GET() {
    try {
        const session = await getSession();
        if (!hasAnyRole(session, ['admin', 'rop', 'manager', 'client_dev'])) {
            return NextResponse.json({ error: 'Доступ запрещен' }, { status: 403 });
        }
        const mid = session?.user?.retail_crm_manager_id;
        const viewerId = mid == null ? null : Number(mid);

        const now = new Date();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;
        await ensurePeriodForMonth(year, month);
        const view = await loadPeriodView(year, month, { includeEngineers: false });
        if (view.status === 'none') return NextResponse.json({ board: null });

        const board = await buildGradeBoard({ year, month, rows: view.rows, viewerId, today: now });
        return NextResponse.json({ board });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
