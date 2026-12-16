/**
 * Имя у телефона — правка прямо в «Связаться с клиентом» (Ярослав, 16.12.2026:
 * «по номеру не Дмитрий, а Сергей»). Меняется имя только этого номера: правило —
 * `planPhoneName` в lib/own-crm/phone-owner.ts.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { actorName } from '@/lib/client-contact';
import { clientContacts } from '@/lib/own-crm/client-activity';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { addClientPerson, loadPerson, savePerson } from '@/lib/own-crm/client-people';
import { phoneOwner, planPhoneName, splitEditedName, withoutPhone } from '@/lib/own-crm/phone-owner';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({ phone: z.string().trim().min(6).max(40), name: z.string().trim().min(2).max(100) });

export async function POST(req: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    if (!hasAnyRole(session, ['admin', 'okk', 'rop', 'manager', 'client_dev'])) {
        return NextResponse.json({ error: 'Контакты клиента правит отдел продаж' }, { status: 403 });
    }
    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Напишите имя — от 2 до 100 букв' }, { status: 400 });
    const { phone } = parsed.data;
    const name = parsed.data.name.replace(/\s+/g, ' ');

    const clientId = Number(params.id);
    const { data: client } = Number.isFinite(clientId)
        ? await supabase.from('clients').select('id').eq('id', clientId).maybeSingle()
        : { data: null };
    if (!client) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    const by = actorName(session.user);
    try {
        const contacts = await clientContacts(clientId);
        const owner = phoneOwner(contacts, phone);
        const { target, removeFrom } = planPhoneName(contacts, phone, name);
        // Сначала записываем новому, потом снимаем у прежнего: сбой посередине номер не потеряет.
        if (target.kind === 'new') {
            await addClientPerson(clientId, { name, phone }, by);
        } else {
            const person = await loadPerson(target.id);
            if (!person) throw new Error('человек не найден');
            await savePerson(target.id, target.kind === 'rename'
                ? splitEditedName(name, person)
                : { phones: [...withoutPhone(person.phones, phone), phone] }, by);
        }
        for (const id of removeFrom) {
            const person = await loadPerson(id);
            if (person) await savePerson(id, { phones: withoutPhone(person.phones, phone) }, by);
        }
        await writeClientHistory(clientId, [{
            field: `Имя у телефона ${phone}`, oldValue: owner?.name ?? null, newValue: name,
        }], { name: by, role: session.user.role ?? null });
        return NextResponse.json({ ok: true, name });
    } catch (e: any) {
        console.error('[phone-name] имя не записалось:', e?.message);
        return NextResponse.json({ error: 'Имя не сохранилось — попробуйте ещё раз' }, { status: 500 });
    }
}
