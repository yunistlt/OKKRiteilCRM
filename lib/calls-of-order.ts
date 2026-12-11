import { supabase } from '@/utils/supabase';
import { whereCallId } from '@/lib/call-order-link';

/**
 * Звонки по заказу — одно место на весь проект.
 *
 * Источник — НАШИ звонки Телфина, связь с заказом живёт представлением
 * `call_order_link` в базе. Что главнее, решено там один раз, и все
 * потребители видят одно и то же.
 *
 * Порядок источников внутри представления: `own` — привязали у нас (набрали из
 * карточки заказа, привязали руками, поймала автопривязка), `crm` — привязка из
 * выгрузки RetailCRM, `match` — старая догадка по номеру телефона.
 *
 * Ветка `crm` — архив: от RetailCRM отвязались 09.10.2026, `retailcrm_calls`
 * не наполняется, новых таких привязок не появляется. Раньше она считалась
 * источником правды, потому что привязку делала сама CRM, а наш матчинг по
 * телефону ошибался примерно в трети случаев (на 22.09.2026 он «нашёл» звонки
 * по 79 заказам там, где CRM знала про 56). Теперь ту же работу делает
 * автопривязка и человек в карточке.
 *
 * Цена ошибки не абстрактная: по этим данным решают, кто работал с клиентом, а
 * кто закрыл заказ молча, — и кому за это платить.
 *
 * Отдельная ловушка, из-за которой этот модуль и появился: в матчинге есть поле
 * `matched_at` — время СОПОСТАВЛЕНИЯ, а не разговора. За тридцать дней у 1499 из
 * 2365 сопоставлений оно расходилось с датой звонка, средний отрыв — 99 часов.
 * Здесь время всегда берётся из самого звонка.
 */

export type OrderCall = {
    /**
     * Идентификатор в Телфине: по нему лежат запись и расшифровка.
     *
     * У звонка из CRM его нет напрямую — связь идёт через идентификатор записи:
     * `retailcrm_calls.external_id` лежит внутри массива
     * `raw_telphin_calls.record_uuids`. Сходится 13 571 звонок из 18 909, и
     * почти все они с расшифровкой.
     */
    telphinCallId: string | null;
    /**
     * Идентификатор записи разговора. Связь звонка с заказом уже разрешена в
     * представлении, поэтому здесь он больше не нужен и остаётся null.
     */
    recordUuid: string | null;
    startedAt: string;
    durationSec: number;
    direction: 'incoming' | 'outgoing';
    managerId: number | null;
    /** Откуда привязка: 'own' — установили в ОКК, 'crm' — из RetailCRM, 'match' — старая догадка по телефону. */
    source: 'own' | 'crm' | 'match';
    /** Чем именно привязали: okk_card / manual / okk_auto / retailcrm / by_phone_*. */
    matchType: string;
    /** Человеческое объяснение привязки — его видно в карточке. */
    explanation: string | null;
    /**
     * Был ли разговор с клиентом.
     *
     * Закон владельца 05.10.2026: «звонок считается состоявшимся, когда был
     * разговор с клиентом. Никаких автодозвонов, никаких автоответчиков».
     * Телфин отдаёт попытку дозвона как отвеченный звонок с длительностью —
     * здесь она отделена от разговора.
     */
    answered: boolean;
};

/**
 * Звонки по заказам за период.
 *
 * По каждому заказу отдаются данные ОДНОГО источника: если CRM знает про этот
 * заказ, берётся она целиком. Смешивать нельзя — один разговор пришёл бы дважды
 * и удвоил бы активность.
 */
