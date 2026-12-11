// Годовая выручка компании по бухотчётности ФНС (ресурс БФО, bo.nalog.gov.ru).
//
// Зачем: в «Развитие клиентов» берём тех, кому считали, но они не купили, —
// только если это крупная компания (правило владельца 11.12.2026: «ИП Пупкин с
// выручкой 1 млн — в топку, Газпром — берём»). Dadata на бесплатном тарифе
// выручку не отдаёт, ФНС отдаёт бесплатно и без ключа.
//
// Один запрос на ИНН: поиск сразу возвращает выручку из последней сданной
// отчётности (строка 2110). ФНС пишет её в тысячах рублей — переводим в рубли.
//
// ИП бухотчётность не сдают: для них ответа нет, это «выручка неизвестна».

const ENDPOINT = 'https://bo.nalog.gov.ru/advanced-search/organizations/search';

export type FnsRevenue = {
    /** Выручка за год, ₽. null — отчётности нет. */
    revenue: number | null;
    /** За какой год отчётность. */
    year: number | null;
};

/**
 * Выручка по ИНН.
 *
 * Возвращает `{ revenue: null }`, если компании или отчётности в ФНС нет.
 * Бросает ошибку, если сам ресурс не ответил: тогда клиента не помечаем
 * проверенным и спросим в следующий раз.
 */
export async function revenueByInn(inn: string): Promise<FnsRevenue> {
    const url = `${ENDPOINT}?query=${encodeURIComponent(inn)}&page=0`;
    const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15_000),
        cache: 'no-store',
    });
    if (!res.ok) throw new Error(`ФНС БФО ответил ${res.status}`);
    const body = (await res.json().catch(() => null)) as any;
    if (!body || !Array.isArray(body.content)) throw new Error('ФНС БФО вернул не то, что ждали');
    return parseRevenue(body, inn);
}

/** Разбор ответа поиска. Отдельно — чтобы проверять без сети. */
export function parseRevenue(body: any, inn: string): FnsRevenue {
    const rows = Array.isArray(body?.content) ? body.content : [];
    // ИНН в ответе обёрнут подсветкой: <strong>7736050003</strong>.
    const own = rows.find((r: any) => String(r?.inn ?? '').replace(/<[^>]+>/g, '').trim() === inn);
    const bfo = own?.bfo;
    const gain = Number(bfo?.gainSum);
    if (!bfo || !Number.isFinite(gain) || bfo.gainSum === null) return { revenue: null, year: null };
    const year = Number(bfo.period);
    return { revenue: gain * 1000, year: Number.isFinite(year) ? year : null };
}
