/**
 * Заявка менеджера по развитию на письмо клиенту: сам он писем не отправляет,
 * письмо пишет и шлёт ИИ ОКК, без согласования (владелец 13.12.2026, 15.12.2026).
 * Логика и ограничения — lib/own-crm/dev-letter.ts.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { isClientDevRole } from '@/lib/sales-roles';
import { actorName } from '@/lib/client-contact';
import { sendDevLetter } from '@/lib/own-crm/dev-letter';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    if (!isClientDevRole(session.user.role)) {
        return NextResponse.json({ error: 'Заявку на письмо оставляет менеджер по развитию клиентов' }, { status: 403 });
    }
    const managerId = Number(session.user.retail_crm_manager_id);
    if (!managerId) {
        return NextResponse.json({ error: 'Ваша учётная запись не связана с менеджером — скажите администратору' }, { status: 403 });
    }
    const clientId = Number(params.id);
    if (!Number.isFinite(clientId) || clientId <= 0) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    const body = await req.json().catch(() => null);
    const request = typeof body?.request === 'string' ? body.request : '';
    const result = await sendDevLetter({ clientId, managerId, sentBy: actorName(session.user), request });
    if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 400 });
    return NextResponse.json(result);
}
