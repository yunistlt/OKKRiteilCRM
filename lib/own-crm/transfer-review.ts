/**
 * Семён решает, переводить ли заказ другому менеджеру.
 *
 * Решение владельца 11.12.2026: менеджеры больше не переводят заказы сами.
 * Они пишут обоснование, Семён сверяет его с базой и переводит только если
 * оно подтверждается фактами. До этого (с 05.10.2026) менеджеры переводили
 * сами с любой причиной, и по журналу было видно, что «по очереди» и
 * «постоянный» пишутся без проверки.
 *
 * Принимаются ровно три причины — их назвал владелец:
 *   1. постоянный клиент того, кому переводят — у клиента есть прошлые заказы
 *      у этого менеджера или карточка клиента закреплена за ним;
 *   2. дубль / дело по другому заказу — названный заказ существует, его ведёт
 *      тот, кому переводят, и это тот же клиент;
 *   3. та, кому переводят, уже работала с клиентом — есть её разговоры с ним
 *      или её прошлые заказы этого клиента.
 * «По очереди» не принимается: очереди в базе нет, проверить нечем.
 *
 * Тот же клиент — по номеру карточки (с карточками того же юрлица), ИНН,
 * почте или хвосту телефона. Все четыре поиска идут по индексам `orders`.
 *
 * ИИ здесь только понимает, на какую из трёх причин сослалась менеджер (пишут
 * как попало: «потсоянный», «Жени пост клиент»). Решение принимают факты из
 * базы, не модель. Без ключа OpenAI причину разбираем по словам.
 */
import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { recordAiUsage, AiAgent } from '@/lib/ai-usage';
import { relatedClients } from './clients';
import { clientCalls } from './client-activity';
import { resolveOrderRef } from './order-ref';

/** Кто переводит заказ сам, без Семёна (решение владельца 11.12.2026). */
export const DIRECT_TRANSFER_ROLES = ['admin', 'rop'] as const;

export type TransferClaim = 'permanent_client' | 'order_ref' | 'first_contact';

export type TransferReview = {
    accepted: boolean;
    /** Ответ человеку, по-русски. */
    answer: string;
    claimed: TransferClaim[];
    evidence: Record<string, unknown>;
};

type OrderRow = {
    id: number;
    order_id: number | null;
    number: string | null;
    manager_id: number | null;
    email: string | null;
    phone_tail7: string | null;
    inn: string | null;
    cust: string | null;
    created_at: string | null;
};

const ORDER_FIELDS = 'id, order_id, number, manager_id, email, phone_tail7, created_at, inn:contragent->>INN, cust:customer->>id';

const RULES_TEXT = 'Перевожу, когда в базе видно одно из трёх: клиент раньше покупал у того, кому переводите; '
    + 'заказ — дубль или продолжение другого заказа этого клиента у него (напишите номер); '
    + 'он уже разговаривал с этим клиентом. «По очереди» не принимаю — очереди в базе нет.';

// --- Что за причину написали -----------------------------------------------

/** Номера заказов из текста: «дубль 50519», «по отгруженному 54820». */
export function orderNumbersIn(text: string): string[] {
    return Array.from(new Set(String(text ?? '').match(/\d{4,9}/g) ?? []));
}

/**
 * Разбор по словам — запасной путь без ИИ. Кириллица: без \b и \w, только
 * подстроки по нижнему регистру.
 */
export function claimsByWords(text: string): { claimed: TransferClaim[]; queue: boolean } {
    const t = String(text ?? '').toLowerCase();
    const claimed = new Set<TransferClaim>();

    if (/пост|потсоян|мой клиент|наш клиент|клиент (жени|лены|ирины|евгении|елены)/.test(t)) {
        claimed.add('permanent_client');
    }
    if (orderNumbersIn(t).length || /дубл|рекламац|упд|по заказу|по отгруж|по счёту|по счету/.test(t)) {
        claimed.add('order_ref');
    }
    if (/работал|первая|первой|первый|звонил|общал|разговарива|вела |вёл |переписыва/.test(t)) {
        claimed.add('first_contact');
    }

    return { claimed: Array.from(claimed), queue: /очеред/.test(t) };
}

