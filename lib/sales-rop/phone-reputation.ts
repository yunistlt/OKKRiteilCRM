/**
 * Репутация номера по поиску Яндекса — как менеджеры пробивали пропущенные
 * номера руками (владелец 14.12.2026).
 *
 *   номер → Yandex Search API (одна выдача) → ИИ читает сниппеты →
 *   «спам» / «похоже на клиента» / «не понять».
 *
 * Итог кэшируется событием `phone_reputation` в журнале «Моего дня» на
 * REPUTATION_TTL_DAYS: повторный пропущенный с того же номера поиск не
 * повторяет. Без ключа Яндекса, без OpenAI или без промпта проверка молча
 * не делается — задача ставится, как раньше.
 *
 * Ключи: YANDEX_SEARCH_API_KEY (API-ключ сервисного аккаунта с ролью
 * search-api.webSearch.user), YANDEX_CLOUD_FOLDER_ID (каталог Yandex Cloud).
 */
import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import {
    docsForAi,
    isFresh,
    parseReputation,
    parseSearchXml,
    searchQueryFor,
    searchXmlError,
    type Reputation,
    type SearchDoc,
} from '@/lib/sales-rop/phone-reputation-rules';

export const PHONE_REPUTATION_PROMPT_KEY = 'missed_call_phone_reputation';
const EV_REPUTATION = 'phone_reputation';
const SEARCH_URL = 'https://searchapi.api.cloud.yandex.net/v2/web/search';
const SEARCH_TIMEOUT_MS = 15_000;

export function isPhoneReputationConfigured(): boolean {
    return Boolean(process.env.YANDEX_SEARCH_API_KEY?.trim() && process.env.YANDEX_CLOUD_FOLDER_ID?.trim() && isOpenAIConfigured());
}

/** Выдача Яндекса по запросу: первая страница, 10 документов. */
export async function yandexSearch(queryText: string): Promise<SearchDoc[]> {
    const res = await fetch(SEARCH_URL, {
        method: 'POST',
        headers: {
            Authorization: `Api-Key ${process.env.YANDEX_SEARCH_API_KEY?.trim()}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            query: { searchType: 'SEARCH_TYPE_RU', queryText },
            folderId: process.env.YANDEX_CLOUD_FOLDER_ID?.trim(),
            responseFormat: 'FORMAT_XML',
            groupSpec: { groupMode: 'GROUP_MODE_FLAT', groupsOnPage: '10', docsInGroup: '1' },
            maxPassages: '3',
            region: '225',
            l10n: 'LOCALIZATION_RU',
        }),
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`поиск Яндекса ответил ${res.status}: ${body.slice(0, 300)}`);
    const raw = (JSON.parse(body) as { rawData?: string }).rawData;
    if (!raw) throw new Error('поиск Яндекса вернул пустой ответ');
    const xml = Buffer.from(raw, 'base64').toString('utf8');
    const error = searchXmlError(xml);
    if (error) throw new Error(`поиск Яндекса: ${error}`);
    return parseSearchXml(xml);
}

export async function classifyDocs(phoneKey: string, docs: SearchDoc[]): Promise<Reputation & { model: string }> {
    const { data: prompt } = await supabase
        .from('ai_prompts')
        .select('system_prompt, model, temperature, max_tokens')
        .eq('key', PHONE_REPUTATION_PROMPT_KEY)
        .eq('is_active', true)
        .maybeSingle();
    if (!prompt?.system_prompt) throw new Error(`Нет активного промпта ${PHONE_REPUTATION_PROMPT_KEY}`);
    const openai = getOpenAIClient();
    const completion = await openai.chat.completions.create({
        model: prompt.model || 'gpt-4o-mini',
        temperature: Number(prompt.temperature ?? 0),
        max_tokens: Number(prompt.max_tokens ?? 300),
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: prompt.system_prompt },
            { role: 'user', content: `Номер: +7${phoneKey}\n\nВыдача поиска:\n${docsForAi(docs)}` },
        ],
    });
    await recordAiUsage({
        agentId: AiAgent.SALES_ANALYST,
        model: completion.model,
        usage: completion.usage,
        purpose: 'missed_call_phone_reputation',
    }).catch(() => null);
    return { ...parseReputation(completion.choices[0]?.message?.content ?? '', docs), model: completion.model };
}

/** Последняя проверка номера из журнала, если ещё свежая. */
async function cached(phoneKey: string, now: Date): Promise<Reputation | null> {
    const { data } = await supabase
        .from('sales_rop_now_event')
        .select('payload, created_at')
        .eq('kind', EV_REPUTATION)
        .eq('payload->>phone_key', phoneKey)
        .order('created_at', { ascending: false })
        .limit(1);
    const row = ((data ?? []) as any[])[0];
    if (!row || !isFresh(String(row.created_at), now)) return null;
    const p = row.payload ?? {};
    return { verdict: p.verdict ?? 'unknown', category: p.category ?? '', reason: p.reason ?? '', sources: p.sources ?? [] };
}

/**
 * Репутация номера: из журнала или свежей проверкой. null — проверка не
 * настроена или не удалась; тогда решаем, как без неё.
 */
export async function phoneReputation(phoneKey: string, now = new Date(), opts: { write?: boolean } = {}): Promise<Reputation | null> {
    if (!isPhoneReputationConfigured()) return null;
    const hit = await cached(phoneKey, now);
    if (hit) return hit;
    try {
        const query = searchQueryFor(phoneKey);
        const docs = await yandexSearch(query);
        const r: Reputation & { model?: string } = docs.length
            ? await classifyDocs(phoneKey, docs)
            : { verdict: 'unknown', category: '', reason: 'Поиск ничего не нашёл', sources: [] };
        if (opts.write !== false) {
            await supabase.from('sales_rop_now_event').insert({
                manager_id: 0,
                plan_date: new Date(now.getTime() + 3 * 3600e3).toISOString().slice(0, 10),
                order_id: null,
                kind: EV_REPUTATION,
                payload: { phone_key: phoneKey, query, docs: docs.length, ...r },
                created_by: 'missed-calls',
            });
        }
        return r;
    } catch (e: any) {
        console.warn('[phone-reputation] проверка не удалась:', e?.message);
        return null;
    }
}
