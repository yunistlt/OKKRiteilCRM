/**
 * Урок «Разговор»: что показать и что сделать.
 *
 * GET  — состояние: подключён ли голосовой звонок, проходной балл, попытки.
 *        Владельцу — ещё и допуск каждого менеджера развития.
 * POST — `calls`: разбор своих звонков (неоценённые оценивает ИИ-РОП);
 *        `task`: клиент для подготовки; `prep`: проверить подготовку (без модели);
 *        `start`: начать учебный звонок.
 *
 * Опроса нет: каждый запрос — по нажатию или при открытии шага.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { callKey, recordingsByCallId } from '@/lib/calls/recordings';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { mainErrors, checkPrep } from '@/lib/training/talk-rules';
import { lessonCalls, loadAdmissions, prepTask, startTraining, talkState } from '@/lib/training/talk';
import { resolveTrainee } from '@/lib/training/trainee';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET() {
    const who = resolveTrainee(await getSession(), await getClientDevManagerIds());
    if ('error' in who) return NextResponse.json({ error: who.error }, { status: who.status });
    try {
        const state = await talkState(who.managerId, who.preview);
        if (!who.preview) return NextResponse.json(state);
        const list = await loadAdmissions();
        const { data } = await supabase.from('managers').select('id, first_name, last_name').in('id', list.map((x) => x.managerId));
        const names = new Map(((data ?? []) as any[]).map((m) => [Number(m.id), [m.first_name, m.last_name].filter(Boolean).join(' ')]));
        return NextResponse.json({ ...state, admissions: list.map((x) => ({ ...x, name: names.get(x.managerId) ?? `Менеджер ${x.managerId}` })) });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

const Body = z.discriminatedUnion('action', [
    z.object({ action: z.literal('calls') }),
    z.object({ action: z.literal('task') }),
    z.object({ action: z.literal('prep'), who: z.string().max(300), categories: z.string().max(500), question: z.string().max(500) }),
    z.object({ action: z.literal('start') }),
]);

export async function POST(request: Request) {
    const session = await getSession();
    const who = resolveTrainee(session, await getClientDevManagerIds());
    if ('error' in who) return NextResponse.json({ error: who.error }, { status: who.status });
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Неверный запрос' }, { status: 400 });
    const b = parsed.data;
    try {
        if (b.action === 'calls') {
            const { calls, failed } = await lessonCalls(who.managerId);
            const recordings = await recordingsByCallId(calls.map((c) => c.callId));
            return NextResponse.json({
                failed,
                calls: calls.map((c) => ({
                    callId: c.callId, startedAt: c.startedAt, seconds: c.seconds, client: c.client,
                    done: c.score.done, total: c.score.total, errors: mainErrors(c.score.items),
                    recordingUrl: recordings.get(callKey(c.callId)) ?? null,
                })),
            });
        }
        if (b.action === 'start') {
            const started = await startTraining({ managerId: who.managerId, preview: who.preview, actor: String(session?.user?.email ?? session?.user?.id ?? '') });
            return started.ok ? NextResponse.json(started) : NextResponse.json({ error: started.reason }, { status: 409 });
        }
        const task = await prepTask(who.managerId);
        if (b.action === 'task') return NextResponse.json({ task });
        if (!task) return NextResponse.json({ error: 'Клиента для подготовки в плане нет' }, { status: 409 });
        return NextResponse.json({ problems: checkPrep(b, task) });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
