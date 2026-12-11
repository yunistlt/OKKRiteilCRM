/**
 * Поиск карточки клиента для Семёна — по похожести, а не буква в букву.
 *
 * Андрей 11.12.2026: «какие были заказы у АО " ИТЕКО Ресурс"» — Семён ответил
 * таймаутом. Поиск шёл `ilike` по JSON заказа (медленно) и требовал точного
 * написания: кавычки «», лишний пробел или «АО» — и клиент не находился.
 *
 * Сравнение делает база — функция `consultant_find_clients`
 * (migrations/20261211_consultant_find_clients.sql): без формы собственности,
 * кавычек и знаков, ё = е; все слова нашлись — точное попадание, иначе
 * похожие названия (опечатка, другое написание); 10/12 цифр — ИНН.
 */
import { supabase } from '@/utils/supabase';

export type FoundClientCard = {
    id: number;
    companyName: string | null;
    contactName: string | null;
    inn: string | null;
    mergedInto: number | null;
    score: number;
    match: 'inn' | 'exact' | 'similar';
};

export type ClientSearchResult =
    | { ok: true; cards: FoundClientCard[]; similarOnly: boolean; otherVariants: FoundClientCard[] }
    | { ok: false; reason: string };

/**
 * Похожие названия с близкой оценкой считаем одним ответом: «ИТЕКО Ресурс»
 * в двух карточках (дубль) — 0,67 у обеих, а «ООО Ресурс» — 0,58, это уже
 * другой клиент и в заказы не идёт, только в «может, вы про».
 */
const SIMILAR_SCORE_GAP = 0.05;

export async function findClientCards(query: string, maxRows = 10): Promise<ClientSearchResult> {
    const text = String(query ?? '').trim();
    if (!text) return { ok: false, reason: 'Не указано, какого клиента искать.' };

    const { data, error } = await supabase.rpc('consultant_find_clients', { q: text, max_rows: maxRows });
    if (error) return { ok: false, reason: `Поиск клиента не сработал: ${error.message}` };

    const all: FoundClientCard[] = ((data ?? []) as any[]).map((row) => ({
        id: Number(row.id),
        companyName: row.company_name ?? null,
        contactName: row.contact_name ?? null,
        inn: row.inn ?? null,
        mergedInto: row.merged_into != null ? Number(row.merged_into) : null,
        score: Number(row.score ?? 0),
        match: row.match,
    }));

    if (all.length === 0) return { ok: true, cards: [], similarOnly: false, otherVariants: [] };

    const similarOnly = all.every((card) => card.match === 'similar');
    if (!similarOnly) return { ok: true, cards: all, similarOnly: false, otherVariants: [] };

    const top = all[0].score;
    return {
        ok: true,
        cards: all.filter((card) => card.score >= top - SIMILAR_SCORE_GAP),
        similarOnly: true,
        otherVariants: all.filter((card) => card.score < top - SIMILAR_SCORE_GAP).slice(0, 5),
    };
}

/** Номера карточек для выборки заказов: найденные и те, в которые их слили. */
export function cardIdsForOrders(cards: FoundClientCard[]): number[] {
    const ids = new Set<number>();
    for (const card of cards) {
        ids.add(card.id);
        if (card.mergedInto) ids.add(card.mergedInto);
    }
    return Array.from(ids);
}

export function cardLabel(card: FoundClientCard): string {
    const name = card.companyName || card.contactName || `карточка ${card.id}`;
    return card.inn ? `${name} (ИНН ${card.inn})` : name;
}
