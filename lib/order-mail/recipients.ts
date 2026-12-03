/**
 * Кому отвечать, когда в письме несколько человек.
 *
 * Со стороны клиента в переписке обычно снабженец, бухгалтер и начальник.
 * Ответ одному отправителю разваливает разговор на два, поэтому «ответить
 * всем» ставит остальных в копию. Себя в копию не ставим: мы и так
 * отправитель.
 */

/**
 * Адреса из одного поля: «a@x.ru, b@y.ru», через «;» или пробел.
 *
 * В «Кому» менеджеры вписывают сразу двух-трёх человек клиента — письмо с
 * двумя адресами в строке не уходило (Матвеева Е., доработка 97, 26.11.2026).
 * Повторы убираем, регистр приводим к нижнему.
 */
export function splitAddresses(value: unknown): string[] {
    return Array.from(new Set(
        String(value ?? '')
            .split(/[,;\s]+/)
            .map((item) => item.trim().toLowerCase())
            .filter(Boolean),
    ));
}

/** Наш ящик и наш домен: письма уходят с него и приходят на него. */
export const OUR_MAIL_DOMAIN = 'zmktlt.ru';

export type MessageRecipients = {
    from: string | null;
    /** Все адреса из «Кому». */
    toAll: string[];
    /** Адреса из «Копии». */
    cc: string[];
};

/**
 * Ящики-автоответчики: пишут нам, но писем не принимают.
 *
 * Уведомления сайта приходят с `noreply@webasyst.biz`, и ответ в таком треде
 * уходил на этот адрес — менеджер видел «отправлено», а клиент не получал
 * ничего (Ирина Гордеева 06.11.2026, доработка 84, заказ 900454: письмо от
 * 05.11 не дошло, с личной почты дошло).
 */
const NO_REPLY_LOCAL = /^(no-?reply|do-?not-?reply|not?-?reply|noreply[-.].*|mailer-daemon|postmaster|bounce[s]?|notifications?)$/i;

export function isNoReplyAddress(address: unknown): boolean {
    const value = String(address ?? '').trim().toLowerCase();
    const local = value.split('@')[0] ?? '';
    return Boolean(local) && value.includes('@') && NO_REPLY_LOCAL.test(local);
}

/** Кто ещё участвовал в письме, кроме нас и отправителя. */
export function othersInConversation(message: MessageRecipients): string[] {
    const sender = String(message.from ?? '').trim().toLowerCase();

    return Array.from(new Set([...(message.toAll ?? []), ...(message.cc ?? [])]))
        .map((address) => String(address ?? '').trim().toLowerCase())
        .filter((address) => address
            && address !== sender
            && !address.endsWith(`@${OUR_MAIL_DOMAIN}`)
            && !isNoReplyAddress(address));
}
