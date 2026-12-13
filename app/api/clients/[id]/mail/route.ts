import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { clientDevNoMail } from '@/lib/own-crm/client-dev-guard';
import { hasAnyRole } from '@/lib/rbac';
import { actorName, ClientLetterProblem, sendClientLetter } from '@/lib/client-contact';
import { splitAddresses } from '@/lib/order-mail/recipients';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Письмо клиенту из его карточки — без заказа (Андрей 11.12.2026).
 *
 * Развитие клиента в плане дня ведёт в карточку клиента, а написать оттуда было
 * нельзя — только из заказа. Письмо привязывается к клиенту и вместе с итогом
 * контакта закрывает задачу развития.
 */
const BodySchema = z.object({
    to: z.string()
        .transform((value) => splitAddresses(value))
        .pipe(z.array(z.string().email()).min(1).max(20))
        .transform((list) => list.join(', ')),
    cc: z.array(z.string().email()).max(20).optional(),
    subject: z.string().trim().min(1).max(300),
    text: z.string().trim().min(1).max(50_000),
    clientKey: z.string().max(100).optional(),
});

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function POST(req: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    if (!hasAnyRole(session, ['admin', 'okk', 'rop', 'manager', 'client_dev'])) {
        return NextResponse.json({ error: 'Писать клиенту может отдел продаж' }, { status: 403 });
    }
    { const deny = clientDevNoMail(session); if (deny) return deny; }

    const clientId = Number(params.id);
    if (!Number.isFinite(clientId)) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'Проверьте адрес, тему и текст письма' }, { status: 400 });
    }

    const { data: client } = await supabase.from('clients').select('id').eq('id', clientId).maybeSingle();
    if (!client) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    // Текст менеджера — обычный текст: абзацы и переносы сохраняем как есть.
    const html = parsed.data.text
        .split(/\n{2,}/)
        .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
        .join('');

    try {
        const result = await sendClientLetter({
            clientId,
            to: parsed.data.to,
            cc: parsed.data.cc,
            subject: parsed.data.subject,
            html,
            sentBy: actorName(session.user),
            clientKey: parsed.data.clientKey ?? null,
        });
        return NextResponse.json({ ok: true, ...result });
    } catch (e: any) {
        const status = e instanceof ClientLetterProblem ? 400 : 500;
        return NextResponse.json({ error: e?.message || 'Письмо не ушло' }, { status });
    }
}
