/**
 * Ссылки в ответе Семёна: номер заказа и карточка клиента.
 *
 * Менеджеру из «Моего дня» нужно провалиться в заказ или в карточку
 * контрагента прямо из ответа, а не искать поиском (просьба владельца
 * 11.12.2026). Номера заказов разбирает `splitOrderRefs`; карточку клиента
 * Семён пишет ссылкой `[ООО Ромашка](/clients/123)` — адрес он берёт из
 * `cardLink` в ответе инструмента, сам не сочиняет.
 *
 * Ссылкой делаем только адреса внутри ОКК из белого списка: карточка клиента
 * и карточка заказа. Любой другой адрес в скобках остаётся текстом — модель не
 * должна уметь увести человека куда угодно.
 */
import { splitOrderRefs } from '@/lib/order-refs';

export type ConsultantPiece =
    | { kind: 'text'; text: string }
    | { kind: 'order'; number: string }
    | { kind: 'client'; clientId: string; label: string };

/** Адрес карточки клиента — один на всё: так его строят и инструменты, и экран. */
export function clientCardHref(clientId: string | number): string {
    return `/clients/${clientId}`;
}

// [Название](/clients/123) или [Заказ 54932](/orders?order=54932).
const MD_LINK = /\[([^\]\n]{1,200})\]\((\/clients\/(\d{1,12})|\/orders\?order=([\dА-ЯA-Z]{1,12}))\)/g;

export function splitConsultantText(text: string): ConsultantPiece[] {
    const value = String(text ?? '');
    const pieces: ConsultantPiece[] = [];
    const pushText = (chunk: string) => {
        for (const p of splitOrderRefs(chunk)) {
            pieces.push(p.order ? { kind: 'order', number: p.order } : { kind: 'text', text: p.text });
        }
    };

    let last = 0;
    for (const m of Array.from(value.matchAll(MD_LINK))) {
        const at = m.index ?? 0;
        if (at > last) pushText(value.slice(last, at));
        const label = m[1].trim();
        if (m[3]) pieces.push({ kind: 'client', clientId: m[3], label });
        else {
            // «[заказ 54932](…)» — слово оставляем текстом, номер ссылкой.
            const cut = label.indexOf(m[4]);
            if (cut > 0) pieces.push({ kind: 'text', text: label.slice(0, cut) });
            pieces.push({ kind: 'order', number: m[4] });
            if (cut >= 0 && cut + m[4].length < label.length) pieces.push({ kind: 'text', text: label.slice(cut + m[4].length) });
        }
        last = at + m[0].length;
    }
    if (last < value.length) pushText(value.slice(last));
    // Соседние куски текста склеиваем: на экране это один span.
    const merged: ConsultantPiece[] = [];
    for (const p of pieces) {
        if (p.kind === 'text' && !p.text) continue;
        const prev = merged[merged.length - 1];
        if (p.kind === 'text' && prev?.kind === 'text') prev.text += p.text;
        else merged.push(p);
    }
    return merged;
}
