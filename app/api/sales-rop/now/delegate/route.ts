/** Менеджер передаёт отмеченные заказы своего дня Семёну или Василисе. Логика — lib/sales-rop/delegate.ts. */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { delegateOrders, loadDelegateEnabled } from '@/lib/sales-rop/delegate';
import { AGENT_NAMES, DELEGATE_AGENTS, DELEGATE_MAX, DELEGATE_NOTE_MAX } from '@/lib/sales-rop/delegate-rules';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const Body = z.object({
    agent: z.enum(DELEGATE_AGENTS),
    orderIds: z.array(z.number().int().positive()).min(1).max(DELEGATE_MAX),
    /** Комментарии менеджера: id заказа → что сказать клиенту. */
    notes: z.record(z.string().regex(/^\d+$/), z.string().max(DELEGATE_NOTE_MAX)).optional(),
});

export async function POST(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    // Режим проверки: звонок и письмо ушли бы настоящим клиентам.
    if (new URL(request.url).searchParams.get('as')) {
        return NextResponse.json({ error: 'В режиме проверки заказы не передаются: звонок и письмо ушли бы настоящим клиентам' }, { status: 400 });
    }
    const managerId = Number(session.user.retail_crm_manager_id ?? 0) || null;
    if (!managerId) return NextResponse.json({ error: 'Передать можно только заказы своего дня' }, { status: 403 });
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: `Отметьте от 1 до ${DELEGATE_MAX} заказов, комментарий к заказу — до ${DELEGATE_NOTE_MAX} знаков` }, { status: 400 });
    try {
        const { agent, orderIds, notes } = parsed.data;
        if (!(await loadDelegateEnabled())[agent]) {
            return NextResponse.json({ error: `Передача заказов выключена: ${AGENT_NAMES[agent]}` }, { status: 409 });
        }
        return NextResponse.json(await delegateOrders({ managerId, agent, orderIds, notes, actor: session.user.username ?? null }));
    } catch (e: any) {
        console.error('[now/delegate]', e?.message);
        return NextResponse.json({ error: 'Не получилось передать заказы, попробуйте ещё раз' }, { status: 500 });
    }
}
