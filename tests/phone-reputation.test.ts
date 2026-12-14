import { describe, expect, it } from 'vitest';
import {
    isFresh,
    parseReputation,
    parseSearchXml,
    searchQueryFor,
    searchXmlError,
    spamSkipReason,
} from '@/lib/sales-rop/phone-reputation-rules';

const XML = `<?xml version="1.0" encoding="utf-8"?><yandexsearch version="1.0"><response><results><grouping><group><doc id="1">
<url>https://www.neberitrubku.ru/nomer-telefona/89819807441</url><title>8 (981) 980-74-41 — <hlword>кто звонил</hlword></title>
<headline>Отзывы о номере</headline><passages><passage>Предлагают &quot;финансовые услуги&quot;, кредит</passage></passages></doc></group>
<group><doc id="2"><url>https://zvonili.com/phone/89819807441</url><title>Номер 89819807441</title><passages><passage>Робот, опрос</passage></passages></doc></group>
</grouping></results></response></yandexsearch>`;

describe('выдача Яндекса', () => {
    it('документы со сниппетами, подсветка и сущности сняты', () => {
        const docs = parseSearchXml(XML);
        expect(docs).toHaveLength(2);
        expect(docs[0].title).toBe('8 (981) 980-74-41 — кто звонил');
        expect(docs[0].text).toContain('"финансовые услуги"');
        expect(docs[1].url).toBe('https://zvonili.com/phone/89819807441');
    });
    it('«ничего не нашлось» — не ошибка, остальное — ошибка', () => {
        expect(searchXmlError('<error code="15">Sorry, there are no results</error>')).toBeNull();
        expect(searchXmlError('<error code="32">Limit exceeded</error>')).toMatch(/32/);
    });
    it('запрос — номер с восьмёркой', () => {
        expect(searchQueryFor('9819807441')).toBe('89819807441');
    });
});

describe('вердикт модели', () => {
    const docs = parseSearchXml(XML);
    it('уверенный спам со ссылками — спам (№900915)', () => {
        const r = parseReputation(JSON.stringify({ verdict: 'spam', category: 'финансовые услуги', confidence: 0.9, reason: 'отзывы', sources: [1, 2] }), docs);
        expect(r.verdict).toBe('spam');
        expect(spamSkipReason(r)).toBe('Спам по поиску Яндекса: финансовые услуги (neberitrubku.ru, zvonili.com)');
    });
    it('спам без источника или неуверенный — не спам', () => {
        expect(parseReputation(JSON.stringify({ verdict: 'spam', confidence: 0.9, sources: [] }), docs).verdict).toBe('unknown');
        expect(parseReputation(JSON.stringify({ verdict: 'spam', confidence: 0.5, sources: [1] }), docs).verdict).toBe('unknown');
        expect(parseReputation(JSON.stringify({ verdict: 'spam', confidence: 0.9, sources: [7] }), docs).verdict).toBe('unknown');
    });
    it('битый ответ — не спам', () => {
        expect(parseReputation('не json', docs).verdict).toBe('unknown');
    });
});

describe('кэш проверки', () => {
    const now = new Date('2026-12-14T12:00:00Z');
    it('30 дней свежая, дальше нет', () => {
        expect(isFresh('2026-11-20T12:00:00Z', now)).toBe(true);
        expect(isFresh('2026-11-10T12:00:00Z', now)).toBe(false);
    });
});
