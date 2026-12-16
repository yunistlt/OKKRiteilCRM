/** Учебный звонок: GET — готова ли оценка (экран спрашивает раз в 5 с, только пока ждёт); POST — оценить ещё раз после сбоя. */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { scoreTraining, viewAttempt } from '@/lib/training/talk';
import { resolveTrainee } from '@/lib/training/trainee';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function handle(params: { id: string }, rescore: boolean) {
    const who = resolveTrainee(await getSession(), await getClientDevManagerIds());
    if ('error' in who) return NextResponse.json({ error: who.error }, { status: who.status });
    const id = Number(params.id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'Неверный номер' }, { status: 400 });
    try {
        let view = await viewAttempt(id, who.managerId, who.preview);
        if (!view) return NextResponse.json({ error: 'Звонок не найден' }, { status: 404 });
        if (rescore && view.status === 'scoring' && view.error) {
            await scoreTraining(id);
            view = await viewAttempt(id, who.managerId, who.preview);
        }
        return NextResponse.json(view);
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

export const GET = (_req: Request, { params }: { params: { id: string } }) => handle(params, false);
export const POST = (_req: Request, { params }: { params: { id: string } }) => handle(params, true);
