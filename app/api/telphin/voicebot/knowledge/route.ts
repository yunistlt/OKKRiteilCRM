import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { searchDialogKnowledge } from '@/lib/sales-bot/retrieval';
import { mentionsTerm } from '@/lib/sales-rop/production-term';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const Body = z.object({ q: z.string().min(3).max(1000), count: z.number().int().min(1).max(6).optional() });

/**
 * Василиса посреди разговора: как наши менеджеры отвечали в похожих случаях.
 * База приёмов из расшифровок звонков (`dialog_knowledge`), только то, что
 * помощнику можно говорить (рекламации, возвраты, суды — не отдаются).
 * Ответы, где менеджер называл срок, тоже не отдаём: 23.12.2026 Василиса взяла
 * оттуда «10–15 рабочих дней», когда завод был загружен на полтора месяца.
 */
export async function POST(req: NextRequest) {
    const token = process.env.STT_WORKER_TOKEN;
    if (!token || req.headers.get('x-worker-token') !== token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверные данные' }, { status: 400 });
    const hits = await searchDialogKnowledge(parsed.data.q, { topK: parsed.data.count ?? 4, threshold: 0.4 });
    return NextResponse.json({
        hits: hits.filter((h) => !mentionsTerm(h.response)).map((h) => ({ situation: h.situation, response: h.response, similarity: Number(h.similarity.toFixed(2)) })),
    });
}
