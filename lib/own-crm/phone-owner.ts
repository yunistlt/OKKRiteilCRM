/**
 * Чей номер: контактное лицо клиента, у которого он записан. Одно правило для
 * подписи в «Позвонить» и для правки имени — иначе правили бы не того, кого видят.
 */
const key = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);

export function phoneOwner<T extends { name: string | null; phones: string[] }>(contacts: T[], phone: string): T | null {
    const wanted = key(phone);
    if (wanted.length < 6) return null;
    const owners = contacts.filter((c) => (c.phones || []).some((p) => key(p) === wanted));
    return owners.find((c) => c.name) ?? owners[0] ?? null;
}

type FullName = { lastName: string | null; firstName: string | null; patronymic: string | null };

/**
 * Имя одной строкой → поля человека. Фамилию и отчество, оставленные как были,
 * держим на своих местах; остальное пишем именем — делить сами не гадаем.
 */
export function splitEditedName(value: string, before: FullName): FullName {
    const words = value.trim().split(/\s+/).filter(Boolean);
    let lastName: string | null = null;
    let patronymic: string | null = null;
    if (words.length > 1 && before.lastName && words[0] === before.lastName) lastName = words.shift()!;
    if (words.length > 1 && before.patronymic && words[words.length - 1] === before.patronymic) patronymic = words.pop()!;
    return { lastName, firstName: words.join(' ') || null, patronymic };
}

type Contact = { id: number; name: string | null; phones: string[] };

/**
 * Кому записать номер под новым именем. Под одним человеком в старых карточках
 * лежит до десятка номеров разных людей, поэтому имя меняем у НОМЕРА, а не у
 * всех номеров разом:
 *   • человек с таким именем у клиента уже есть — номер ему;
 *   • у владельца номер единственный — исправляем имя ему;
 *   • у владельца есть другие номера — этот переезжает новому человеку.
 * У прочих людей с именем номер снимаем, иначе подпись осталась бы прежней.
 */
export function planPhoneName(contacts: Contact[], phone: string, name: string): {
    target: { kind: 'existing' | 'rename'; id: number } | { kind: 'new' };
    removeFrom: number[];
} {
    const wanted = key(phone);
    const has = (c: Contact) => (c.phones || []).some((p) => key(p) === wanted);
    const same = contacts.find((c) => c.name?.toLowerCase() === name.toLowerCase());
    const owner = phoneOwner(contacts, phone);
    const onlyPhone = !!owner && owner.phones.every((p) => key(p) === wanted);
    const target = same
        ? { kind: 'existing' as const, id: same.id }
        : owner && onlyPhone
        ? { kind: 'rename' as const, id: owner.id }
        : { kind: 'new' as const };
    const keep = 'id' in target ? target.id : null;
    return { target, removeFrom: contacts.filter((c) => c.id !== keep && c.name && has(c)).map((c) => c.id) };
}

/** Телефоны без этого номера — в любой его записи. */
export const withoutPhone = (phones: string[], phone: string) => phones.filter((p) => key(p) !== key(phone));
