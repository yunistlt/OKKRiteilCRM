/**
 * Передача разбуженного клиента развития в работу менеджеру ОП
 * (решение владельца 13.12.2026). lib/own-crm/dev-handoff.ts.
 *
 * GET — отметка по заказу (для карточки заказа).
 * POST {action:'handoff', need, toManagerId?} — менеджер развития передаёт;
 * POST {action:'accept'} / {action:'reject', reason} — менеджер ОП решает;
 * POST {action:'dispute', note} — менеджер развития оспаривает, сразу арбитр;
 * POST {action:'settle', verdict, reason} — владелец/РОП закрывает спор руками.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { decideHandoff, disputeHandoff, handOffOrder, handoffForOrder } from '@/lib/own-crm/dev-handoff';
import { arbitrateHandoff, settleDispute } from '@/lib/own-crm/dev-handoff-arbiter';

export const dynamic = 'force-dynamic';

const bodySchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('handoff'), need: z.string().max(2000), toManagerId: z.coerce.number().int().positive().nullish() }),
    z.object({ action: z.literal('accept') }),
    z.object({ action: z.literal('reject'), reason: z.string().max(2000) }),
    z.object({ action: z.literal('dispute'), note: z.string().max(2000) }),
    z.object({ action: z.literal('settle'), verdict: z.enum(['accepted', 'rejected']), reason: z.string().min(3).max(2000) }),
]);

export async function GET(_request: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    const orderId = Number(params.id);
    if (!Number.isFinite(orderId)) return NextResponse.json({ error: 'Неверный номер заказа' }, { status: 400 });
    return NextResponse.json({ handoff: await handoffForOrder(orderId) });
}

export async function POST(request: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    const orderId = Number(params.id);
    if (!Number.isFinite(orderId)) return NextResponse.json({ error: 'Неверный номер заказа' }, { status: 400 });

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Не хватает данных' }, { status: 400 });
    const body = parsed.data;

    const actor = {
        managerId: Number(session.user.retail_crm_manager_id) || null,
        name: [session.user.first_name, session.user.last_name].filter(Boolean).join(' ') || session.user.username || null,
        role: session.user.role ?? null,
    };

    if (body.action === 'handoff') {
        const r = await handOffOrder({ orderId, need: body.need, toManagerId: body.toManagerId ?? null, actor });
        return r.ok
            ? NextResponse.json({ ok: true, handoff: r.handoff, manager: r.toManagerName })
            : NextResponse.json({ error: r.reason }, { status: 409 });
    }
    if (body.action === 'accept' || body.action === 'reject') {
        const r = await decideHandoff({ orderId, accept: body.action === 'accept', reason: body.action === 'reject' ? body.reason : null, actor });
        return r.ok ? NextResponse.json({ ok: true, handoff: r.handoff }) : NextResponse.json({ error: r.reason }, { status: 409 });
    }
    if (body.action === 'dispute') {
        const r = await disputeHandoff({ orderId, note: body.note, actor });
        if (!r.ok) return NextResponse.json({ error: r.reason }, { status: 409 });
        // Арбитр — сразу; не ответил — спор ждёт владельца/РОПа.
        const settled = await arbitrateHandoff(orderId).catch(() => null);
        return NextResponse.json({ ok: true, handoff: settled ?? r.handoff });
    }
    if (actor.role !== 'admin' && actor.role !== 'rop') {
        return NextResponse.json({ error: 'Спор закрывает владелец или РОП' }, { status: 403 });
    }
    const settled = await settleDispute({ orderId, verdict: body.verdict, reason: body.reason, by: actor.name || 'РОП', actorId: actor.managerId });
    return NextResponse.json({ ok: true, handoff: settled });
}
