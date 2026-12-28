import { NextRequest, NextResponse } from 'next/server';
import { claimBotCall } from '@/lib/sales-rop/voicebot';
import { claimOrderCall } from '@/lib/sales-rop/delegate';
import { claimDevBotCall } from '@/lib/sales-rop/voicebot-dev';
import { markBotServerSeen } from '@/lib/sales-rop/voicebot-inbound';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * Голосовой бот (сервер в Москве, ops/voicebot) забирает одну задачу «перезвонить».
 * Машинный вход тем же ключом, что у воркера расшифровки на этом сервере
 * (X-Worker-Token = STT_WORKER_TOKEN): сессии у бота нет, /api/telphin публичный.
 *
 * Пропущенные — первыми; их нет — заказ, который менеджер передал из «Моего дня»
 * (`?orders=1` — сервер умеет такой звонок); нет и его — следующий свой клиент из списка на день. Только
 * серверу, который умеет этот сценарий (`?dev=1`): старый сказал бы «вы звонили нам».
 */
export async function GET(req: NextRequest) {
    const token = process.env.STT_WORKER_TOKEN;
    if (!token || req.headers.get('x-worker-token') !== token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // Сервер на связи — секретарь может отдавать ему входящие (раз в 20 с, одна строка).
    await markBotServerSeen().catch(() => undefined);
    // Идёт входящий: сервер только отмечается, исходящих не берёт.
    if (req.nextUrl.searchParams.get('seen') === '1') return NextResponse.json({ task: null, reason: 'идёт входящий' });
    try {
        const missed = await claimBotCall();
        if (missed.task) return NextResponse.json(missed);
        if (req.nextUrl.searchParams.get('orders') === '1') {
            // Сбой здесь не должен останавливать обзвон своих клиентов.
            const order = await claimOrderCall().catch((e: any) => {
                console.error('[voicebot/claim] заказ из «Моего дня»:', e?.message);
                return null;
            });
            if (order?.task) return NextResponse.json(order);
        }
        if (req.nextUrl.searchParams.get('dev') !== '1') return NextResponse.json(missed);
        return NextResponse.json(await claimDevBotCall());
    } catch (e: any) {
        console.error('[voicebot/claim]', e?.message);
        return NextResponse.json({ task: null, reason: 'ошибка ОКК' }, { status: 500 });
    }
}
