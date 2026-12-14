/**
 * Репутация номера по поиску Яндекса: чистые функции без базы и сети.
 *
 * Зачем (владелец 14.12.2026): менеджеры пробивали пропущенные номера в
 * поисковике и находили «предложение финансовых услуг» — три из восьми
 * заявок по пропущенным в первый день ушли в «Спам-заявку». Теперь номер
 * проверяется до того, как задача «перезвонить» встанет в «Мой день».
 */

export type SearchDoc = { url: string; title: string; text: string };

export type ReputationVerdict = 'spam' | 'client' | 'unknown';

export type Reputation = {
    verdict: ReputationVerdict;
    /** Кто звонит по выдаче: «финансовые услуги», «опрос», «коллекторы»… */
    category: string;
    /** Почему так решили — для человека, по-русски. */
    reason: string;
    /** Страницы выдачи, на которые опирается вердикт. */
    sources: Array<{ url: string; title: string }>;
};

/** Вердикт «спам» засчитывается только с этой уверенностью и выше. */
export const MIN_SPAM_CONFIDENCE = 0.7;

/** Сколько дней доверять прошлой проверке номера. */
export const REPUTATION_TTL_DAYS = 30;

/** Запрос в поиск: номер в формате, в котором его пишут сайты-определители. */
export function searchQueryFor(phoneKey: string): string {
    return `8${phoneKey}`;
}

const decode = (s: string): string =>
    s
        .replace(/<[^>]+>/g, '')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim();

const tag = (xml: string, name: string): string | null => {
    const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
    return m ? m[1] : null;
};

/**
 * Выдача Яндекса (XML Search API) → документы. Подсветка <hlword> снимается,
 * сниппет — заголовок страницы, passages и headline.
 */
export function parseSearchXml(xml: string): SearchDoc[] {
    const out: SearchDoc[] = [];
    for (const m of Array.from(xml.matchAll(/<doc(?:\s[^>]*)?>([\s\S]*?)<\/doc>/g))) {
        const doc = m[1];
        const url = decode(tag(doc, 'url') ?? '');
        if (!url) continue;
        const passages = Array.from(doc.matchAll(/<passage(?:\s[^>]*)?>([\s\S]*?)<\/passage>/g)).map((p) => decode(p[1]));
        const headline = decode(tag(doc, 'headline') ?? '');
        out.push({
            url,
            title: decode(tag(doc, 'title') ?? ''),
            text: [headline, ...passages].filter(Boolean).join(' … '),
        });
    }
    return out;
}

/** Ошибка в ответе поиска: «ничего не нашлось» — не ошибка, а пустая выдача. */
export function searchXmlError(xml: string): string | null {
    const m = xml.match(/<error[^>]*code="(\d+)"[^>]*>([\s\S]*?)<\/error>/);
    if (!m) return null;
    if (m[1] === '15') return null;
    return `${m[1]}: ${decode(m[2])}`;
}

/** Выдача — текстом для модели: номер, адрес, заголовок, сниппет. */
export function docsForAi(docs: SearchDoc[], limit = 10): string {
    return docs
        .slice(0, limit)
        .map((d, i) => `${i + 1}. ${d.title}\n${d.url}\n${d.text.slice(0, 600)}`)
        .join('\n\n');
}

/**
 * Ответ модели → вердикт. Спам — только уверенный и со ссылками на выдачу:
 * без источника решение не проверить, а пропущенная заявка стоит дороже
 * лишнего звонка.
 */
export function parseReputation(raw: string, docs: SearchDoc[]): Reputation {
    let parsed: any = {};
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { verdict: 'unknown', category: '', reason: 'Ответ модели не разобрать', sources: [] };
    }
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const nums: number[] = Array.isArray(parsed.sources) ? parsed.sources.map(Number).filter((n: number) => Number.isInteger(n)) : [];
    const sources = Array.from(new Set(nums))
        .map((n) => docs[n - 1])
        .filter((d): d is SearchDoc => Boolean(d))
        .map((d) => ({ url: d.url, title: d.title }));
    const confidence = Number(parsed.confidence ?? 0);
    const said = text(parsed.verdict);
    let verdict: ReputationVerdict = said === 'spam' || said === 'client' ? said : 'unknown';
    if (verdict === 'spam' && (confidence < MIN_SPAM_CONFIDENCE || !sources.length)) verdict = 'unknown';
    return { verdict, category: text(parsed.category), reason: text(parsed.reason), sources };
}

/** Причина отсева для журнала и отчёта: что нашли и где. */
export function spamSkipReason(r: Reputation): string {
    const what = r.category ? `${r.category}` : 'спам';
    const where = r.sources.length ? ` (${r.sources.map((s) => hostOf(s.url)).join(', ')})` : '';
    return `Спам по поиску Яндекса: ${what}${where}`;
}

export function hostOf(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch {
        return url;
    }
}

/** Прошлая проверка ещё годна. */
export function isFresh(checkedAt: string, now: Date, ttlDays = REPUTATION_TTL_DAYS): boolean {
    const t = Date.parse(checkedAt);
    return Number.isFinite(t) && now.getTime() - t < ttlDays * 864e5;
}