async function claimsByAi(text: string): Promise<TransferClaim[] | null> {
    if (!isOpenAIConfigured()) return null;
    try {
        const completion = await getOpenAIClient().chat.completions.create({
            model: 'gpt-4o-mini',
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
                {
                    role: 'system',
                    content: 'Менеджер отдела продаж объясняет, почему заказ надо перевести другому менеджеру. '
                        + 'Определи, на какие причины он ссылается. Коды: '
                        + '"permanent_client" — постоянный клиент того, кому переводят; '
                        + '"order_ref" — дубль или продолжение другого заказа (рекламация, документы по отгруженному); '
                        + '"first_contact" — тот, кому переводят, уже работал или говорил с этим клиентом. '
                        + 'Очередь/очерёдность — не причина, её не включай. '
                        + 'Ответ JSON: {"claimed": [коды]}. Ничего не выдумывай: только то, что написано.',
                },
                { role: 'user', content: text.slice(0, 1000) },
            ],
        });
        await recordAiUsage({ agentId: AiAgent.SEMEN, model: completion.model, usage: completion.usage as any, purpose: 'order_transfer_review' });
        const parsed = JSON.parse(completion.choices[0]?.message?.content || '{}');
        const allowed: TransferClaim[] = ['permanent_client', 'order_ref', 'first_contact'];
        return (Array.isArray(parsed.claimed) ? parsed.claimed : []).filter((c: any) => allowed.includes(c));
    } catch (e: any) {
        console.error('[перевод заказа] ИИ не разобрал причину:', e?.message);
        return null;
    }
}

// --- Кто клиент и что о нём есть в базе -----------------------------------

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Все заказы того же клиента: по карточкам юрлица, ИНН, почте и телефону. */
async function clientOrders(order: OrderRow): Promise<{ orders: OrderRow[]; customerIds: string[] }> {
    const customerIds = new Set<string>();
    if (order.cust) {
        customerIds.add(String(order.cust));
        for (const related of await relatedClients(order.cust).catch(() => [])) {
            customerIds.add(related.customerId);
        }
    }

    const ids = Array.from(customerIds);
    const queries = [] as PromiseLike<{ data: any[] | null }>[];
    if (ids.length) queries.push(supabase.from('orders').select(ORDER_FIELDS).in('customer->>id', ids).limit(100) as any);
    if (order.inn) queries.push(supabase.from('orders').select(ORDER_FIELDS).eq('contragent->>INN', order.inn).limit(100) as any);
    const email = String(order.email ?? '').trim();
    if (email.includes('@')) queries.push(supabase.from('orders').select(ORDER_FIELDS).ilike('email', escapeLike(email)).limit(100) as any);
    const tail = String(order.phone_tail7 ?? '').trim();
    if (tail.length === 7) queries.push(supabase.from('orders').select(ORDER_FIELDS).eq('phone_tail7', tail).limit(100) as any);

    const found = new Map<number, OrderRow>();
    for (const { data } of await Promise.all(queries)) {
        for (const row of (data ?? []) as OrderRow[]) {
            if (Number(row.id) !== Number(order.id)) found.set(Number(row.id), row);
        }
    }
    return { orders: Array.from(found.values()), customerIds: ids };
}

function sameClient(a: OrderRow, b: OrderRow, customerIds: string[]): boolean {
    if (b.cust && customerIds.includes(String(b.cust))) return true;
    if (a.inn && b.inn && a.inn === b.inn) return true;
    if (a.email && b.email && a.email.trim().toLowerCase() === b.email.trim().toLowerCase()) return true;
    const ta = String(a.phone_tail7 ?? '');
    return ta.length === 7 && ta === String(b.phone_tail7 ?? '');
}

function managerName(m: any): string {
    return [m?.first_name, m?.last_name].filter(Boolean).join(' ') || `#${m?.id}`;
}

// --- Решение ----------------------------------------------------------------

