import { supabase } from '@/utils/supabase';
import { loadStatusDirectory } from '@/lib/own-crm/status-code';
import { loadClientCards, orderContactFrom } from '@/lib/own-crm/order-contact';
import { phoneKey } from '@/lib/call-binding';
import { clientCardHref } from '@/lib/consultant-links';
import { loadOrderMail } from '@/lib/own-crm/order-mail';
import { loadOrderItems } from '@/lib/own-crm/orders';
import { decodeEntities } from '@/lib/sales-rop/letter-render';

// Досье по одному заказу: всё, что о нём известно.
//
// Без этого инструмента Семён видел только статус и сумму — то есть ровно то,
// что менеджер и так читает на экране, — и писал рекомендации вида «уточните,
// есть ли вопросы по счёту». Между тем в комментарии карточки лежало:
// «проблема в доставке в контейнерах, могут не вовремя забрать, навигация,
// сдача объекта горит». Совет должен опираться на это, а не на сумму.
//
// Комментарий берём из живой CRM: менеджер дописывает его в течение дня, и
// вчерашняя копия здесь бесполезна. Историю и расшифровки — из нашей базы,
// в CRM их нет.

export type OrderDossier = {
    number: string;
    orderId: number;
    status: string;
    amount: number;
    customer: string | null;
    /** Карточка клиента, чтобы человек провалился в неё из ответа Семёна. */
    clientId: number | null;
    clientCardLink: string | null;
    /** Куда писать и кому звонить: без этого письмо не составить. */
    email: string | null;
    phone: string | null;
    createdAt: string;
    nextContactDate: string | null;
    /** Комментарий из карточки — там менеджер ведёт хронику переговоров. */
    managerComment: string;
    /** Комментарий клиента: с чем пришёл, откуда, что просил. */
    customerComment: string;
    /** Состав заказа: что именно клиент берёт и по какой цене. */
    items: DossierItem[];
    /**
     * Переписка по заказу — сами письма, а не отметки «письмо отправлено».
     *
     * Зачем (решение владельца 11.12.2026). Бот-РОП ставит задачу «клиент
     * написал и ответа не получил», а Семён не видел самого письма: на «ответь
     * клиенту по 53121» он не знал, что клиент написал «закуп в 2027», и мог
     * подготовить только пустую отписку.
     */
    mail: DossierMail[];
    /** Вся история: статусы, комментарии, правки суммы, письма. */
    history: Array<{ date: string; kind: string; detail: string }>;
    /** Звонки по клиенту, а не только по этому заказу. */
    calls: Array<{ date: string; orderNumber: string | null; transcript: string }>;
    /**
     * Все звонки на телефон клиента — и те, что к заказу не привязаны.
     *
     * Зачем. 28.10.2026 менеджер звонила клиенту по заказу 49373 (51 с, есть
     * в «Звонках»), но звонок не привязался к заказу, и Семён уверял, что
     * «звонков по заказу нет» (вопросы 65–67 в журнале). Звонок без привязки —
     * тоже звонок; Семён должен его видеть и говорить, что он не привязан.
     */
    phoneCalls: PhoneCall[];
    lastTouchAt: string | null;
};

export type DossierItem = {
    name: string;
    quantity: number;
    /** Цена за единицу со скидкой. */
    price: string;
    /** Скидка на единицу — так её хранит заказ (см. lib/own-crm/documents.ts). */
    discountPerUnit: string | null;
    sum: string;
};

export type DossierMail = {
    at: string;
    direction: 'от клиента' | 'клиенту';
    /** От кого или кому. */
    party: string | null;
    subject: string | null;
    text: string | null;
    attachments: string[];
};

/** Сколько писем отдаём и сколько текста в каждом: переписка, а не архив ящика. */
const MAIL_LIMIT = 8;
const MAIL_TEXT_LIMIT = 1500;

const rub = (value: number): string => `${Math.round(value).toLocaleString('ru-RU')} ₽`;

export async function dossierItems(orderId: number): Promise<DossierItem[]> {
    const rows = (await loadOrderItems([orderId])).get(orderId) ?? [];
    return rows.map((row) => {
        const quantity = Number(row.quantity ?? 1) || 1;
        const discount = Number(row.discountTotal ?? 0);
        const price = Math.max(0, Number(row.initialPrice ?? 0) - discount);
        return {
            name: decodeEntities(String(row.offer?.name || 'Без названия')),
            quantity,
            price: rub(price),
            discountPerUnit: discount > 0 ? rub(discount) : null,
            sum: rub(price * quantity),
        };
    });
}

