import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { supabase } from '@/utils/supabase';
import { recalcAndPersist } from '@/lib/salary/engine';
import { recomputeGrades } from '@/lib/salary/grades';
import { sendPayrollToAccounting } from '@/lib/salary/notify-accounting';
import { describeError, logError } from '@/lib/error-monitor';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// POST /api/salary/close  body: { year, month }
// Финально пересчитывает период (снимок) и блокирует его: salary_calc неизменяем,
// дальнейшие правки — только через корректировки. Аудитируется.
export async function POST(req: Request) {
    let body: any = null;
    try {
        const session = await getSession();
        if (!hasAnyRole(session, ['admin', 'rop'])) {
            return NextResponse.json({ error: 'Доступ запрещен' }, { status: 403 });
        }
        body = await req.json();
        const { year, month } = body;
        if (!year || !month) {
            return NextResponse.json({ error: 'Нужны year и month' }, { status: 400 });
        }
        const actor = session?.user?.email ?? null;

        // 1. Финальный пересчёт-снимок (бросит, если период уже закрыт)
        const calc = await recalcAndPersist(Number(year), Number(month), actor);

        // 2. Блокировка периода
        const closedAt = new Date().toISOString();
        const { data: updated, error } = await supabase
            .from('salary_period')
            .update({ status: 'closed', closed_at: closedAt, closed_by: actor })
            .eq('year', Number(year))
            .eq('month', Number(month))
            .select('id')
            .single();
        if (error) throw error;

        await supabase.from('salary_audit_log').insert({
            entity: 'period',
            entity_id: String(updated.id),
            action: 'close',
            actor,
            old_value: { status: 'open' },
            new_value: { status: 'closed', closed_at: closedAt },
        });

        /**
         * 3. Грейды по итогам месяца — ровно здесь, один раз. Закрытая ведомость
         * больше не меняется, значит и грейд по ней окончательный: ежедневный
         * пересчёт (крон grade-eval) был лишним и убран 30.11.2026. Повторное
         * закрытие после переоткрытия перепишет те же записи (идемпотентно).
         * Сбой не отменяет закрытие: табло покажет «сбой», есть ручная кнопка
         * пересчёта в настройках грейдов.
         */
        let grades: { ok: boolean; effectiveFrom?: string; error?: string };
        try {
            const r = await recomputeGrades(Number(year), Number(month), actor);
            grades = { ok: true, effectiveFrom: r.effectiveFrom };
        } catch (ge: any) {
            logError('salary/close:grades', ge, { year, month });
            grades = { ok: false, error: describeError(ge) };
        }

        // 4. Автоотправка ведомости в бухгалтерию. Не бросает: провал Telegram не должен
        // отменять уже состоявшееся закрытие — UI покажет результат, есть ручной дубль-кнопка.
        const delivery = await sendPayrollToAccounting({
            year: Number(year),
            month: Number(month),
            actor,
            trigger: 'close',
        });

        return NextResponse.json({ ok: true, status: 'closed', closed_at: closedAt, delivery, grades, canonWarning: calc.canonWarning });
    } catch (e: any) {
        /**
         * Причину провала записываем, а не только показываем тостом.
         *
         * 07.10.2026: владелец нажал «Закрыть период», сентябрь остался
         * открытым, и в журнале не осталось НИЧЕГО — ни записи о закрытии, ни
         * ошибки. Восстановить причину было не по чему: сообщение в интерфейсе
         * живёт несколько секунд. Теперь провал закрытия попадает в error_logs
         * и в ежечасную сводку ошибок.
         */
        logError('salary/close', e, { year: body?.year ?? null, month: body?.month ?? null });
        // Ошибка Supabase — не Error: без разбора в интерфейс уезжало пустое
        // «Ошибка закрытия», и человек не знал, что сломалось.
        return NextResponse.json({ error: describeError(e) }, { status: 400 });
    }
}
