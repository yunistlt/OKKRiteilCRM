import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { saveBotResult, type BotResultInput } from '@/lib/sales-rop/voicebot';
import { saveOrderCallResult } from '@/lib/sales-rop/delegate';
import { saveDevBotResult } from '@/lib/sales-rop/voicebot-dev';
import { saveInboundResult } from '@/lib/sales-rop/voicebot-inbound';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const Body = z.object({
    taskId: z.number().int().positive(),
    outcome: z.enum(['transferred', 'done', 'refused', 'silent', 'hung_up', 'too_long', 'no_answer', 'failed']),
    seconds: z.number().min(0).max(3600),
    facts: z.object({
        kind: z.string().max(30).optional(),
        product: z.string().max(500).optional(),
        details: z.string().max(1000).optional(),
        callback: z.string().max(300).optional(),
        name: z.string().max(200).optional(),
        company: z.string().max(300).optional(),
        summary: z.string().max(1000).optional(),
        transfer: z.string().max(200).optional(),
        stop: z.string().max(300).optional(),
        letter: z.string().max(20).optional(),
        email: z.string().max(200).optional(),
        bought: z.string().max(500).optional(),
        contact: z.string().max(200).optional(),
        phone: z.string().max(40).optional(),
        callback_date: z.string().max(20).optional(),
        unfinished: z.string().max(20).optional(),
    }).partial().default({}),
    dialog: z.array(z.object({ who: z.string(), text: z.string().optional(), t: z.number().optional() }).passthrough()).max(200).default([]),
    /** Живой голос GPT: сколько секунд насчитал счётчик OpenAI. Нет — звонок шёл обычным голосом. */
    gpt: z.object({ model: z.string().min(1).max(60), seconds: z.number().min(0).max(3600) }).optional(),
    endedAt: z.string().datetime().optional(),
    /** Добавочный менеджера, который взял трубку при соединении. */
    answeredBy: z.string().regex(/^[0-9a-z]{1,10}$/).optional(),
    /** Входящий: с каким специалистом Василиса пыталась соединить. */
    service: z.enum(['complaint', 'shipping']).optional(),
    /** Входящий: добавочный человека, которого клиент просил последним. */
    asked: z.string().regex(/^\d{2,6}$/).optional(),
});

/** Голосовой бот возвращает итог звонка по задаче (см. claim). */
export async function POST(req: NextRequest) {
    const token = process.env.STT_WORKER_TOKEN;
    if (!token || req.headers.get('x-worker-token') !== token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверные данные' }, { status: 400 });
    try {
        const d = parsed.data;
        // Входящий, который приняла Василиса: у него свои виды итога (question — вопрос, не заявка).
        const inbound = await saveInboundResult(d as BotResultInput);
        if (inbound) return NextResponse.json(inbound, { status: inbound.ok ? 200 : 404 });
        // Неизвестный вид от модели не роняем — «не понять».
        const kind = (['client', 'spam', 'wrong'] as const).find((k) => k === d.facts.kind) ?? 'unknown';
        const result: BotResultInput = { ...d, facts: { ...d.facts, kind } };
        // Звонок по заказу и своему клиенту узнаём по событию; не они — перезвон по пропущенному.
        const r = (await saveOrderCallResult(result)) ?? (await saveDevBotResult(result)) ?? (await saveBotResult(result));
        return NextResponse.json(r, { status: r.ok ? 200 : 404 });
    } catch (e: any) {
        console.error('[voicebot/result]', e?.message);
        return NextResponse.json({ ok: false }, { status: 500 });
    }
}