export async function reviewTransferRequest(params: {
    orderKey: number | string;
    toManagerId: number;
    reason: string;
}): Promise<TransferReview & { order?: OrderRow }> {
    const reason = String(params.reason ?? '').trim();

    const ref = await resolveOrderRef(params.orderKey);
    if (!ref) return { accepted: false, answer: 'Заказ не найден', claimed: [], evidence: {} };

    const { data: orderData } = await supabase.from('orders').select(ORDER_FIELDS).eq('id', ref.id).maybeSingle();
    const order = orderData as OrderRow | null;
    if (!order) return { accepted: false, answer: 'Заказ не найден', claimed: [], evidence: {} };

    const { data: target } = await supabase
        .from('managers')
        .select('id, first_name, last_name, active')
        .eq('id', params.toManagerId)
        .maybeSingle();
    if (!target) return { accepted: false, answer: 'Такого менеджера нет', claimed: [], evidence: {}, order };
    const targetName = managerName(target);

    const byWords = claimsByWords(reason);
    const byAi = await claimsByAi(reason);
    const claimed = Array.from(new Set([...(byAi ?? []), ...byWords.claimed]));

    if (!claimed.length) {
        const head = byWords.queue
            ? 'Не перевёл: «по очереди» проверить нечем.'
            : 'Не перевёл: не понял, чем подтвердить перевод.';
        return { accepted: false, answer: `${head} ${RULES_TEXT}`, claimed, evidence: { queue: byWords.queue }, order };
    }

    const { orders: history, customerIds } = await clientOrders(order);
    const evidence: Record<string, unknown> = {};
    const confirmed: string[] = [];
    const refused: string[] = [];

    // 1. Постоянный клиент.
    const targetOrders = history
        .filter((o) => Number(o.manager_id) === Number(params.toManagerId))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    let cardOwner = false;
    if (customerIds.length) {
        const { data: cards } = await supabase.from('clients').select('id, manager_id').in('id', customerIds);
        cardOwner = (cards ?? []).some((c: any) => Number(c.manager_id) === Number(params.toManagerId));
    }
    if (claimed.includes('permanent_client')) {
        const numbers = targetOrders.slice(0, 3).map((o) => o.number || o.order_id);
        evidence.permanent_client = { orders: numbers, cardOwner };
        if (numbers.length) confirmed.push(`прошлые заказы клиента у этого менеджера (№ ${numbers.join(', ')})`);
        else if (cardOwner) confirmed.push('карточка клиента закреплена за этим менеджером');
        else refused.push('у клиента нет заказов у этого менеджера, и карточка не за ним');
    }

    // 2. Дубль / дело по другому заказу.
    if (claimed.includes('order_ref')) {
        const numbers = orderNumbersIn(reason).filter((n) => n !== String(order.number));
        const checked: Record<string, string> = {};
        if (!numbers.length) refused.push('не указан номер заказа, дублем которого он является');
        for (const n of numbers.slice(0, 5)) {
            const otherRef = await resolveOrderRef(n);
            if (!otherRef) { checked[n] = 'нет такого заказа'; continue; }
            const { data: otherData } = await supabase.from('orders').select(ORDER_FIELDS).eq('id', otherRef.id).maybeSingle();
            const other = otherData as OrderRow | null;
            if (!other) { checked[n] = 'нет такого заказа'; continue; }
            if (!sameClient(order, other, customerIds)) { checked[n] = 'другой клиент'; continue; }
            if (Number(other.manager_id) !== Number(params.toManagerId)) {
                const { data: m } = await supabase.from('managers').select('id, first_name, last_name').eq('id', other.manager_id).maybeSingle();
                checked[n] = `ведёт ${m ? managerName(m) : 'другой менеджер'}`;
                continue;
            }
            checked[n] = 'подтверждено';
        }
        evidence.order_ref = checked;
        const ok = Object.entries(checked).filter(([, v]) => v === 'подтверждено').map(([k]) => k);
        if (ok.length) confirmed.push(`заказ № ${ok.join(', ')} этого же клиента ведёт этот менеджер`);
        else for (const [n, v] of Object.entries(checked)) refused.push(`заказ № ${n} — ${v}`);
    }

    // 3. Уже работала с клиентом: разговоры или прошлые заказы.
    if (claimed.includes('first_contact')) {
        const lastName = String((target as any).last_name ?? '').trim().toLowerCase();
        let talks = 0;
        if (order.cust && lastName) {
            const calls = await clientCalls(String(order.cust), 50).catch(() => []);
            talks = calls.filter((c) => !c.missed && String(c.managerName ?? '').toLowerCase().includes(lastName)).length;
        }
        evidence.first_contact = { calls: talks, orders: targetOrders.length };
        if (talks) confirmed.push(`этот менеджер уже говорил с клиентом (разговоров: ${talks})`);
        else if (targetOrders.length) confirmed.push(`этот менеджер уже вёл заказ этого клиента (№ ${targetOrders[0].number})`);
        else refused.push('разговоров и заказов этого менеджера с клиентом в базе нет');
    }

    if (confirmed.length) {
        return { accepted: true, answer: `Перевёл, теперь заказ ведёт ${targetName}. Основание: ${confirmed.join('; ')}.`, claimed, evidence, order };
    }
    return {
        accepted: false,
        answer: `Не перевёл: ${refused.join('; ')}. ${RULES_TEXT}`,
        claimed,
        evidence,
        order,
    };
}
