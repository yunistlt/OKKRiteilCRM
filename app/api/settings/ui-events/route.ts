// Сводки журнала действий для экрана «Где спотыкаются». Только admin
// (правило в lib/rbac.ts, проверяет middleware).
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { buildUiReport, UI_REPORT_PERIODS } from '@/lib/ui-events/report';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
    days: z.coerce.number().refine((v) => (UI_REPORT_PERIODS as readonly number[]).includes(v)).default(7),
    user: z.string().max(100).optional(),
});

export async function GET(request: Request) {
    const params = Object.fromEntries(new URL(request.url).searchParams);
    const parsed = querySchema.safeParse(params);
    if (!parsed.success) {
        return NextResponse.json({ data: null, error: { message: 'Неверный период', code: 'VALIDATION' } }, { status: 400 });
    }
    try {
        const data = await buildUiReport({
            days: parsed.data.days as (typeof UI_REPORT_PERIODS)[number],
            userId: parsed.data.user || null,
        });
        return NextResponse.json({ data, error: null });
    } catch (e: any) {
        console.error('[ui-events report] сбой:', e?.message || e);
        return NextResponse.json({ data: null, error: { message: 'Не удалось собрать отчёт', code: 'INTERNAL' } }, { status: 500 });
    }
}
