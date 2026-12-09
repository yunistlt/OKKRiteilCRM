// Приём журнала действий в интерфейсе: пачка событий от браузера вошедшего
// человека (lib/ui-events/tracker.ts) → таблица ui_events.
//
// Кто и с какой ролью — берём из сессии, а не из тела запроса: подделать чужое
// имя в журнале нельзя.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import {
    normalizeUiPath,
    UI_EVENT_TYPES,
    UI_EVENTS_MAX_BATCH,
    UI_EVENTS_TARGET_MAX,
} from '@/lib/ui-events/shared';

export const dynamic = 'force-dynamic';

/** Событие из будущего или давнее — часы браузера сбиты, ставим время сервера. */
const CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
const DETAILS_MAX_CHARS = 2000;

const eventSchema = z.object({
    t: z.number().finite(),
    path: z.string().min(1).max(300),
    event: z.enum(UI_EVENT_TYPES),
    target: z.string().max(400).nullish(),
    durationMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).nullish(),
    details: z.record(z.string(), z.unknown()).nullish(),
});

const bodySchema = z.object({
    sessionId: z.string().min(1).max(100),
    events: z.array(eventSchema).min(1).max(UI_EVENTS_MAX_BATCH),
});

function fail(status: number, message: string, code: string) {
    return NextResponse.json({ data: null, error: { message, code } }, { status });
}

export async function POST(request: Request) {
    try {
        const session = await getSession();
        if (!session?.user) return fail(401, 'Неавторизован', 'AUTH_REQUIRED');

        let raw: unknown;
        try {
            raw = await request.json();
        } catch {
            return fail(400, 'Тело запроса — не JSON', 'BAD_JSON');
        }
        const parsed = bodySchema.safeParse(raw);
        if (!parsed.success) return fail(400, 'Неверный формат событий', 'VALIDATION');

        const serverNow = Date.now();
        const rows = parsed.data.events.map((e) => {
            const details = e.details ? JSON.stringify(e.details) : null;
            return {
                occurred_at: new Date(Math.abs(e.t - serverNow) > CLOCK_SKEW_MS ? serverNow : e.t).toISOString(),
                user_id: session.user.id,
                user_role: session.user.role,
                session_id: parsed.data.sessionId,
                path: normalizeUiPath(e.path),
                event: e.event,
                target: e.target ? e.target.slice(0, UI_EVENTS_TARGET_MAX * 4) : null,
                duration_ms: e.durationMs ?? null,
                details: details && details.length <= DETAILS_MAX_CHARS ? e.details : null,
            };
        });

        const { error } = await supabase.from('ui_events').insert(rows);
        if (error) {
            console.error('[ui-events] запись не удалась:', error.message);
            return fail(500, 'Не удалось записать журнал', 'DB_ERROR');
        }
        return NextResponse.json({ data: { saved: rows.length }, error: null });
    } catch (e: any) {
        console.error('[ui-events] сбой:', e?.message || e);
        return fail(500, 'Не удалось записать журнал', 'INTERNAL');
    }
}
