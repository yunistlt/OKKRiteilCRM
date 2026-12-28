/**
 * Телефоны заказа: один номер приходит из нескольких мест и записан по-разному.
 *
 * В заказе 49583 рабочий номер лежал сразу в поле заказа («+7 (812) 670-23-03»),
 * в колонке («+78126702303») и в контакте RetailCRM — и карточка показывала его
 * во всех трёх полях, а мобильный клиента не показывала вовсе (поймано
 * 02.10.2026). Поэтому список телефонов склеиваем по цифрам.
 */

/** Последние 10 цифр — по ним номер и узнаётся, как бы его ни записали. */
export function phoneKey(value: unknown): string {
    return String(value ?? '').replace(/\D/g, '').slice(-10);
}

/**
 * Уникальные телефоны в порядке важности источников.
 * Слишком короткие обрывки (меньше 6 цифр) не считаем номерами.
 */
export function uniquePhones(list: Array<unknown>): string[] {
    const seen = new Set<string>();
    const out: string[] = [];

    for (const value of list) {
        const phone = String(value ?? '').trim();
        const key = phoneKey(phone);
        if (!phone || key.length < 6 || seen.has(key)) continue;
        seen.add(key);
        out.push(phone);
    }

    return out;
}

/**
 * Все телефоны заказа — те же источники и тот же порядок, что в карточке
 * заказа: поле заказа, доп. телефон, колонка, контактное лицо, телефоны
 * покупателя, доп. поля. Один читатель: карточка показывает эти номера, а
 * «Мой день» требует набрать каждый из них.
 */
export function orderPhonesOf(src: {
    payloadPhone?: unknown;
    additionalPhone?: unknown;
    phone?: unknown;
    contactPhones?: unknown;
    customerPhones?: unknown;
    dop2?: unknown;
    dop3?: unknown;
}): string[] {
    const contact = Array.isArray(src.contactPhones)
        ? (src.contactPhones as any[]).map((p) => (typeof p === 'string' ? p : p?.number))
        : [];
    const stored = Array.isArray(src.customerPhones) ? (src.customerPhones as unknown[]) : [];
    return uniquePhones([src.payloadPhone, src.additionalPhone, src.phone, ...contact, ...stored, src.dop2, src.dop3]);
}

/** Поле стёр человек: пустая строка. `null`/`undefined` — его просто не заполняли. */
const erased = (value: unknown): boolean => typeof value === 'string' && value.trim() === '';

/**
 * Что показать в трёх телефонных полях карточки заказа.
 *
 * Незаполненное поле подсказывает номер из контактного лица, а стёртое
 * человеком остаётся пустым. Раньше их не различали: менеджер удалял номер,
 * сохранял, и карточка тут же подставляла его обратно (заказ 54530, 25.12.2026).
 */
export function orderPhoneFields(src: Parameters<typeof orderPhonesOf>[0]): { main: string; second: string; third: string } {
    const rest = orderPhonesOf(src);
    const main = erased(src.payloadPhone) ? '' : rest.shift() ?? '';
    const secondHint = erased(src.additionalPhone) ? '' : rest.shift() ?? '';
    const thirdHint = erased(src.dop3) ? '' : rest.shift() ?? '';
    return {
        main,
        second: String(src.additionalPhone || secondHint),
        third: String(src.dop3 || thirdHint),
    };
}

/** Те же поля — прямо из `raw_payload` заказа и его колонок. */
export function payloadPhoneFields(payload: any, columns: { phone?: unknown; customer_phones?: unknown } = {}) {
    return orderPhoneFields({
        payloadPhone: payload?.phone,
        additionalPhone: payload?.additionalPhone,
        phone: columns.phone,
        contactPhones: payload?.contact?.phones,
        customerPhones: columns.customer_phones,
        dop2: payload?.customFields?.dop_telefon2,
        dop3: payload?.customFields?.dop_telefon3,
    });
}

/**
 * Номера, которые правкой убрали из заказа: были в поле на экране, а теперь их
 * нет ни в одном из трёх полей. Переставленный в соседнее поле или дополненный
 * припиской («…, Ирина», «доб. 5») номер убранным не считается.
 */
export function removedOrderPhones(shown: { main: string; second: string; third: string }, after: any): string[] {
    const now = [after?.phone, after?.additionalPhone, after?.customFields?.dop_telefon3];
    const nowDigits = now.map((v) => String(v ?? '').replace(/\D/g, ''));
    return ([['main', now[0]], ['second', now[1]], ['third', now[2]]] as const)
        // Поле не заполняли и не трогали — на экране была подсказка, её не убирали.
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([field]) => phoneKey(shown[field]))
        .filter((key) => key.length >= 6 && !nowDigits.some((digits) => digits.includes(key)));
}

/** Убрать номера из запасных мест заказа, откуда их берут карточка и «Мой день». */
export function dropOrderPhones(payload: any, keys: string[]): void {
    if (!keys.length) return;
    const keep = (item: any) => !keys.includes(phoneKey(typeof item === 'string' ? item : item?.number));
    if (Array.isArray(payload.contact?.phones)) {
        payload.contact = { ...payload.contact, phones: payload.contact.phones.filter(keep) };
    }
    if (Array.isArray(payload.phones)) payload.phones = payload.phones.filter(keep);
    if (keys.includes(phoneKey(payload.customFields?.dop_telefon2))) {
        payload.customFields = { ...payload.customFields, dop_telefon2: '' };
    }
}
