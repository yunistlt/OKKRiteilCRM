// Логика AI-секретаря: поиск заказа по номеру, определение «чей клиент» по номеру
// звонящего и проверка, можно ли перевести звонок на менеджера.
// Кому отдать НОВУЮ заявку, здесь не решаем: это общее правило всех потоков
// (`assignManagerForNewOrder`), его вызывает `createSecretaryLead`.
import { isClientDevManager } from '@/lib/client-dev-managers';
import { supabase } from '@/utils/supabase';
import { findClientOrdersByPhone, findOrdersByPhone } from '@/lib/orders-by-phone';
import { pickMissedOrder } from '@/lib/sales-rop/missed-calls-rules';
import type { ServiceKind } from '@/lib/sales-rop/voicebot-rules';

export interface FoundOrder {
    id: number;
    number: string | null;
    manager_id: number | null;
    status: string | null;
    phone: string | null;
}

/** На кого можно перевести звонок: живой менеджер с добавочным и галочкой «принимает перевод». */
export interface TransferTarget {
    id: number;
    name: string;
    extension: string;
}

/** Найти заказ по его номеру RetailCRM (orders.number — текст; номер приходит донабором DTMF). */
export async function findOrderByNumber(num: string): Promise<FoundOrder | null> {
    const clean = (num || '').trim();
    if (!clean) return null;
    const { data } = await supabase
        .from('orders')
        .select('id, number, manager_id, status, phone')
        .eq('number', clean)
        .maybeSingle();
    return (data as FoundOrder) || null;
}

/** Менеджер по id (для имени и добавочного при переводе на «текущий заказ»). */
export async function getManagerById(id: number) {
    const { data } = await supabase
        .from('managers')
        .select('id, first_name, last_name, telphin_extension')
        .eq('id', id)
        .maybeSingle();
    return data as { id: number; first_name: string | null; last_name: string | null; telphin_extension: string | null } | null;
}

export interface CallerOwner extends TransferTarget {
    /** Откуда узнали хозяина: карточка клиента или последний заказ по этому номеру. */
    by: 'client' | 'order';
}

/** Можно ли переводить звонок на этого человека: решает настройка, а не список в коде. */
function isTransferTarget(m: {
    active?: boolean | null;
    accepts_call_transfer?: boolean | null;
    telphin_extension?: string | null;
}): boolean {
    return Boolean(m.active && m.accepts_call_transfer && String(m.telphin_extension || '').trim());
}

function asTarget(m: any): TransferTarget | null {
    if (!m || !isTransferTarget(m)) return null;
    return {
        id: Number(m.id),
        name: `${m.first_name || ''} ${m.last_name || ''}`.trim(),
        extension: String(m.telphin_extension).trim(),
    };
}

function managerAsTarget(m: any, by: CallerOwner['by']): CallerOwner | null {
    const target = asTarget(m);
    return target ? { ...target, by } : null;
}

async function managerRow(id: number | null | undefined) {
    if (!id) return null;
    const { data } = await supabase
        .from('managers')
        .select('id, first_name, last_name, telphin_extension, active, accepts_call_transfer')
        .eq('id', id)
        .maybeSingle();
    return data as any;
}

/**
 * Чей клиент звонит. Порядок — владелец карточки клиента, затем менеджер последнего
 * заказа по этому номеру (закон «раздаём клиентами»: хозяин карточки главнее).
 * Телефон ищем в заказах: clients.phones заполнена у сотни карточек из двадцати тысяч,
 * живой источник номеров — сами заказы. Сам поиск общий на всю систему
 * (`lib/orders-by-phone.ts`): по хвосту из семи цифр, что переживает +7/8,
 * добавочные и разделители.
 * `dealManagerId` — менеджер новой сделки (см. findServiceRoute): он первый, если принимает перевод.
 * Возвращаем только того, на кого разрешён перевод; иначе null — звонок идёт в очередь ОП.
 */
