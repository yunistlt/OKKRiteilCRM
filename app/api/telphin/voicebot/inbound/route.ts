import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { claimInbound } from '@/lib/sales-rop/voicebot-inbound';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const Body = z.object({
    caller: z.string().min(3).max(40),
    callId: z.string().max(100).optional(),
});

/**
 * Сервер Василисы: входящий звонок пришёл на её добавочный, у клиента идут гудки.
 * Отвечаем, кто звонит и куда его можно соединить; звонок отмечаем событием.
 * Машинный вход ключом воркера расшифровки (X-Worker-Token = STT_WORKER_TOKEN).
 */
export async function POST(req: NextRequest) {
    const token = process.env.STT_WORKER_TOKEN;
    if (!token || req.headers.get('x-worker-token') !== token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверные данные' }, { status: 400 });
    try {
        return NextResponse.json(await claimInbound(parsed.data));
    } catch (e: any) {
        console.error('[voicebot/inbound]', e?.message);
        return NextResponse.json({ task: null, reason: 'ошибка ОКК' }, { status: 500 });
    }
}
