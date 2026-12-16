/**
 * Новый номер клиента прямо из «Связаться с клиентом» (Ярослав, 16.12.2026).
 * Имя указано — номер ложится контактному лицу, нет — в телефоны компании.
 * Менеджер уже говорил по этому номеру — разговор привязывается к клиенту.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth';
import { hasAnyRole } from '@/lib/rbac';
import { actorName } from '@/lib/client-contact';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { clientContacts } from '@/lib/own-crm/client-activity';
import { addClientPerson, savePerson } from '@/lib/own-crm/client-people';
import { bindLooseCalls } from '@/lib/own-crm/client-loose-calls';
import { addClientPhones } from '@/lib/own-crm/own-client';
import { loadWrongPhones, phoneKey, setWrongPhone } from '@/lib/own-crm/wrong-phone';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';

const BodySchema = z.object({ phone: z.string().trim().min(6).max(40), name: z.string().trim().max(100).optional() });

export async function POST(req: Request, { params }: { params: { id: string } }) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });
    if (!hasAnyRole(session, ['admin', 'okk', 'rop', 'manager', 'client_dev'])) {
        return NextResponse.json({ error: 'Номера клиента добавляет отдел продаж' }, { status: 403 });
    }
    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    const digits = parsed.success ? parsed.data.phone.replace(/\D/g, '') : '';
    if (!parsed.success || !/^([78]\d{10}|[3489]\d{9})$/.test(digits)) {
        return NextResponse.json({ error: 'Проверьте номер: нужны 10 цифр или 11 с +7 или 8 в начале' }, { status: 400 });
    }
    // Один вид записи: по нему номер набирается и ищется одинаково.
    const phone = `+7${digits.slice(-10)}`;
    const name = (parsed.data.name ?? '').replace(/\s+/g, ' ');

    const clientId = Number(params.id);
    const { data: client } = Number.isFinite(clientId)
        ? await supabase.from('clients').select('id, phones').eq('id', clientId).maybeSingle()
        : { data: null };
    if (!client) return NextResponse.json({ error: 'Клиент не найден' }, { status: 404 });

    const by = actorName(session.user);
    const actor = { name: by, role: session.user.role ?? null };
    try {
        const contacts = await clientContacts(clientId);
        const key = phoneKey(phone);
        const known = [...(((client as any).phones ?? []) as string[]), ...contacts.flatMap((c) => c.phones)]
            .some((p) => phoneKey(p) === key);
        if (!known) {
            const person = name ? contacts.find((c) => c.name?.toLowerCase() === name.toLowerCase()) : null;
            if (person) await savePerson(person.id, { phones: [...person.phones, phone] }, by);
            else if (name) await addClientPerson(clientId, { name, phone }, by);
            else if (!(await addClientPhones(clientId, [phone])).length) throw new Error('номер не записался в карточку');
            await writeClientHistory(clientId, [{ field: 'Телефон добавлен', oldValue: null, newValue: name ? `${phone} — ${name}` : phone }], actor);
        }
        // Номер вписали заново — значит, он всё-таки верный.
        if ((await loadWrongPhones(clientId)).includes(key)) await setWrongPhone(clientId, phone, false, actor);

        const managerId = Number(session.user.retail_crm_manager_id) || null;
        const boundCalls = await bindLooseCalls(clientId, managerId, by);
        return NextResponse.json({ ok: true, phone, already: known, boundCalls });
    } catch (e: any) {
        console.error('[new-phone] номер не добавился:', e?.message);
        return NextResponse.json({ error: 'Номер не сохранился — попробуйте ещё раз' }, { status: 500 });
    }
}
