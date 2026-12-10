/**
 * Номер заказа в свободном тексте (ответ Семёна): «№21244», «№ 1038А».
 *
 * Ссылкой делаем только номер со знаком «№» — голое число в тексте может быть
 * чем угодно (размер, ИНН, сумма). Семёну инструменты отдают номера уже в виде
 * «№…», так что в ответе они приходят с этим знаком.
 */
export type TextPiece = { text: string; order: string | null };

const ORDER_REF = /№\s?(\d{3,8}[А-ЯA-Z]?)(?![\d])/g;

export function splitOrderRefs(text: string): TextPiece[] {
    const pieces: TextPiece[] = [];
    let last = 0;
    for (const m of Array.from(text.matchAll(ORDER_REF))) {
        const at = m.index ?? 0;
        if (at > last) pieces.push({ text: text.slice(last, at), order: null });
        pieces.push({ text: m[0], order: m[1] });
        last = at + m[0].length;
    }
    if (last < text.length) pieces.push({ text: text.slice(last), order: null });
    return pieces;
}
