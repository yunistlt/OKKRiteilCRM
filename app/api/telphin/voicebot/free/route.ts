import { NextRequest, NextResponse } from 'next/server';
import { freeExtensions } from '@/lib/sales-rop/voicebot';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

/**
 * Голосовой бот перед переводом спрашивает, кто из добавочных сейчас без
 * разговора (Телфин, текущие звонки). Машинный вход ключом X-Worker-Token, как
 * у /claim. Вызов — один на перевод, не опрос.
 */
export async function POST(req: NextRequest) {
    const token = process.env.STT_WORKER_TOKEN;
    if (!token || req.headers.get('x-worker-token') !== token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const body = await req.json().catch(() => ({}));
    const extensions = Array.isArray(body?.extensions) ? body.extensions.map(String).slice(0, 20) : [];
    try {
        return NextResponse.json(await freeExtensions(extensions));
    } catch (e: any) {
        console.error('[voicebot/free]', e?.message);
        return NextResponse.json({ free: extensions, checked: false });
    }
}