export async function findOwnerByCallerPhone(phone: string, dealManagerId: number | null = null): Promise<CallerOwner | null> {
    const deal = dealManagerId ? managerAsTarget(await managerRow(dealManagerId), 'order') : null;
    if (deal) return deal;
    const orders = await findOrdersByPhone(phone, {
        columns: 'id, manager_id, customer, created_at',
        limit: 10,
    });

    const rows = orders as Array<{ manager_id: number | null; customer: { id?: number } | null }>;
    if (!rows.length) return null;

    // 1. Владелец карточки клиента последнего заказа.
    for (const row of rows) {
        const clientId = row.customer?.id;
        if (!clientId) continue;
        const { data: client } = await supabase
            .from('clients')
            .select('id, manager_id, merged_into')
            .eq('id', clientId)
            .maybeSingle();
        const ownerId = (client as any)?.manager_id;
        if (!ownerId) continue;
        const target = managerAsTarget(await managerRow(Number(ownerId)), 'client');
        if (target) return target;
        break; // хозяин есть, но перевод на него запрещён — в очередь, не ищем «похожего»
    }

    // 2. Менеджер последнего заказа по этому номеру.
    for (const row of rows) {
        const target = managerAsTarget(await managerRow(row.manager_id), 'order');
        if (target) return target;
    }

    return null;
}

/**
 * Можно ли перевести звонок на этого менеджера, и куда. Те же условия, что у
 * ветки by_caller: активен, есть добавочный, стоит галочка «принимает перевод»
 * в /settings/managers. Нельзя — null, звонок уходит в очередь ОП.
 */
export async function transferTargetById(id: number | null | undefined): Promise<TransferTarget | null> {
    // Сюда приходят звонки с незнакомых номеров (новая заявка): на менеджера
    // по развитию клиентов их не переводим ни при какой галочке (13.12.2026).
    if (await isClientDevManager(id)) return null;
    return asTarget(await managerRow(id));
}

/** Звонок не про продажу: заказ клиента в рекламации или в производстве / доставке. */
export interface ServiceRoute {
    service: ServiceKind;
    extension: string;
    orderId: number;
    orderNumber: string;
}

/** Куда вести звонок: специалисту, иначе менеджеру новой сделки, иначе хозяину клиента. У звонка специалисту `dealManagerId` — менеджер этого заказа. */
export interface CallerRoute {
    service: ServiceRoute | null;
    dealManagerId: number | null;
}

const NO_ROUTE: CallerRoute = { service: null, dealManagerId: null };

const codeList = (raw: unknown) => new Set(String(raw ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean));

/**
 * Живой входящий с известного номера, у клиента заказ в рекламации или в
 * производстве / доставке — соединяем сразу со специалистом по рекламациям
 * или с логистом (владелец 14.12.2026), а не с менеджером продаж.
 * Статусы и добавочные — те же настройки, что у Василисы на пропущенных
 * (Бот-РОП → настройки: voicebot_complaint_* / voicebot_shipping_*), порядок
 * тот же (`pickMissedOrder`): рекламация важнее производства; живая сделка
 * новее уже отгруженного заказа — `dealManagerId`, звонок идёт менеджеру этой
 * сделки, а не хозяину карточки (24.12.2026).
 * Добавочный не задан — null, звонок идёт обычным путём (хозяину клиента).
 */
export async function findServiceRoute(phone: string): Promise<CallerRoute> {
    const [{ data: rows }, { data: working }] = await Promise.all([
        supabase
            .from('sales_rop_settings')
            .select('key, value')
            .in('key', ['voicebot_complaint_statuses', 'voicebot_shipping_statuses', 'voicebot_shipped_statuses', 'voicebot_complaint_extension', 'voicebot_shipping_extension']),
        supabase.from('status_settings').select('code').eq('is_working', true),
    ]);
    const map = new Map(((rows ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '').trim()]));
    const ext: Record<ServiceKind, string> = {
        complaint: map.get('voicebot_complaint_extension') || '',
        shipping: map.get('voicebot_shipping_extension') || '',
    };
    if (!ext.complaint && !ext.shipping) return NO_ROUTE;

    const orders = await findClientOrdersByPhone(phone, 'id, number, status, created_at, customer_id, manager_id');
    const picked = pickMissedOrder(orders, {
        working: new Set(((working ?? []) as any[]).map((r) => String(r.code))),
        complaint: ext.complaint ? codeList(map.get('voicebot_complaint_statuses')) : new Set<string>(),
        shipping: ext.shipping ? codeList(map.get('voicebot_shipping_statuses')) : new Set<string>(),
        shipped: codeList(map.get('voicebot_shipped_statuses')),
    });
    if (!picked) return NO_ROUTE;
    const order: any = picked.order;
    if (!picked.service) return { service: null, dealManagerId: picked.afterShipped && order.manager_id ? Number(order.manager_id) : null };
    return {
        dealManagerId: order.manager_id ? Number(order.manager_id) : null,
        service: {
            service: picked.service,
            extension: ext[picked.service],
            orderId: Number(order.id),
            orderNumber: String(order.number ?? order.id),
        },
    };
}
