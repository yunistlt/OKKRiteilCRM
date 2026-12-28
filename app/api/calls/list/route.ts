import { NextResponse } from 'next/server';
import { knownClientPhones, phoneKey } from '@/lib/calls/known-numbers';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { sameSpeakerExtensions } from '@/lib/calls/bot-extensions';
import { buildCallSearchFilter } from '@/lib/calls/search-filter';

export const dynamic = 'force-dynamic';

/**
 * Общий список звонков — для раздела «Звонки».
 *
 * Источник — НАШИ звонки из Телфина (`raw_telphin_calls`). Раньше список
 * строился по `retailcrm_calls`: привязку к заказу делала сама RetailCRM. С
 * 09.10.2026 синхронизация с ней снята (живём в ОКК), и список встал — 12.10
 * менеджеры увидели «Звонков не найдено» за сегодняшний день при живой
 * телефонии.
 *
 * Привязку к заказу берём, в порядке надёжности:
 *  1. наш матчинг `call_order_matches` — он живой и единственный с 09.10.2026;
 *  2. `retailcrm_calls` — ХВОСТ для звонков до отвязки, где привязку успела
 *     посчитать RetailCRM. Новых строк там не появляется, поэтому архив идёт
 *     вторым: пока он стоял первым, у старых звонков наша привязка — в том
 *     числе поставленная человеком руками — не показывалась.
 *
 * Кто говорил — по добавочному из записи звонка. Имя из `retailcrm_calls` для
 * этого не годится: там `manager_name` — владелец ЗАКАЗА, а не тот, кто снял
 * трубку (закон проекта «кто говорил ≠ чей заказ»).
 *
 * Запись разговора и расшифровка лежат в той же строке Телфина.
 */
