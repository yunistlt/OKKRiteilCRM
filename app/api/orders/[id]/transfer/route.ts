/**
 * Перевод заказа другому менеджеру.
 *
 * С 11.12.2026 (решение владельца) менеджеры сами не переводят: они просят
 * Семёна, он сверяет обоснование с базой (`lib/own-crm/transfer-review.ts`) и
 * переводит, только если оно подтверждается. Админ и РОП переводят напрямую,
 * с причиной, как раньше.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { supabase } from '@/utils/supabase';
import { transferOrderManager } from '@/lib/own-crm/manager-transfer';
import { reviewTransferRequest, DIRECT_TRANSFER_ROLES } from '@/lib/own-crm/transfer-review';
import { historyActor } from '@/lib/own-crm/history-actor';
import { isClientDevRole } from '@/lib/sales-roles';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
    toManagerId: z.coerce.number().int().positive(),
    reason: z.string().trim().min(1).max(2000),
});

export async function POST(request: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    // Менеджер развития менеджера заказа не меняет: его ставит ОКК при передаче
    // в работу (владелец 13.12.2026).
    if (isClientDevRole(session.user.role)) {
        return NextResponse.json({ error: 'Менеджера заказа ставит ОКК при передаче в работу' }, { status: 403 });
    }

    const orderKey = Number(params.id);
    if (!Number.isFinite(orderKey)) {
        return NextResponse.json({ error: 'Неверный номер заказа' }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'Укажите менеджера и обоснование перевода' }, { status: 400 });
    }

    const requester = session.user.email || session.user.username || null;

    if (hasAnyRole(session, [...DIRECT_TRANSFER_ROLES])) {
        const result = await transferOrderManager({
            orderKey,
            toManagerId: parsed.data.toManagerId,
            reason: parsed.data.reason,
            actor: requester,
            ...historyActor(session.user),
        });
        if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 409 });
        return NextResponse.json({ ok: true, transferred: true, manager: result.toManagerName });
    }

    // Менеджер: решает Семён.
    if (parsed.data.reason.length < 10) {
        return NextResponse.json({ error: 'Напишите Семёну обоснование одним предложением' }, { status: 400 });
    }

    const review = await reviewTransferRequest({
        orderKey,
        toManagerId: parsed.data.toManagerId,
        reason: parsed.data.reason,
    });
    const order = review.order;

    let transferred = false;
    let answer = review.answer;
    if (review.accepted) {
        const result = await transferOrderManager({
            orderKey,
            toManagerId: parsed.data.toManagerId,
            reason: `${parsed.data.reason} — принял Семён: ${review.answer}`,
            actor: requester ? `Семён по просьбе ${requester}` : 'Семён',
            actorId: null,
            actorName: 'Семён (ИИ)',
        });
        if (result.ok) transferred = true;
        else answer = `Обоснование согласовано, но перевести не вышло: ${result.reason}. Заказ остаётся за вами.`;
    }

    if (order) {
        const { error } = await supabase.from('order_transfer_requests').insert({
            order_id: order.order_id ?? order.id,
            order_number: order.number ?? null,
            from_manager_id: order.manager_id ?? null,
            to_manager_id: parsed.data.toManagerId,
            reason: parsed.data.reason,
            requested_by: requester,
            decision: transferred ? 'accepted' : 'rejected',
            answer,
            claimed: review.claimed,
            evidence: review.evidence,
        });
        if (error) console.error('[перевод заказа] просьба не записалась:', error.message);
    }

    return NextResponse.json({ ok: true, transferred, answer });
}
