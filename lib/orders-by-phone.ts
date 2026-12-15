/**
 * Заказы по номеру телефона — один поиск на всю систему.
 *
 * Вопрос «к какому заказу относится этот номер» задают четыре места: строгая
 * автопривязка звонка, окно активного звонка, список оповещений и секретарь
 * Телфина («чей клиент звонит»). До 03.11.2026 каждое спрашивало по-своему, и
 * три из четырёх спрашивали неправильно: искали цифры подстрокой в номере
 * «как записан» — `phone ilike '%3553161%'` в строке `+7(909)355-31-61`.
 * Такого вхождения там нет, и заказ не находился вовсе.
 *
 * Ирина Гордеева 03.11.2026 (доработки №75 и №77): «звонок был, задача в Мой
 * день не ушла», «задача приходит каждый день». По заказу 54013 (СТМ-Сервис)
 * за неделю шесть состоявшихся разговоров, и ни один не привязался к заказу:
 * телефон клиента записан со скобками и дефисами. Плана дня это касается
 * напрямую — задачу закрывает разговор, а разговора система не видела.
 * Таких заказов было 233 из 658 открытых — каждый третий.
 *
 * Ищем по вычисляемым колонкам `orders.phone_tail7` и
 * `additional_phone_tail7` (миграция 20261014_orders_phone_tail.sql): это
 * последние семь цифр номера, они не зависят от того, кто и как записал
 * телефон, и под каждой есть индекс.
 */
import { supabase } from '@/utils/supabase';
import { normalizePhone } from './phone-utils';
import { mergeClientOrders } from '@/lib/sales-rop/missed-calls-rules';

export type OrdersByPhoneOptions = {
    /** Какие колонки нужны: читатель один, а экраны просят разное. */
    columns: string;
    /** Сколько заказов вернуть, свежими вперёд. */
    limit?: number;
    /**
     * По какой колонке «свежие первыми». В заказах их две: `created_at` у
     * наших и `createdAt` у приехавших из ритейла — выбирает вызывающий.
     */
    orderBy?: 'created_at' | 'createdAt';
    /** Удалённые в CRM заказы в ответ не идут; true — вернуть и их. */
    withDeleted?: boolean;
};

/**
 * Последние семь цифр номера — ключ поиска.
 *
 * Семь, а не десять: этого хватает, чтобы различить клиентов, и это переживает
 * «8» против «+7» в начале. Добавочный в хвосте убирает `normalizePhone`.
 * Короткий номер (внутренний добавочный, служебная строка) ключом не бывает —
 * тогда null, и поиск не делается вовсе.
 */
export function phoneTail7(phone: string | null | undefined): string | null {
    const normalized = normalizePhone(phone);
    if (!normalized) return null;
    const digits = normalized.replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-7) : null;
}

/** Условие PostgREST по хвостам: номер мог быть записан как основной или как дополнительный. */
export function phoneTailFilter(tails: string[]): string {
    return tails.flatMap((tail) => [`phone_tail7.eq.${tail}`, `additional_phone_tail7.eq.${tail}`]).join(',');
}

/** Последние десять цифр номера — ключ для «Доп. телефона (2)» и «(3)». */
export function phoneKey10(phone: string | null | undefined): string | null {
    const digits = (normalizePhone(phone) ?? '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : null;
}

/**
 * «Доп. телефон (2)» и «(3)» своих вычисляемых колонок не имеют: их цифры лежат
 * в поисковой строке заказа, под ней триграммный индекс (доработка 110, заказ
 * 900624). Здесь нужны все десять цифр — короткий хвост совпал бы с ИНН.
 */
export function extraPhoneFilter(keys: string[]): string {
    return keys.map((key) => `search_text.ilike.%${key}%`).join(',');
}

/** За сколько дней назад смотрим, к каким заказам привязывали разговоры с номером. */
const CALL_LINK_DAYS = 180;

/**
 * Заказы, к которым уже привязывали разговоры с этих номеров: номер (10 цифр)
 * → id заказов.
 *
 * Номера может не быть ни в одном поле заказа, а звонят именно про него:
 * 9784485735 числился только в старом 51834, но логист дважды говорил с ним по
 * заказу в производстве 54791, и оба разговора к нему привязаны (Матвеева,
 * 15.12.2026). Подсказки ИИ без подтверждения не берём.
 */
export async function orderIdsByPastCalls(keys: string[]): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    const clean = Array.from(new Set(keys.filter((k) => /^\d{10}$/.test(k))));
    if (!clean.length) return out;

    const list = clean.join(',');
    const { data: calls, error } = await supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, from_number_normalized, to_number_normalized')
        .or(`from_number_normalized.in.(${list}),to_number_normalized.in.(${list})`)
        .gte('started_at', new Date(Date.now() - CALL_LINK_DAYS * 864e5).toISOString())
        .order('started_at', { ascending: false })
        .limit(200);
    if (error) throw new Error(`звонки по номеру не загрузились: ${error.message}`);

    const keyByCall = new Map<string, string>();
    for (const c of (calls ?? []) as any[]) {
        const key = clean.find((k) => k === c.from_number_normalized || k === c.to_number_normalized);
        if (key && c.telphin_call_id) keyByCall.set(String(c.telphin_call_id).toUpperCase(), key);
    }
    if (!keyByCall.size) return out;

    // Один и тот же звонок записан то заглавными, то строчными.
    const ids = Array.from(keyByCall.keys()).flatMap((id) => [id, id.toLowerCase()]);
    const { data: links, error: linkError } = await supabase
        .from('call_order_matches')
        .select('telphin_call_id, retailcrm_order_id')
        .in('telphin_call_id', ids)
        .neq('match_type', 'ai_suggested');
    if (linkError) throw new Error(`привязки звонков не загрузились: ${linkError.message}`);

    for (const l of (links ?? []) as any[]) {
        const key = keyByCall.get(String(l.telphin_call_id).toUpperCase());
        const orderId = Number(l.retailcrm_order_id);
        if (!key || !orderId) continue;
        const own = out.get(key) ?? [];
        if (!own.includes(orderId)) out.set(key, [...own, orderId]);
    }
    return out;
}

