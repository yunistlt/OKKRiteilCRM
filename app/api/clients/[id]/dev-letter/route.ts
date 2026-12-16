/**
 * Заявка менеджера по развитию на письмо клиенту: сам он писем не отправляет,
 * письмо пишет и шлёт ИИ ОКК, без согласования (владелец 13.12.2026, 15.12.2026).
 * Логика и ограничения — lib/own-crm/dev-letter.ts.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { isClientDevRole } from '@/lib/sales-roles';
import { actorName } from '@/lib/client-contact';
import { bindLooseCalls } from '@/lib/own-crm/client-loose-calls';
import { queueDevLetter, saveClientEmail, sendDevLetter } from '@/lib/own-crm/dev-letter';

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
    const sentBy = actorName(session.user);

    if (typeof body?.email === 'string' && body.email.trim()) {
        const problem = await saveClientEmail(clientId, body.email, { name: sentBy, role: session.user.role ?? null });
        if (problem) return NextResponse.json({ error: problem, code: 'need_email' }, { status: 400 });
    }

    // Звонил с телефона, а не из карточки — разговор найдём по номеру.
    await bindLooseCalls(clientId, managerId, sentBy);
    const result = await sendDevLetter({ clientId, managerId, sentBy, request });
    if (!result.ok && result.code === 'wait' && result.callKey) {
        await queueDevLetter({ clientId, managerId, sentBy, request: request.trim(), callKey: result.callKey });
        return NextResponse.json({ ok: true, queued: true });
    }
    if (!result.ok) return NextResponse.json({ error: result.reason, code: result.code ?? null }, { status: 400 });
    return NextResponse.json(result);
}
