/**
 * Номер заказа в свободном тексте (ответ Семёна): «№21244», «№ 1038А».
 *
 * Ссылкой делаем номер со знаком «№» или сразу после слова «заказ» в любом
 * падеже («заказ 41989», «по заказу 52754», «заказы 900725 и 900696»). Голое
 * число в тексте может быть чем угодно (размер, ИНН, сумма) — его не трогаем.
 */
export type TextPiece = { text: string; order: string | null };

const NUMBER = '\\d{3,8}[А-ЯA-Z]?(?![\\dА-Яа-яA-Za-z])';
// «№41989» — одиночный номер.
const SIGN_REF = new RegExp(`№\\s?(${NUMBER})`, 'g');
// «заказ 41989», «заказам 900725, 900696 и 54907» — слово и список номеров за ним.
// \b с кириллицей не работает, поэтому границу слова ставим руками.
const WORD_REF = new RegExp(`(?<![А-Яа-яЁё])заказ(?:а|у|ом|е|ы|ов|ам|ами|ах)?\\s+(?:№\\s?)?${NUMBER}(?:\\s*(?:,|и)\\s*(?:№\\s?)?${NUMBER})*`, 'gi');
const BARE = new RegExp(NUMBER, 'g');

export function splitOrderRefs(text: string): TextPiece[] {
    // Отрезки текста, в которых номера — заказы.
    const spans: Array<{ start: number; end: number }> = [];
    for (const re of [WORD_REF, SIGN_REF]) {
        for (const m of Array.from(text.matchAll(re))) {
            const start = m.index ?? 0;
            const end = start + m[0].length;
            if (!spans.some((s) => start < s.end && end > s.start)) spans.push({ start, end });
        }
    }
    spans.sort((a, b) => a.start - b.start);

    const pieces: TextPiece[] = [];
    let last = 0;
    for (const span of spans) {
        if (span.start > last) pieces.push({ text: text.slice(last, span.start), order: null });
        const chunk = text.slice(span.start, span.end);
        let inner = 0;
        for (const m of Array.from(chunk.matchAll(BARE))) {
            const at = m.index ?? 0;
            if (at > inner) pieces.push({ text: chunk.slice(inner, at), order: null });
            pieces.push({ text: m[0], order: m[0] });
            inner = at + m[0].length;
        }
        if (inner < chunk.length) pieces.push({ text: chunk.slice(inner), order: null });
        last = span.end;
    }
    if (last < text.length) pieces.push({ text: text.slice(last), order: null });
    return pieces;
}
