import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { actorName, ClientLetterProblem, saveContactNote } from '@/lib/client-contact';
import { bindLooseCalls } from '@/lib/own-crm/client-loose-calls';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';

/**
 * Итог контакта с клиентом: комментарий и дата следующего контакта.
 *
 * Андрей 11.12.2026: «если менеджер позвонил или написал письмо, поставил дату
 * следующего контакта по клиенту и написал комментарий — пускаем его дальше».
 * Сам итог задачу не закрывает — нужен ещё звонок или письмо из карточки; это
 * сводит функция базы `sales_rop_touches`.
 */
const BodySchema = z.object({
    comment: z.string().trim().min(1).max(5000),
    nextContactAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** «Перенести без звонка» — только менеджер по развитию (владелец 16.12.2026). */
    withoutCall: z.boolean().optional(),
});

export async function POST(req: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    if (!hasAnyRole(session, ['admin', 'okk', 'rop', 'manager', 'client_dev'])) {
        return NextResponse.json({ error: 'Итог контакта записывает отдел продаж' }, { status: 403 });
    }

    const clientId = Number(params.id);
    const { data: client } = Number.isFinite(clientId)
        ? await supabase.from('clients').select('id').eq('id', clientId).maybeSingle()
        : { data: null };
    if (!client) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'Нужны комментарий и дата следующего контакта' }, { status: 400 });
    }

    if (parsed.data.withoutCall && !hasAnyRole(session, ['client_dev'])) {
        return NextResponse.json({ error: 'Переносить без звонка может менеджер по развитию клиентов' }, { status: 403 });
    }

    const managerId = Number(session.user.retail_crm_manager_id);
    try {
        const result = await saveContactNote({
            clientId,
            comment: parsed.data.comment,
            nextContactAt: parsed.data.nextContactAt,
            author: actorName(session.user),
            authorRole: session.user.role ?? null,
            managerId: Number.isFinite(managerId) && managerId > 0 ? managerId : null,
            withoutCall: parsed.data.withoutCall,
        });
        // Звонил с телефона, а не из карточки — разговор найдём по номеру.
        await bindLooseCalls(clientId, Number.isFinite(managerId) && managerId > 0 ? managerId : null, actorName(session.user));
        return NextResponse.json({ ok: true, ...result });
    } catch (e: any) {
        const status = e instanceof ClientLetterProblem ? 400 : 500;
        return NextResponse.json({ error: e?.message || 'Итог не сохранился' }, { status });
    }
}
