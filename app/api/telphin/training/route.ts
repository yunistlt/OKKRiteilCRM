import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { claimTraining, finishTraining } from '@/lib/training/talk';
import { AiAgent, recordAiVoice } from '@/lib/ai-usage';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * Сервер голоса (ops/voicebot/trainer.py) ↔ учебный звонок. Вход — тем же ключом,
 * что у голосового бота (X-Worker-Token): сессии у сервера нет.
 * GET ?id= — роль клиента, один раз на попытку. POST — разговор после звонка.
 */
const allowed = (req: NextRequest) => {
    const token = process.env.STT_WORKER_TOKEN;
    return Boolean(token) && req.headers.get('x-worker-token') === token;
};

export async function GET(req: NextRequest) {
    if (!allowed(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const role = await claimTraining(Number(req.nextUrl.searchParams.get('id')));
    return role ? NextResponse.json(role) : NextResponse.json({ error: 'Пропуск уже использован' }, { status: 409 });
}

const Body = z.object({
    id: z.number().int().positive(),
    outcome: z.enum(['done', 'hung_up', 'silent', 'too_long', 'failed']),
    seconds: z.number().min(0).max(3600),
    dialog: z.array(z.object({ who: z.enum(['manager', 'client']), text: z.string().max(4000), t: z.number().optional() })).max(400),
    /** ИИ-клиент говорит голосом GPT-Live: модель и секунды по счётчику OpenAI (за них OpenAI берёт деньги). */
    gpt: z.object({ model: z.string().min(1).max(60), seconds: z.number().min(0).max(4 * 3600) }).optional(),
});

export async function POST(req: NextRequest) {
    if (!allowed(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверные данные' }, { status: 400 });
    try {
        // Расход пишем до оценки: деньги OpenAI уже взял, даже если попытку дальше не засчитают.
        const gpt = parsed.data.gpt;
        if (gpt && gpt.seconds > 0) {
            await recordAiVoice({ agentId: AiAgent.VASILISA, model: gpt.model, seconds: gpt.seconds, purpose: 'talk_training_voice' });
        }
        return NextResponse.json({ ok: await finishTraining(parsed.data) });
    } catch (e: any) {
        console.error('[тренажёр] итог учебного звонка:', e?.message);
        return NextResponse.json({ error: 'ошибка ОКК' }, { status: 500 });
    }
}
