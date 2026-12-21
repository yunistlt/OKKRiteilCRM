/**
 * Новый номер или почта клиента — одна дверь для человека и для Василисы.
 *
 * Менеджер вписывает номер в «Связаться с клиентом» (route new-phone), Василисе
 * номер и почту диктуют по телефону (владелец 21.12.2026: «всё, что ей отдают,
 * обязательно в карточку клиента»). Правило одно:
 *   - номер уже есть у компании или её людей — ничего не добавляем;
 *   - имя названо и такой человек есть — номер ложится ему, нет — новый человек;
 *   - имени нет — номер в телефоны компании.
 * Почта так же: человеку с этим именем, нет — новому человеку с почтой,
 * имени нет — в контактную почту компании.
 */
import { clientContacts } from '@/lib/own-crm/client-activity';
import { writeClientHistory, type ClientHistoryActor } from '@/lib/own-crm/client-history';
import { addClientPerson, savePerson } from '@/lib/own-crm/client-people';
import { addClientPhones } from '@/lib/own-crm/own-client';
import { loadWrongPhones, phoneKey, setWrongPhone } from '@/lib/own-crm/wrong-phone';
import { supabase } from '@/utils/supabase';

/** Российский номер в одном виде (+7 и 10 цифр) или null, если цифр не хватает. */
export function cleanPhone(value: unknown): string | null {
    const digits = String(value ?? '').replace(/\D/g, '');
    return /^([78]\d{10}|[3489]\d{9})$/.test(digits) ? `+7${digits.slice(-10)}` : null;
}

/** Почта, похожая на настоящую, в нижнем регистре, или null. */
export function cleanEmail(value: unknown): string | null {
    const email = String(value ?? '').trim().toLowerCase().replace(/\s+/g, '');
    return /^[^@\s]+@[^@\s]+\.[a-zа-яё]{2,}$/i.test(email) ? email : null;
}

const sameName = (a: string | null, b: string) => {
    const x = (a ?? '').toLowerCase().replace(/ё/g, 'е');
    const y = b.toLowerCase().replace(/ё/g, 'е');
    // «Айрат» найдёт «Симаков Айрат», «Айрат Симаков» — «Айрат».
    return Boolean(x && y) && (x === y || x.split(' ').some((w) => y.split(' ').includes(w) && w.length > 2));
};

/** Номер в карточку. already — такой номер у клиента уже был. */
export async function addClientNumber(
    clientId: number,
    input: { phone: string; name?: string | null },
    actor: ClientHistoryActor,
): Promise<{ phone: string; already: boolean }> {
    const phone = cleanPhone(input.phone);
    if (!phone) throw new Error('номер не похож на российский');
    const name = (input.name ?? '').replace(/\s+/g, ' ').trim();
    const { data: client } = await supabase.from('clients').select('id, phones').eq('id', clientId).maybeSingle();
    if (!client) throw new Error('клиент не найден');

    const contacts = await clientContacts(clientId);
    const key = phoneKey(phone);
    const already = [...(((client as any).phones ?? []) as string[]), ...contacts.flatMap((c) => c.phones)].some((p) => phoneKey(p) === key);
    if (!already) {
        const person = name ? contacts.find((c) => sameName(c.name, name)) : null;
        if (person) await savePerson(person.id, { phones: [...person.phones, phone] }, actor.name);
        else if (name) await addClientPerson(clientId, { name, phone }, actor.name);
        else if (!(await addClientPhones(clientId, [phone])).length) throw new Error('номер не записался в карточку');
        await writeClientHistory(clientId, [{ field: 'Телефон добавлен', oldValue: null, newValue: name ? `${phone} — ${name}` : phone }], actor);
    }
    // Номер вписали заново — значит, он всё-таки верный.
    if ((await loadWrongPhones(clientId)).includes(key)) await setWrongPhone(clientId, phone, false, { name: actor.name, role: actor.role ?? null });
    return { phone, already };
}

/** Почта в карточку. already — такая почта у клиента уже была. */
export async function addClientEmail(
    clientId: number,
    input: { email: string; name?: string | null },
    actor: ClientHistoryActor,
): Promise<{ email: string; already: boolean }> {
    const email = cleanEmail(input.email);
    if (!email) throw new Error('почта не похожа на адрес');
    const name = (input.name ?? '').replace(/\s+/g, ' ').trim();
    const { data: client } = await supabase.from('clients').select('id, email, contact_email').eq('id', clientId).maybeSingle();
    if (!client) throw new Error('клиент не найден');

    const contacts = await clientContacts(clientId);
    const known = [(client as any).email, (client as any).contact_email, ...contacts.map((c) => c.email)];
    if (known.some((e) => String(e ?? '').trim().toLowerCase() === email)) return { email, already: true };

    const person = name ? contacts.find((c) => sameName(c.name, name)) : null;
    if (person) await savePerson(person.id, { email }, actor.name);
    else if (name) {
        const id = await addClientPerson(clientId, { name, phone: '' }, actor.name);
        await savePerson(id, { email }, actor.name);
    } else {
        const { error } = await supabase.from('clients').update({ contact_email: email }).eq('id', clientId);
        if (error) throw new Error(`почта не записалась: ${error.message}`);
    }
    await writeClientHistory(
        clientId,
        [{ field: 'Почта добавлена', oldValue: person?.email ?? (name ? null : (client as any).contact_email ?? null), newValue: name ? `${email} — ${name}` : email }],
        actor,
    );
    return { email, already: false };
}
