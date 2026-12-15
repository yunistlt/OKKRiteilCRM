/**
 * Что держать в «Заказах в фокусе» — правила владельца.
 *
 * Разбор 24 заказов 15.12.2026: раньше в фокус
 * шла любая крупная сделка, даже отложенная клиентом до февраля. Теперь так:
 *   • счёт выставлен — в фокусе до оплаты;
 *   • заказ отложен — возвращается в день даты контакта, не раньше;
 *   • раньше даты отложенный заказ держим только с причиной: клиент выбирает
 *     сейчас, поздняя дата не оставляет времени на изготовление или стоит не
 *     там, где договорились.
 * Факты для причин берёт Анна из разговоров и писем (`deal_control` в сводке).
 * Здесь только правила: ни базы, ни модели.
 */
import { phoneKey } from '@/lib/own-crm/phones';

/** На сколько дней дата контакта может отойти от договорённости без вопросов. */
export const AGREED_TOLERANCE_DAYS = 7;
/** Рабочий заказ с датой контакта дальше этого срока ждёт её вне фокуса. */
export const FAR_CONTACT_DAYS = 14;

export type DealControl = {
    /**
     * Последняя договорённость о связи: дословная фраза, день, когда она
     * прозвучала, и срок — через сколько дней или названная дата. Итоговую дату
     * считает `agreedContact`: модель на проверке 15.12.2026 выдавала за
     * договорённость дату, которую менеджер поставил в карточке.
     */
    agreed_quote?: string | null;
    agreed_said_on?: string | null;
    agreed_after_days?: number | null;
    agreed_on?: string | null;
    /** Клиент сейчас сравнивает предложения или у него идёт решение по закупке. */
    choosing_now?: boolean | null;
    choosing_basis?: string | null;
    /** Крайний день, когда изделие нужно клиенту, ГГГГ-ММ-ДД. */
    need_by?: string | null;
    need_by_basis?: string | null;
    /** Просьба клиента не звонить или писать — его словами. */
    avoid_calls?: string | null;
    /** В последнем письме клиента вопрос или просьба, а не «пока нет информации». */
    letter_needs_reply?: boolean | null;
    /** День такого письма, если после него мы не писали и не говорили. Ставит код по почте. */
    unanswered_letter?: string | null;
    /** Недоработки по заказу — прямо, с датами. */
    remarks?: string[] | null;
};

const DAY = 86400000;

/** День из текста модели; всё, что не дата, — null. */
export function isoDay(value: unknown): string | null {
    const day = String(value ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const t = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day ? day : null;
}

const diff = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
const ru = (day: string) => day.split('-').reverse().join('.');

/** День, на который договорились связаться. Нет фразы или дня разговора — нет и договорённости. */
export function agreedContact(control: DealControl | null | undefined): string | null {
    const saidOn = isoDay(control?.agreed_said_on);
    if (!saidOn || !String(control?.agreed_quote ?? '').trim()) return null;
    const days = Number(control?.agreed_after_days);
    if (control?.agreed_after_days != null && Number.isFinite(days) && days > 0) {
        return new Date(Date.parse(`${saidOn}T00:00:00Z`) + Math.round(days) * DAY).toISOString().slice(0, 10);
    }
    const named = isoDay(control?.agreed_on);
    if (!named || named <= saidOn) return null;
    // Назвали месяц или квартал — годится любой его день: считаем по последнему.
    if (!named.endsWith('-01')) return named;
    const quarter = /квартал|(?:^|[^а-яё])кв(?![а-яё])/i.test(String(control?.agreed_quote));
    const [y, m] = named.split('-').map(Number);
    return new Date(Date.UTC(y, m + (quarter ? 2 : 0), 0)).toISOString().slice(0, 10);
}

/** Дата контакта стоит позже, чем договорились с клиентом. */
export function lateAgainstAgreement(contactDate: string | null, control: DealControl | null): string | null {
    const contact = isoDay(contactDate);
    const agreed = agreedContact(control);
    if (!contact || !agreed || diff(agreed, contact) <= AGREED_TOLERANCE_DAYS) return null;
    return `Договорились связаться ${ru(agreed)}, а контакт стоит ${ru(contact)}`;
}

/** После даты контакта уже не успеть изготовить к сроку клиента. */
export function lateForProduction(
    contactDate: string | null,
    control: DealControl | null,
    productionDays: number | null,
): string | null {
    const contact = isoDay(contactDate);
    const need = isoDay(control?.need_by);
    if (!contact || !need || !productionDays || productionDays <= 0) return null;
    // Созвониться условились уже после этого срока — закупку перенесли, срок устарел.
    const agreed = agreedContact(control);
    if (agreed && agreed >= need) return null;
    if (diff(contact, need) >= productionDays) return null;
    return `Контакт поздно: нужно к ${ru(need)}, изготовление ${productionDays} дн.`;
}

/** Сводка, которая начинается с просьбы клиента не звонить и главной недоработки. */
export function leadSummary(summary: string, control: DealControl | null | undefined): string {
    const end = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
    const head = [
        control?.avoid_calls ? end(`Сначала письмо, а не звонок: ${control.avoid_calls}`) : '',
        control?.remarks?.[0] ? end(`Недоработка: ${control.remarks[0]}`) : '',
    ].filter(Boolean);
    return [...head, String(summary ?? '').trim()].join(' ').trim();
}

/** Почему заказ в фокусе; null — в фокусе ему не место. */
export function focusReason(p: {
    today: string;
    invoice: boolean;
    big: boolean;
    postponed: boolean;
    contactDate: string | null;
    productionDays: number | null;
    control: DealControl | null;
}): string | null {
    if (p.invoice) return 'Выставлен счёт — ждём оплату';
    if (!p.big) return null;

    const contact = isoDay(p.contactDate);
    // Даты нет — заказ никто не вернёт, его видно всегда.
    if (!contact) return p.postponed ? 'Отложен без даты контакта' : 'Крупная сделка, дата контакта не стоит';
    if (contact < p.today) return `Контакт просрочен с ${ru(contact)}`;
    if (contact === p.today) return 'Контакт сегодня';

    const warning =
        lateAgainstAgreement(contact, p.control) ?? lateForProduction(contact, p.control, p.productionDays);
    if (warning) return warning;
    // С клиентом условились, когда созвониться, — раньше этого дня не держим.
    const agreedQuote = String(p.control?.agreed_quote ?? '').trim();
    if (p.control?.unanswered_letter) return `Клиент написал ${ru(p.control.unanswered_letter)} и ждёт ответа`;
    if (p.control?.choosing_now === true && !agreedQuote) return 'Клиент выбирает сейчас';

    if (p.postponed) return null;
    return diff(p.today, contact) > FAR_CONTACT_DAYS ? null : 'Крупная сделка';
}

/** Замечание по телефонам: номеров должно быть несколько и разных. */
export function phoneRemark(main: unknown, extra: unknown, others: unknown[] = []): string | null {
    const keys = [main, extra, ...others].map(phoneKey).filter((k) => k.length >= 6);
    const unique = new Set(keys);
    if (unique.size === 0) return 'Нет телефона клиента';
    if (unique.size > 1) return null;
    return phoneKey(main) && phoneKey(main) === phoneKey(extra)
        ? 'Оба номера телефона одинаковые'
        : 'Только один номер телефона';
}
