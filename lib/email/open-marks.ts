/**
 * Отметки «письмо открыто» и «смотрел каталог».
 *
 * Номер письма (uuid из Message-ID) стоит в адресе невидимой картинки и в
 * ссылке на каталог. Клиент открыл письмо — почта загрузила картинку; нажал
 * кнопку — открылся каталог с номером письма.
 *
 * Это признак, а не доказательство: почта клиента может не показать картинки
 * или загрузить их сама. Поэтому в интерфейсе «отметки нет», а не «не читал».
 */
const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://okk.zmksoft.com').replace(/\/+$/, '');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Номер письма из адреса. Чужое и битое — null, в базу с ним не идём. */
export function letterToken(value: unknown): string | null {
    const token = String(value ?? '').trim().toLowerCase();
    return UUID.test(token) ? token : null;
}

export const messageIdOf = (token: string): string => `<${token}@zmktlt.ru>`;

/** Письмо для клиента: картинка в конце и номер письма в ссылках на каталог. */
export function withOpenMarks(html: string, token: string): string {
    const marked = html.replace(
        /(href="https?:\/\/[^"/]+\/katalog)(?:\?[^"]*)?"/g,
        (_whole, link: string) => `${link}?p=${token}"`,
    );
    const pixel = `<img src="${APP_URL}/api/public/mail-open/${token}" width="1" height="1" alt="" border="0">`;
    // Письма Елены — целая страница: картинка должна стоять внутри неё.
    return /<\/body>/i.test(marked) ? marked.replace(/<\/body>/i, `${pixel}</body>`) : marked + pixel;
}
