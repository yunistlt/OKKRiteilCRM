/**
 * Передача разбуженного клиента развития в работу менеджеру ОП
 * (решение владельца 13.12.2026). lib/own-crm/dev-handoff.ts.
 *
 * GET — отметка по заказу (для карточки заказа).
 * Сама передача — создание заказа из карточки клиента (POST /api/orders/create).
 * POST {action:'accept'} / {action:'reject', reason} — менеджер ОП решает,
 * решение окончательное.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { decideHandoff, handoffForOrder } from '@/lib/own-crm/dev-handoff';

export const dynamic = 'force-dynamic';

const bodySchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('accept') }),
    z.object({ action: z.literal('reject'), reason: z.string().max(2000) }),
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

    const r = await decideHandoff({ orderId, accept: body.action === 'accept', reason: body.action === 'reject' ? body.reason : null, actor });
    return r.ok ? NextResponse.json({ ok: true, handoff: r.handoff }) : NextResponse.json({ error: r.reason }, { status: 409 });
}
