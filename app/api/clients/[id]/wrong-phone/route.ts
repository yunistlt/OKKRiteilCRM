/** Отметить номер клиента как чужой или снять отметку. Правила — lib/own-crm/wrong-phone.ts. */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { actorName } from '@/lib/client-contact';
import { phoneKey, setWrongPhone } from '@/lib/own-crm/wrong-phone';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({ phone: z.string().trim().min(6).max(40), wrong: z.boolean() });

export async function POST(req: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    if (!hasAnyRole(session, ['admin', 'okk', 'rop', 'manager', 'client_dev'])) {
        return NextResponse.json({ error: 'Номера клиента отмечает отдел продаж' }, { status: 403 });
    }
    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success || phoneKey(parsed.data.phone).length < 6) {
        return NextResponse.json({ error: 'Не указан номер' }, { status: 400 });
    }
    const clientId = Number(params.id);
    const { data: client } = Number.isFinite(clientId)
        ? await supabase.from('clients').select('id').eq('id', clientId).maybeSingle()
        : { data: null };
    if (!client) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    try {
        await setWrongPhone(clientId, parsed.data.phone, parsed.data.wrong, {
            name: actorName(session.user),
            role: session.user.role ?? null,
        });
        return NextResponse.json({ ok: true });
    } catch (e: any) {
        console.error('[wrong-phone] отметка не записалась:', e?.message);
        return NextResponse.json({ error: 'Отметка не записалась — попробуйте ещё раз' }, { status: 500 });
    }
}