/** Заказы сразу по нескольким номерам: страница оповещений спрашивает про сорок звонков разом. */
export async function findOrdersByPhones(
    phones: Array<string | null | undefined>,
    opts: OrdersByPhoneOptions,
): Promise<any[]> {
    const tails = Array.from(new Set(phones.map(phoneTail7).filter((t): t is string => Boolean(t))));
    if (!tails.length) return [];
    const keys = Array.from(new Set(phones.map(phoneKey10).filter((t): t is string => Boolean(t))));

    let query = supabase
        .from('orders')
        .select(opts.columns)
        .or([phoneTailFilter(tails), extraPhoneFilter(keys)].join(','))
        .order(opts.orderBy ?? 'created_at', { ascending: false })
        .limit(opts.limit ?? 10);

    if (!opts.withDeleted) query = query.is('crm_deleted_at', null);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return (data ?? []) as any[];
}

/** Заказы по одному номеру, свежими вперёд. */
export async function findOrdersByPhone(
    phone: string | null | undefined,
    opts: OrdersByPhoneOptions,
): Promise<any[]> {
    return findOrdersByPhones([phone], opts);
}

/**
 * Все заказы клиента, который звонит с этого номера: заказы, где номер записан,
 * плюс остальные заказы тех же клиентов (живой заказ мог быть заведён с другим
 * телефоном) и заказы, к которым уже привязывали разговоры с этого номера
 * (`orderIdsByPastCalls`). Без повторов, свежими вперёд. В `columns` должны быть `id`,
 * `created_at` и `customer_id`.
 *
 * Общий для пропущенных (`lib/sales-rop/missed-calls.ts`) и секретаря Телфина
 * (`lib/secretary/core.ts`): оба решают, не про рекламацию ли или заказ в
 * производстве звонок. Матвеева, 14.12.2026: номер был основным только у
 * отменённого заказа, а звонили про заказ в производстве.
 */
export async function findClientOrdersByPhone(phone: string | null | undefined, columns: string): Promise<any[]> {
    const key = phoneKey10(phone);
    const [written, linked] = await Promise.all([
        findOrdersByPhone(phone, { columns, limit: 20 }),
        key ? orderIdsByPastCalls([key]) : Promise.resolve(new Map<string, number[]>()),
    ]);
    const linkedIds = (key ? linked.get(key) : null) ?? [];
    let byCalls: any[] = [];
    if (linkedIds.length) {
        const { data, error } = await supabase.from('orders').select(columns).in('id', linkedIds).is('crm_deleted_at', null);
        if (error) throw new Error(`заказы по разговорам не загрузились: ${error.message}`);
        byCalls = (data ?? []) as any[];
    }
    const byPhone = mergeClientOrders(written, byCalls);
    const customerIds = Array.from(new Set(byPhone.map((o: any) => o.customer_id).filter((v: unknown) => v != null)));
    if (!customerIds.length) return byPhone;
    const { data, error } = await supabase
        .from('orders')
        .select(columns)
        .in('customer_id', customerIds)
        .is('crm_deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(50);
    if (error) throw new Error(`заказы клиента не загрузились: ${error.message}`);
    return mergeClientOrders(byPhone, (data ?? []) as any[]);
}
