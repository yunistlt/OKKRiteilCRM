/**
 * Техническая ошибка → понятная человеку фраза по-русски.
 *
 * Требование владельца 13.12.2026: «ошибки должны быть на русском языке и
 * понятны». Окно ошибки показывало «Failed to fetch» — это браузер сообщает,
 * что не достучался до сервера, а человек видит английскую абракадабру.
 *
 * Переводим в одном месте — в окне ошибки (FormError), а не в каждой из
 * полусотни форм. Русский текст, который написал разработчик, не трогаем.
 */
const RULES: Array<{ test: RegExp; text: string }> = [
    {
        test: /failed to fetch|networkerror|load failed|network request failed|err_network|err_internet_disconnected/i,
        text: 'Нет связи с сервером ОКК. Проверьте интернет и повторите через минуту. Если не проходит — сообщите руководителю.',
    },
    {
        test: /timeout|timed out|etimedout|aborted|aborterror/i,
        text: 'Сервер ОКК не ответил вовремя. Повторите через минуту.',
    },
    {
        test: /unexpected token|is not valid json|json\.parse|unexpected end of json/i,
        text: 'Сервер ответил ошибкой — действие не выполнено. Повторите; если не выйдет — сообщите руководителю.',
    },
    {
        test: /\b401\b|unauthori[sz]ed|неавторизован/i,
        text: 'Сессия закончилась. Обновите страницу и войдите заново.',
    },
    {
        test: /\b403\b|forbidden/i,
        text: 'У вашей учётной записи нет доступа к этому действию. Обратитесь к руководителю.',
    },
    {
        test: /\b404\b|not found/i,
        text: 'Не нашлось то, с чем вы работаете: возможно, его уже удалили или изменили. Обновите страницу.',
    },
    {
        test: /\b(500|502|503|504)\b|internal server error|bad gateway|service unavailable|gateway timeout/i,
        text: 'На сервере ОКК сбой — действие не выполнено. Повторите через минуту; если не выйдет — сообщите руководителю.',
    },
];

const HAS_CYRILLIC = /[А-Яа-яЁё]/;

export function humanError(raw: string): { text: string; detail: string | null } {
    const source = String(raw ?? '').trim();
    if (!source) return { text: 'Что-то пошло не так. Повторите действие.', detail: null };
    // Русская фраза уже написана для человека — показываем как есть.
    if (HAS_CYRILLIC.test(source)) return { text: source, detail: null };
    const rule = RULES.find((r) => r.test.test(source));
    return {
        text: rule?.text ?? 'Что-то пошло не так — действие не выполнено. Повторите; если не выйдет — сообщите руководителю.',
        // Исходный текст — мелко, для того, кто будет разбираться.
        detail: source,
    };
}