export async function dossierMail(orderNumber: string, orderId: number): Promise<DossierMail[]> {
    const entries = await loadOrderMail({ orderNumber, orderId, limit: MAIL_LIMIT });
    return entries
        .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
        .slice(0, MAIL_LIMIT)
        .map((entry) => {
            const body = String(entry.body ?? '').replace(/\n{3,}/g, '\n\n').trim();
            return {
                at: entry.date ? moscowTime(entry.date) : '',
                direction: entry.source === 'incoming' ? 'от клиента' : 'клиенту',
                party: entry.party,
                subject: entry.subject,
                // Начало письма: новый текст ответа стоит сверху, ниже — цитата
                // нашего же письма, её читать незачем.
                text: body ? (body.length > MAIL_TEXT_LIMIT ? `${body.slice(0, MAIL_TEXT_LIMIT)}…` : body) : null,
                attachments: entry.attachmentList.map((file) => file.name),
            };
        });
}

export type PhoneCall = {
    at: string;
    direction: 'входящий' | 'исходящий' | null;
    durationSec: number;
    /** Номер заказа, к которому звонок привязан; null — не привязан ни к одному. */
    boundOrderNumber: string | null;
    hasRecording: boolean;
    transcript: string | null;
};

/**
 * Звонки на номер клиента из телефонии: последние 10, привязанные и нет.
 * Два запроса по индексированным нормализованным номерам + один на привязки.
 */
/** Время звонка по Москве: в базе UTC, а менеджер помнит «звонила в 10:40». */
function moscowTime(value: unknown): string {
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime())) return String(value ?? '');
    return date.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' МСК';
}

export async function callsByClientPhone(phone: string | null): Promise<PhoneCall[]> {
    // В базе номер лежит по-разному: «9149304939» (так пишет нынешний приём
    // звонков) и «+79149304939» у старых строк — ищем все записи одного номера.
    const key = phoneKey(phone);
    if (!key) return [];
    const variants = [key, `+7${key}`, `7${key}`, `8${key}`];
    const columns = 'telphin_call_id, started_at, direction, duration_sec, recording_url, transcript';
    const [{ data: incoming }, { data: outgoing }] = await Promise.all([
        supabase.from('raw_telphin_calls').select(columns).in('from_number_normalized', variants).order('started_at', { ascending: false }).limit(10),
        supabase.from('raw_telphin_calls').select(columns).in('to_number_normalized', variants).order('started_at', { ascending: false }).limit(10),
    ]);
    const calls = [...((incoming ?? []) as any[]), ...((outgoing ?? []) as any[])]
        .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
        .slice(0, 10);
    if (!calls.length) return [];

    const { data: matches } = await supabase
        .from('call_order_matches')
        .select('telphin_call_id, retailcrm_order_id, match_type')
        .in('telphin_call_id', calls.map((c) => String(c.telphin_call_id)))
        .neq('match_type', 'ai_suggested');
    const orderIds = Array.from(new Set(((matches ?? []) as any[]).map((m) => Number(m.retailcrm_order_id))));
    const { data: orderRows } = orderIds.length
        ? await supabase.from('orders').select('order_id, number').in('order_id', orderIds)
        : { data: [] as any[] };
    const numberById = new Map(((orderRows ?? []) as any[]).map((o) => [Number(o.order_id), String(o.number)]));
    const boundByCall = new Map(((matches ?? []) as any[]).map((m) => [String(m.telphin_call_id), numberById.get(Number(m.retailcrm_order_id)) ?? String(m.retailcrm_order_id)]));

    return calls.map((c) => ({
        at: moscowTime(c.started_at),
        direction: c.direction === 'incoming' ? 'входящий' : c.direction === 'outgoing' ? 'исходящий' : null,
        durationSec: Number(c.duration_sec) || 0,
        boundOrderNumber: boundByCall.get(String(c.telphin_call_id)) ?? null,
        hasRecording: Boolean(c.recording_url),
        transcript: c.transcript ? String(c.transcript).slice(0, 1500) : null,
    }));
}

