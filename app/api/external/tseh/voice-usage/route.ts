/**
 * Расход живого голоса РопИИ (Роман на планёрке в ЦехУспехе) — в общий журнал расходов на ИИ.
 *
 * Андрей, 21.12.2026: «почини учёт расхода на голос». Роман говорит голосом GPT-Live из ЦУ,
 * ключ OpenAI тот же, что у ОКК, а расход оставался только строкой в логе сервера ЦУ.
 * В конце созвона ЦУ присылает сюда модель и секунды по счётчику OpenAI; стоимость считает
 * recordAiVoice по тарифу ai_model_pricing — как у звонков Василисы.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AiAgent, recordAiVoice } from '@/lib/ai-usage';

export const dynamic = 'force-dynamic';

const Body = z.object({
    model: z.string().min(1).max(60),
    seconds: z.number().min(0).max(4 * 3600),
});

export async function POST(req: NextRequest) {
    const key = process.env.TSEH_API_KEY;
    const given = req.headers.get('x-api-key');
    if (!key || !given || given !== key) {
        return NextResponse.json({ error: 'Доступ запрещён' }, { status: 401 });
    }
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверные данные' }, { status: 400 });
    if (parsed.data.seconds <= 0) return NextResponse.json({ ok: true, costUsd: 0 });
    const costUsd = await recordAiVoice({
        agentId: AiAgent.SALES_ANALYST,
        model: parsed.data.model,
        seconds: parsed.data.seconds,
        purpose: 'ropii_planerka_voice',
    });
    return NextResponse.json({ ok: true, costUsd });
}
