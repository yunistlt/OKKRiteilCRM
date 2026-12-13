import { NextRequest, NextResponse } from 'next/server';
import { claimBotCall } from '@/lib/sales-rop/voicebot';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * Голосовой бот (сервер в Москве, ops/voicebot) забирает одну задачу «перезвонить».
 * Машинный вход тем же ключом, что у воркера расшифровки на этом сервере
 * (X-Worker-Token = STT_WORKER_TOKEN): сессии у бота нет, /api/telphin публичный.
 */
export async function GET(req: NextRequest) {
    const token = process.env.STT_WORKER_TOKEN;
    if (!token || req.headers.get('x-worker-token') !== token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    try {
        return NextResponse.json(await claimBotCall());
    } catch (e: any) {
        console.error('[voicebot/claim]', e?.message);
        return NextResponse.json({ task: null, reason: 'ошибка ОКК' }, { status: 500 });
    }
}