export async function orderDossier(orderNumber: string): Promise<OrderDossier | null> {
    // Заказ берём из нашей базы. До 02.11.2026 досье ходило в RetailCRM, и
    // после отвязки 09.10.2026 это стало враньём: по заказу 41989 оно отдавало
    // «ТД Карусель, Отложено», когда у нас он у «ООО Дети наше будущее» и уже
    // в производстве. RetailCRM — архив, он не пополняется.
    const { data: o, error } = await supabase
        .from('orders')
        .select('order_id, number, status, totalsumm, customer, customer_id, contact, createdAt, managerComment, customerComment, raw_payload')
        .eq('number', orderNumber)
        .is('crm_deleted_at', null)
        .maybeSingle();

    if (error || !o) return null;

    const orderId = Number((o as any).order_id);

    const [{ data: historyRows }, statusRows, { data: callRows }, items, mail] = await Promise.all([
        supabase.rpc('sales_order_full_history', { p_order_id: orderId }),
        loadStatusDirectory({ withInactive: true }),
        supabase.rpc('sales_client_calls_by_order', { p_order_id: orderId }),
        dossierItems(orderId),
        dossierMail(String((o as any).number), orderId),
    ]);

    const nameByCode = new Map(statusRows.map((row) => [row.code, row.name]));

    const history = ((historyRows ?? []) as any[]).map((r) => ({
        date: String(r.occurred_at).slice(0, 16).replace('T', ' '),
        kind: String(r.kind),
        detail: String(r.detail ?? ''),
    }));

    const order = o as any;

    // Куда писать и куда звонить — у одного читателя (`order-contact`).
    const cardById = await loadClientCards([order.customer_id]);
    const { email, phone } = orderContactFrom(order, cardById.get(Number(order.customer_id)));

    return {
        number: String(order.number),
        orderId,
        status: nameByCode.get(order.status) || order.status,
        amount: Number(order.totalsumm ?? 0),
        customer: order.customer?.nickName
            ?? order.raw_payload?.contragent?.legalName
            ?? null,
        clientId: order.customer_id ? Number(order.customer_id) : null,
        clientCardLink: order.customer_id ? clientCardHref(order.customer_id) : null,
        email,
        phone,
        createdAt: String(order.createdAt ?? '').slice(0, 10),
        nextContactDate: order.raw_payload?.customFields?.data_kontakta ?? null,
        managerComment: String(order.managerComment ?? ''),
        customerComment: String(order.customerComment ?? order.raw_payload?.customerComment ?? ''),
        items,
        mail,
        history,
        calls: ((callRows ?? []) as any[]).map((r) => ({
            date: String(r.started_at).slice(0, 10),
            orderNumber: r.order_number ?? null,
            transcript: String(r.transcript ?? ''),
        })),
        phoneCalls: await callsByClientPhone(phone),
        lastTouchAt: history[0]?.date ?? null,
    };
}

export const ORDER_DOSSIER_TOOL = {
    type: 'function' as const,
    function: {
        name: 'order_dossier',
        description:
            'Всё, что известно про заказ: состав (items — товары, количество, цена со скидкой, сумма), комментарий менеджера с хроникой переговоров, комментарий клиента, ПЕРЕПИСКА (mail — сами письма клиента и наши ответы, новые сверху, с текстом), ПОЛНАЯ история (смены статусов, правки суммы и состава) и расшифровки звонков — по этому заказу и по другим заказам того же клиента. '
            + 'Перед тем как готовить письмо клиенту (draft_client_email), прочитай его последнее письмо в mail и отвечай по существу того, что он написал. '
            + 'phoneCalls — все звонки на телефон клиента из телефонии, включая НЕ привязанные к заказу (boundOrderNumber пусто): если звонок там есть, не говори «звонков нет», а скажи, что он был и не привязан к заказу. '
            + 'Вызывай ПЕРЕД любым советом по заказу и прочитай целиком: суть обычно лежит не в статусе, а в записи двухнедельной давности. '
            + 'Клиента в ответе пиши ссылкой на его карточку: [название](clientCardLink), адрес бери ровно из clientCardLink.',
        parameters: {
            type: 'object',
            properties: {
                order_number: { type: 'string', description: 'Номер заказа' },
            },
            required: ['order_number'],
        },
    },
} as const;

export async function executeOrderDossierTool(args: any): Promise<any> {
    try {
        const d = await orderDossier(String(args?.order_number ?? '').trim());
        if (!d) return { available: false, reason: 'Заказа с таким номером нет' };
        return {
            source: 'всё из нашей базы ОКК на сейчас',
            ...d,
            amount: `${Math.round(d.amount).toLocaleString('ru-RU')} ₽`,
        };
    } catch (e: any) {
        return { available: false, reason: `Не удалось собрать досье: ${e.message}` };
    }
}