export async function GET(req: Request) {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(20, parseInt(searchParams.get('pageSize') || '50', 10) || 50));
    // Менеджер — по добавочному; у Василисы их два.
    const manager = (searchParams.get('manager') || '').replace(/\D/g, '');
    const directionParam = searchParams.get('direction') || 'all'; // all | in | out
    const missed = searchParams.get('missed'); // '1' — только без ответа
    const search = (searchParams.get('search') || '').trim();
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    // Длительность в секундах: менеджер ищет разговор, а не гудки.
    const minSec = parseInt(searchParams.get('minSec') || '', 10);
    const maxSec = parseInt(searchParams.get('maxSec') || '', 10);

    let query = supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, direction, from_number, to_number, from_number_normalized, to_number_normalized, started_at, duration_sec, recording_url, transcript, record_uuids, manager_extension')
        /**
         * Порядок — только по времени: по нему есть указатель. По остальным полям
         * пришлось бы перебирать все 65 тысяч звонков, а диск у базы слабый.
         */
        .order('started_at', { ascending: searchParams.get('dir') === 'asc' })
        .order('event_id', { ascending: searchParams.get('dir') === 'asc' })
        // На одну строку больше — так узнаём, есть ли следующая страница, не считая всю таблицу.
        .range((page - 1) * pageSize, page * pageSize);

    if (manager) query = query.in('manager_extension', sameSpeakerExtensions(manager));

    if (directionParam === 'in') query = query.eq('direction', 'incoming');
    if (directionParam === 'out') query = query.eq('direction', 'outgoing');
    // «Без ответа» — разговора не было: нулевая длительность.
    if (missed === '1') query = query.eq('duration_sec', 0);
    if (from) query = query.gte('started_at', `${from}T00:00:00+03:00`);
    if (to) query = query.lte('started_at', `${to}T23:59:59+03:00`);
    if (Number.isFinite(minSec)) query = query.gte('duration_sec', minSec);
    if (Number.isFinite(maxSec)) query = query.lte('duration_sec', maxSec);

    if (search) {
        /**
         * Клиент, телефон, заказ или менеджер — как обещает поле поиска. Чем
         * звонок может быть помечен, собирает lib/calls/search-filter.
         */
        const parts = await buildCallSearchFilter(search);
        if (parts.length) query = query.or(parts.join(','));
    }

    const { data, error } = await query;
    if (error) {
        console.error('[calls] список не прочитался:', error);
        return NextResponse.json({ error: 'Не удалось прочитать звонки' }, { status: 500 });
    }

    const hasMore = (data || []).length > pageSize;
    const rows = ((data || []) as any[]).slice(0, pageSize);

    /** Номер собеседника: у входящего звонит он, у исходящего звоним мы. */
    const partyPhone = (row: any): string =>
        String((row.direction === 'incoming' ? row.from_number : row.to_number) ?? '');

    /**
     * Добавочный сотрудника лежит колонкой: ноги разговора разбираются один
     * раз при приёме звонка. Разбирать их на каждом показе значило тянуть
     * мегабайты — список собирался 7,5 секунды (12.10.2026).
     */
    const extensionOf = (row: any): string => String(row.manager_extension ?? '').trim();

    const callIds = rows.map((row) => String(row.telphin_call_id));
    const uuids = rows.flatMap((row) => (Array.isArray(row.record_uuids) ? row.record_uuids : [])).filter(Boolean);

    /**
     * Что знает про эти звонки RetailCRM. Осознанное чтение архива: таблица не
     * наполняется с 09.10.2026, но у звонков ДО отвязки номер заказа часто
     * знает только она. Для новых звонков эта карта всегда пустая.
     */
    const fromCrm = new Map<string, { orderNumber: string | null; managerName: string | null }>();
    if (uuids.length) {
        const { data: crm } = await supabase
            .from('retailcrm_calls')
            .select('external_id, order_number, manager_name')
            .in('external_id', uuids);

        const byUuid = new Map(((crm ?? []) as any[]).map((r) => [String(r.external_id), r]));
        for (const row of rows) {
            for (const uuid of (row.record_uuids ?? [])) {
                const hit = byUuid.get(String(uuid));
                if (hit) {
                    fromCrm.set(String(row.telphin_call_id), {
                        orderNumber: hit.order_number ? String(hit.order_number) : null,
                        managerName: hit.manager_name ?? null,
                    });
                    break;
                }
            }
        }
    }

    /** Наши привязки: подтверждённые — это заказ звонка, «подсказка» — только подсказка. */
    const matched = new Map<string, { orderId: number; number: string }>();
    const suggested = new Map<string, { orderId: number; number: string }>();
    if (callIds.length) {
        const { data: links } = await supabase
            .from('call_order_matches')
            .select('telphin_call_id, retailcrm_order_id, match_type')
            .in('telphin_call_id', callIds);

        const linkRows = (links ?? []) as any[];
        if (linkRows.length) {
            const { data: orderRows } = await supabase
                .from('orders')
                .select('id, number')
                .in('id', Array.from(new Set(linkRows.map((l) => l.retailcrm_order_id))));

            const numbers = new Map(((orderRows ?? []) as any[]).map((o) => [Number(o.id), String(o.number)]));
            for (const link of linkRows) {
                const number = numbers.get(Number(link.retailcrm_order_id));
                if (!number) continue;
                const target = String(link.match_type) === 'ai_suggested' ? suggested : matched;
                target.set(String(link.telphin_call_id), { orderId: Number(link.retailcrm_order_id), number });
            }
        }
    }

    /** Кто говорил: по добавочному из записи звонка. */
    const byExtension = new Map<string, string>();
    const { data: managerRows } = await supabase
        .from('managers')
        .select('first_name, last_name, telphin_extension')
        .not('telphin_extension', 'is', null);
    /** Из кого выбирать в отборе «Менеджер»: все, у кого есть добавочный, и Василиса. */
    const managers: Array<{ extension: string; name: string }> = [];
    for (const row of ((managerRows ?? []) as any[])) {
        const extension = String(row.telphin_extension).trim();
        const name = [row.last_name, row.first_name].filter(Boolean).join(' ');
        if (!extension || !name) continue;
        managers.push({ extension, name });
        for (const ext of sameSpeakerExtensions(extension)) byExtension.set(ext, name);
    }
    managers.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

    /**
     * Можно ли звонить по номеру из реестра. Звоним ТОЛЬКО на номера из
     * карточек клиентов (решение владельца 08.10.2026): в реестре полно
     * автоответчиков, переадресаций и чужих номеров.
     */
    const known = await knownClientPhones(rows.map(partyPhone)).catch(() => new Map());

    return NextResponse.json({
        hasMore,
        managers,
        calls: rows.map((row) => {
            const id = String(row.telphin_call_id);
            const phone = partyPhone(row);
            const crm = fromCrm.get(id);
            const ourOrder = matched.get(id);

            return {
                id,
                date: row.started_at,
                direction: row.direction === 'incoming' ? 'Входящий' : 'Исходящий',
                phone,
                // Говоривший — по добавочному записи; имя из архива только
                // там, где добавочного нет (старые звонки без него).
                managerName: byExtension.get(extensionOf(row)) ?? crm?.managerName ?? null,
                // Наша привязка главная, архив — хвост.
                orderNumber: ourOrder?.number ?? crm?.orderNumber ?? null,
                missed: Number(row.duration_sec ?? 0) === 0,
                durationSec: row.duration_sec ?? 0,
                recordingUrl: row.recording_url ?? null,
                hasTranscript: !!row.transcript,
                transcript: row.transcript ?? null,
                callId: id,
                suggestedOrder: suggested.get(id) ?? null,
                // Номер есть в карточке клиента — значит, кнопка «позвонить»
                // и ссылка на саму карточку.
                knownClientId: known.get(phoneKey(phone) ?? '')?.clientId ?? null,
                clientName: known.get(phoneKey(phone) ?? '')?.name ?? null,
                knownPhone: known.has(phoneKey(phone) ?? ''),
            };
        }),
    });
}