export async function callsByOrders(
    orderIds: number[],
    opts: { from?: string; to?: string } = {},
): Promise<Map<number, OrderCall[]>> {
    const result = new Map<number, OrderCall[]>();
    if (orderIds.length === 0) return result;

    // Связь живёт представлением в базе: какой источник главный, решено там
    // один раз, и все потребители видят одно и то же. Раньше эта развилка была
    // здесь, в коде, и повторялась в каждом месте, которое читало звонки.
    const rows: any[] = [];
    for (let i = 0; i < orderIds.length; i += 300) {
        let q = supabase
            .from('call_order_link')
            .select('order_id, telphin_call_id, started_at, duration_sec, direction, manager_id, source, match_type, explanation, answered')
            .in('order_id', orderIds.slice(i, i + 300));
        if (opts.from) q = q.gte('started_at', opts.from);
        if (opts.to) q = q.lte('started_at', opts.to);

        const { data } = await q;
        rows.push(...((data ?? []) as any[]));
    }

    for (const r of rows) {
        const list = result.get(Number(r.order_id)) ?? [];
        list.push({
            telphinCallId: r.telphin_call_id ? String(r.telphin_call_id) : null,
            recordUuid: null,
            startedAt: String(r.started_at),
            durationSec: Number(r.duration_sec ?? 0),
            direction: r.direction === 'incoming' ? 'incoming' : 'outgoing',
            managerId: r.manager_id === null || r.manager_id === undefined ? null : Number(r.manager_id),
            source: r.source === 'own' ? 'own' : r.source === 'crm' ? 'crm' : 'match',
            matchType: String(r.match_type ?? ''),
            explanation: r.explanation ?? null,
            answered: Boolean(r.answered),
        });
        result.set(Number(r.order_id), list);
    }

    return result;
}

/**
 * Какому заказу принадлежит звонок.
 *
 * Обратный ход: расшифровали звонок — надо понять, по какому он заказу, чтобы
 * запустить разбор. Спрашиваем сначала CRM (она знает точно), потом наш
 * матчинг.
 */
export async function orderOfCall(telphinCallId: string): Promise<{ orderId: number; source: 'own' | 'crm' | 'match' } | null> {
    // Развилка «CRM или матчинг» разрешена в представлении, и порядок там же:
    // строка из CRM идёт первой, наша догадка подставляется, только если CRM
    // про этот заказ промолчала.
    const { data } = await whereCallId(supabase
        .from('call_order_link')
        .select('order_id, source'), telphinCallId)
        .limit(5);

    // Порядок по точности, а не по алфавиту: набранный из карточки заказа —
    // самый надёжный, матчинг по телефону — последний.
    const rank = { own: 0, crm: 1, match: 2 } as const;
    const rows = ((data ?? []) as any[])
        .map((r) => ({ orderId: Number(r.order_id), source: (r.source === 'own' ? 'own' : r.source === 'crm' ? 'crm' : 'match') as 'own' | 'crm' | 'match' }))
        .sort((a, b) => rank[a.source] - rank[b.source]);

    return rows[0] ?? null;
}

/** Звонки по одному заказу. */
export async function callsOfOrder(orderId: number, opts: { from?: string; to?: string } = {}): Promise<OrderCall[]> {
    const map = await callsByOrders([orderId], opts);
    return map.get(orderId) ?? [];
}

/**
 * Схлопывание попыток в разговоры.
 *
 * Один звонок через очередь даёт несколько строк: очередь звонит нескольким
 * сразу, и каждая попытка пишется отдельно. Без схлопывания активность выглядит
 * втрое выше, чем была.
 */
export function collapseCalls(calls: OrderCall[]): OrderCall[] {
    const sorted = [...calls].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const out: OrderCall[] = [];
    for (const call of sorted) {
        const prev = out[out.length - 1];
        const gap = prev ? new Date(call.startedAt).getTime() - new Date(prev.startedAt).getTime() : Infinity;
        // Две минуты: попытки дозвона внутри очереди укладываются в это окно,
        // а следующий самостоятельный звонок — уже нет.
        if (prev && gap < 2 * 60_000) {
            // Из попыток разговором была самая длинная.
            if (call.durationSec > prev.durationSec) {
                prev.durationSec = call.durationSec;
                prev.recordUuid = call.recordUuid ?? prev.recordUuid;
                prev.telphinCallId = call.telphinCallId ?? prev.telphinCallId;
            }
            continue;
        }
        out.push({ ...call });
    }
    return out;
}
