/**
 * Свои заказы — те, что живут только у нас.
 *
 * Решение владельца 30.09.2026: один менеджер переходит целиком на нашу базу.
 * Заказы, которые бот заводит на него, создаются здесь и в RetailCRM не уходят.
 * Так мы проверяем систему на живой работе, не задев остальных менеджеров: у
 * них всё по-прежнему через RetailCRM.
 *
 * Три вещи, которых у своего заказа нет, и поэтому они сделаны здесь:
 * - номера. Номер берём из своего счётчика и добавляем букву «А» (1001А):
 *   номер никогда не столкнётся с номером RetailCRM, и по номеру сразу видно,
 *   чей это заказ;
 * - защиты от сверки. Часовая сверка удалённых считает удалённым всё, чего нет
 *   в RetailCRM, — своих заказов там нет по определению, поэтому она обходит их
 *   по флагу `is_own`;
 * - оплат. Провести платёж в RetailCRM негде — свой журнал в `payments.ts`.
 *
 * Данные складываем в тот же вид, что присылает RetailCRM: колонки заполняет
 * тот же триггер, и все читатели (карточка, документы, боты) не различают,
 * откуда заказ.
 */
import { supabase } from '@/utils/supabase';
import { orderTotal, validateNewOrder, type NewOrder, type NewOrderItem, type CreatedOrder } from './create-order';
import { loadClientRequisites, toOrderContragent } from './client-requisites';
import { dropOrderPhones, payloadPhoneFields, phoneKey, removedOrderPhones } from './phones';
import { itemDiscountPerUnit, itemPriceWithDiscount, orderTotals } from './discount';
import { entityName } from './field-names';
import { changedEntry, customFieldValueName, itemLabel, managerValue, moneyValue, statusName, statusValue, writeOwnHistory, type HistoryEntry } from './history-write';
import { OWN_ID_BASE, defaultOrderSite, nextOwnOrderNumber, ownItemIds } from './own-order-insert';

/**
 * Крайние пробелы в текстовых доп. полях режем при сохранении.
 *
 * Зачем: фильтр по полю карточки ищет точное совпадение (по GIN-индексу), и
 * « Первоуральск» с ведущим пробелом в поле «Город доставки» не находился —
 * заказ 900300 выпадал из списка (доработка №33, Евгения Матвеева, 22.10.2026).
 */
export function trimCustomFieldValues(fields: Record<string, unknown>): Record<string, unknown> {
    const cleaned: Record<string, unknown> = {};
    for (const [code, value] of Object.entries(fields)) {
        cleaned[code] = typeof value === 'string' ? value.trim() : value;
    }
    return cleaned;
}


export { nextOwnOrderNumber };

/** Статус по умолчанию — «Новая». */
const DEFAULT_STATUS = 'novyi-1';

/** Кто переведён на нашу базу — для настроек и объяснений человеку. */
export async function ownCrmManagers(): Promise<Array<{ id: number; name: string }>> {
    const { data } = await supabase
        .from('managers')
        .select('id, first_name, last_name')
        .eq('own_crm', true);

    return ((data ?? []) as any[]).map((m) => ({
        id: Number(m.id),
        name: [m.last_name, m.first_name].filter(Boolean).join(' ') || `Менеджер ${m.id}`,
    }));
}

/** Заказ в том же виде, в котором его присылает RetailCRM. */
function buildPayload(order: NewOrder, params: { id: number; number: string; site: string; itemIds: number[] }) {
    const now = new Date();
    return {
        id: params.id,
        number: params.number,
        site: params.site,
        status: order.statusCode || DEFAULT_STATUS,
        createdAt: now.toISOString().slice(0, 19).replace('T', ' '),
        firstName: order.contactName || order.companyName || 'Клиент',
        ...(order.phone ? { phone: order.phone } : {}),
        ...(order.email ? { email: order.email } : {}),
        ...(order.customerComment ? { customerComment: order.customerComment } : {}),
        ...(order.managerComment ? { managerComment: order.managerComment } : {}),
        ...(order.managerId ? { managerId: order.managerId } : {}),
        ...(order.customerId ? { customer: { id: order.customerId, type: 'customer_corporate' } } : {}),
        orderMethod: 'crm-manager',
        currency: 'RUB',
        totalSumm: orderTotal(order.items, { discountAmount: order.discountAmount, discountPercent: order.discountPercent }),
        summ: orderTotal(order.items, { discountAmount: order.discountAmount, discountPercent: order.discountPercent }),
        ...(order.discountAmount ? { discountManualAmount: Number(order.discountAmount) } : {}),
        ...(order.discountPercent ? { discountManualPercent: Number(order.discountPercent) } : {}),
        items: order.items.map((item, index) => itemPayload(item, params.itemIds[index])),
        customFields: {},
    };
}

function itemPayload(item: NewOrderItem, id: number) {
    const price = Number(item.price) || 0;
    // Скидку раскладываем теми же полями, что RetailCRM: базовая цена в
    // initialPrice, цена со скидкой в price, скидка на единицу в discountTotal.
    // Так одинаково читают и карточка, и КП, и счёт.
    const discount = itemDiscountPerUnit(item);
    return {
        id,
        productName: item.name.trim(),
        // Название состава читают из offer.name — и карточка, и КП со счётом.
        offer: {
            name: item.name.trim(),
            ...(item.xmlId ? { xmlId: item.xmlId } : {}),
            ...(item.article ? { article: item.article } : {}),
            // id товара на сайте — по нему состав заказа строит ссылку на его
            // карточку, как это делает RetailCRM со своим каталогом.
            ...(item.siteId || item.xmlId ? { externalId: String(item.siteId || item.xmlId) } : {}),
        },
        initialPrice: price,
        price: itemPriceWithDiscount(item),
        quantity: Number(item.quantity),
        ...(discount > 0 ? { discountTotal: discount } : {}),
        ...(item.discountAmount ? { discountManualAmount: Number(item.discountAmount) } : {}),
        ...(item.discountPercent ? { discountManualPercent: Number(item.discountPercent) } : {}),
    };
}

/**
 * Завести свой заказ.
 *
 * Магазин пишем свой код `own-crm`: это не магазин RetailCRM, и подставлять
 * чужой нельзя — иначе правка попробует уйти в CRM и получит «Not found».
 */
export async function createOwnOrder(order: NewOrder): Promise<CreatedOrder> {
    const problems = validateNewOrder(order);
    if (problems.length) {
        throw new Error(problems.join('; '));
    }

    const { number, seq } = await nextOwnOrderNumber();
    const id = OWN_ID_BASE + seq;
    const site = await defaultOrderSite();
    const itemIds = await ownItemIds(order.items.length);

    const { error } = await supabase.from('orders').insert({
        id,
        order_id: id,
        number,
        site,
        status: order.statusCode || DEFAULT_STATUS,
        manager_id: order.managerId ?? null,
        is_own: true,
        created_at: new Date().toISOString(),
        raw_payload: buildPayload(order, { id, number, site, itemIds }),
    });

    if (error) {
        throw new Error(`Не удалось завести заказ у нас: ${error.message}`);
    }

    // История с первой секунды: создание — это уже событие, как в RetailCRM
    // (требование владельца 02.10.2026).
    const payload = buildPayload(order, { id, number, site, itemIds });
    await writeOwnHistory(
        id,
        [
            { field: 'status', newValue: await statusValue(order.statusCode || DEFAULT_STATUS) },
            ...(order.managerId ? [{ field: 'manager', newValue: managerValue(order.managerId) }] : []),
            ...(order.customerComment ? [{ field: 'customer_comment', newValue: order.customerComment }] : []),
            ...(order.managerComment ? [{ field: 'manager_comment', newValue: order.managerComment }] : []),
            ...order.items.map((item) => ({
                field: 'order_product',
                newValue: itemLabel({ name: item.name, quantity: item.quantity, price: item.price }),
            })),
            { field: 'summ', newValue: moneyValue(payload.totalSumm) },
        ],
        order.managerId ? Number(order.managerId) : null,
    );

    return { id, number, site };
}

/**
 * Поправить свой заказ: меняем `raw_payload`, колонки и позиции подтянет
 * триггер — тот же, что и для приехавших из RetailCRM.
 */
export async function editOwnOrder(
    rowId: number,
    edit: {
        items?: Array<{
            id?: number | null;
            name: string;
            quantity: number;
            price: number;
            discountAmount?: number | null;
            discountPercent?: number | null;
            xmlId?: string | null;
        }>;
        customerComment?: string | null;
        managerComment?: string | null;
        statusCode?: string | null;
        managerId?: number | null;
        /** Имя робота, если правит он: история пишет отметку, а не фамилию. */
        actorBot?: string | null;
        /** Кто из людей правит — автор строки истории. */
        actorId?: number | null;
        actorName?: string | null;
        customFields?: Record<string, unknown>;
        contact?: Record<string, unknown>;
        delivery?: Record<string, unknown>;
        /** Разовая скидка на заказ: рублями и процентом, как в RetailCRM. */
        discountAmount?: number | null;
        discountPercent?: number | null;
        /** Реквизиты заказчика — на заказе, как в RetailCRM. */
        contragent?: Record<string, unknown>;
        /** Другой заказчик: карточка клиента, которой принадлежит заказ. */
        customerId?: number | string | null;
        /** Юрлицо (магазин) заказа: от него идут реквизиты, счёт и НДС. */
        site?: string | null;
    },
): Promise<void> {
    const { data, error } = await supabase
        .from('orders')
        .select('raw_payload, phone, customer_phones')
        .eq('id', rowId)
        .maybeSingle();

    if (error) throw new Error(error.message);
    const payload: any = { ...(((data as any)?.raw_payload) || {}) };

    // Разовая скидка на заказ: ставим до пересчёта, иначе итог её не учтёт.
    if (edit.discountAmount !== undefined) {
        if (Number(edit.discountAmount)) payload.discountManualAmount = Number(edit.discountAmount);
        else delete payload.discountManualAmount;
    }
    if (edit.discountPercent !== undefined) {
        if (Number(edit.discountPercent)) payload.discountManualPercent = Number(edit.discountPercent);
        else delete payload.discountManualPercent;
    }

    /**
     * Состав правим, когда его прислали, — даже пустым.
     *
     * Раньше пустой список пропускали, боясь стереть состав при сохранении
     * одних контактов. Но карточка шлёт свой черновик целиком, и пустой
     * список значит ровно одно: менеджер удалил позиции. Из-за пропуска
     * удалённый товар возвращался после сохранения (жалоба 13.10.2026).
     * Автоматика (смена статуса, менеджера, комментарии) состав не шлёт
     * вовсе — там `undefined`, и его мы по-прежнему не трогаем.
     */
    if (edit.items !== undefined) {
        // Номера нужны только новым позициям; у приехавших из RetailCRM они свои.
        const fresh = await ownItemIds(edit.items.filter((item) => !item.id).length);
        let freshIndex = 0;
        payload.items = edit.items.map((item) =>
            itemPayload(item as NewOrderItem, Number(item.id) || fresh[freshIndex++]),
        );
        // Итог — через общий счёт скидок: позиции со скидками, минус разовая
        // скидка заказа, плюс доставка (на доставку скидка не идёт).
        const totals = orderTotals(edit.items as any[], {
            discountAmount: payload.discountManualAmount,
            discountPercent: payload.discountManualPercent,
            deliveryCost: edit.delivery?.cost !== undefined ? Number(edit.delivery.cost) : Number(payload.delivery?.cost ?? 0),
        });
        payload.totalSumm = totals.total;
        payload.summ = totals.total;
    }
    if (edit.customerComment !== undefined) payload.customerComment = edit.customerComment ?? '';
    if (edit.managerComment !== undefined) payload.managerComment = edit.managerComment ?? '';
    if (edit.statusCode) payload.status = edit.statusCode;
    if (edit.managerId) payload.managerId = edit.managerId;
    if (edit.customFields && Object.keys(edit.customFields).length) {
        payload.customFields = { ...(payload.customFields || {}), ...trimCustomFieldValues(edit.customFields) };
    }
    for (const [key, value] of Object.entries(edit.contact || {})) {
        if (value !== undefined) payload[key] = value;
    }
    /**
     * Удалённый телефон убираем отовсюду в заказе. Тот же номер лежит ещё и в
     * снимке контактного лица, и карточка возвращала его на экран, а «Мой
     * день» требовал его набрать (Елена Парфёнова, заказ 54530, 25.12.2026).
     */
    const phonesEdited = edit.contact?.phone !== undefined
        || edit.contact?.additionalPhone !== undefined
        || edit.customFields?.dop_telefon3 !== undefined;
    const shownPhones = payloadPhoneFields((data as any)?.raw_payload, (data as any) ?? {});
    const removedPhones = phonesEdited ? removedOrderPhones(shownPhones, payload) : [];
    dropOrderPhones(payload, removedPhones);

    let newCustomerName: string | null = null;
    if (edit.customerId) {
        // Клиента карточка заказа читает из `customer.id` — там же, где его
        // держит RetailCRM (см. закон «клиент из raw_payload->customer->id»).
        // Вместе с номером кладём название: иначе в блоке «Клиент» осталось бы
        // имя прежнего заказчика до следующей синхронизации.
        const { data: client } = await supabase
            .from('clients')
            .select('id, company_name, contact_name, is_corporate, contragent_type')
            .eq('id', edit.customerId)
            .maybeSingle();

        const row = client as any;
        payload.customer = {
            ...(payload.customer || {}),
            id: Number(edit.customerId),
            ...(row?.company_name ? { nickName: row.company_name } : {}),
            ...(row?.is_corporate === false ? {} : { type: 'customer_corporate' }),
        };
        newCustomerName = row?.company_name || row?.contact_name || null;

        /**
         * Реквизиты — следом за заказчиком.
         *
         * Владелец заказа сменился, а в заказе лежал снимок реквизитов прежнего
         * юрлица: по нему печатались счёт, договор и КП, и по нему же считался
         * НДС (экспортный контрагент). Берём их из карточки нового заказчика —
         * она хозяин реквизитов (закон 12.10.2026), заказ их только читает.
         */
        const requisites = await loadClientRequisites(edit.customerId).catch(() => null);
        if (requisites) {
            const contragent = toOrderContragent(requisites);
            if (Object.keys(contragent).length) payload.contragent = contragent;
        }
    }
    if (edit.contragent && Object.keys(edit.contragent).length) {
        payload.contragent = { ...(payload.contragent || {}) };
        for (const [field, value] of Object.entries(edit.contragent)) {
            if (value === undefined) continue;
            const text = String(value ?? '').trim();
            if (text) payload.contragent[field] = text;
            else delete payload.contragent[field];
        }
    }

    if (edit.delivery && Object.keys(edit.delivery).length) {
        payload.delivery = { ...(payload.delivery || {}) };
        // Адрес с частями: город и индекс живут внутри объекта адреса.
        payload.delivery.address = {
            ...(payload.delivery.address ?? {}),
            ...(edit.delivery.address !== undefined ? { text: String(edit.delivery.address ?? '') } : {}),
            ...(edit.delivery.region !== undefined ? { region: String(edit.delivery.region ?? '') } : {}),
            ...(edit.delivery.city !== undefined ? { city: String(edit.delivery.city ?? '') } : {}),
            ...(edit.delivery.index !== undefined ? { index: String(edit.delivery.index ?? '') } : {}),
        };
        if (edit.delivery.time !== undefined) payload.delivery.time = String(edit.delivery.time ?? '') || undefined;
        if (edit.delivery.cost !== undefined) payload.delivery.cost = Number(edit.delivery.cost) || 0;
        // Тип доставки — код из справочника RetailCRM (deliveryType).
        if (edit.delivery.code !== undefined) payload.delivery.code = String(edit.delivery.code ?? '') || undefined;
        if (edit.delivery.date !== undefined) payload.delivery.date = String(edit.delivery.date ?? '') || undefined;
    }

    if (edit.site) payload.site = edit.site;

    const update: Record<string, unknown> = { raw_payload: payload };
    /**
     * Телефон держим и в колонке: поиск в списке заказов ищет по ней, а не
     * внутри `raw_payload`. Иначе исправленный в карточке номер в поиске
     * остаётся прежним (жалобы менеджеров 06.10.2026).
     */
    if (payload.phone !== undefined) {
        const phones = Array.from(new Set([
            payload.phone,
            ...(payload.phones || []).map((item: any) => item?.number),
        ].filter(Boolean).map(String)));
        update.phone = payload.phone || null;
        update.customer_phones = phones.length ? phones : null;
    } else if (removedPhones.length && Array.isArray((data as any)?.customer_phones)) {
        const left = (data as any).customer_phones.filter((p: unknown) => !removedPhones.includes(phoneKey(p)));
        update.customer_phones = left.length ? left : null;
    }
    if (edit.statusCode) {
        update.status = edit.statusCode;
        /**
         * Дата входа в статус. Её читают расчёт зарплаты, «зависшие сделки» и
         * «времени в статусе»; у своих заказов колонка оставалась пустой, и
         * они нигде не считались (владелец 12.10.2026).
         */
        if (edit.statusCode !== (((data as any)?.raw_payload) || {}).status) {
            const movedAt = new Date().toISOString();
            update.status_since = movedAt;
            payload.statusUpdatedAt = movedAt;
        }
    }
    if (edit.managerId) update.manager_id = edit.managerId;
    if (edit.site) update.site = edit.site;
    /**
     * Заказчик — и в колонку `customer`, не только в `raw_payload`.
     *
     * По ней фильтруется и ищется список заказов (`lib/orders-filter.ts`), по
     * ней же заказ числится за клиентом в раздаче и в зарплате. Раньше смена
     * заказчика меняла только payload: в карточке стояло новое юрлицо, а в
     * списках и поиске заказ оставался за прежним (заказ 900121, Лена
     * Парфёнова 13.10.2026).
     */
    if (edit.customerId) update.customer = payload.customer;

    const { error: e } = await supabase.from('orders').update(update).eq('id', rowId);
    if (e) throw new Error(e.message);

    // История правки — теми же именами полей, что присылает RetailCRM, иначе
    // перевод на человеческий язык её не узнает.
    const stored: any = (((data as any)?.raw_payload) || {});
    // Телефон мог стоять на экране подсказкой из контакта: в историю идёт то,
    // что человек видел и стёр, а не «пусто → пусто».
    const before: any = phonesEdited ? {
        ...stored,
        phone: stored.phone || shownPhones.main,
        additionalPhone: stored.additionalPhone || shownPhones.second,
        customFields: { ...(stored.customFields || {}), dop_telefon3: stored.customFields?.dop_telefon3 || shownPhones.third },
    } : stored;
    const history: HistoryEntry[] = [];

    if (edit.statusCode && edit.statusCode !== before.status) {
        history.push({
            field: 'status',
            oldValue: await statusValue(before.status),
            newValue: await statusValue(edit.statusCode),
        });
    }
    if (edit.customerComment !== undefined && String(edit.customerComment ?? '') !== String(before.customerComment ?? '')) {
        history.push({ field: 'customer_comment', oldValue: before.customerComment, newValue: edit.customerComment });
    }
    if (edit.managerComment !== undefined && String(edit.managerComment ?? '') !== String(before.managerComment ?? '')) {
        history.push({ field: 'manager_comment', oldValue: before.managerComment, newValue: edit.managerComment });
    }
    if (edit.managerId && Number(edit.managerId) !== Number(before.managerId)) {
        history.push({
            field: 'manager',
            oldValue: managerValue(before.managerId) || null,
            newValue: managerValue(edit.managerId),
        });
    }
    if (edit.customerId && Number(edit.customerId) !== Number(before.customer?.id ?? 0)) {
        history.push({
            field: 'customer',
            oldValue: before.customer?.nickName ?? (before.customer?.id ? `клиент ${before.customer.id}` : null),
            newValue: newCustomerName ?? `клиент ${edit.customerId}`,
        });
    }
    if (edit.site && String(edit.site) !== String(before.site ?? '')) {
        history.push({ field: 'site', oldValue: before.site ?? null, newValue: edit.site });
    }
    if (edit.items !== undefined) {
        const was = (before.items || []).map((item: any) => itemLabel({
            name: item.offer?.name || item.productName,
            quantity: item.quantity,
            price: item.price ?? item.initialPrice,
        }));
        const now = (payload.items || []).map((item: any) => itemLabel({
            name: item.offer?.name || item.productName,
            quantity: item.quantity,
            price: item.price ?? item.initialPrice,
        }));
        for (const label of now.filter((l: string) => !was.includes(l))) {
            history.push({ field: 'order_product', newValue: label });
        }
        for (const label of was.filter((l: string) => !now.includes(l))) {
            history.push({ field: 'order_product', oldValue: label });
        }
        if (Number(before.totalSumm ?? 0) !== Number(payload.totalSumm ?? 0)) {
            history.push({
                field: 'summ',
                oldValue: moneyValue(before.totalSumm),
                newValue: moneyValue(payload.totalSumm),
            });
        }
    }
    for (const [code, value] of Object.entries(edit.customFields || {})) {
        if (String(value ?? '') === String(before.customFields?.[code] ?? '')) continue;
        history.push({
            field: `custom_${code}`,
            oldValue: await customFieldValueName(code, before.customFields?.[code]),
            newValue: await customFieldValueName(code, value),
        });
    }
    for (const [field, value] of Object.entries(edit.contragent || {})) {
        if (String(value ?? '') === String(before.contragent?.[field] ?? '')) continue;
        history.push({ field: `contragent_${field}`, oldValue: before.contragent?.[field], newValue: value as any });
    }
    if (edit.delivery?.code !== undefined && String(edit.delivery.code ?? '') !== String(before.delivery?.code ?? '')) {
        history.push({ field: 'delivery_type', oldValue: before.delivery?.code, newValue: edit.delivery.code as any });
    }

    history.push(...contactHistory(before, edit), ...deliveryHistory(before, edit), ...discountHistory(before, edit));
    // Способ оформления — словами из справочника, а не кодом.
    for (const entry of history) {
        if (entry.field !== 'order_method') continue;
        entry.oldValue = await entityName('orderMethod', entry.oldValue);
        entry.newValue = await entityName('orderMethod', entry.newValue);
    }

    await writeOwnHistory(
        rowId,
        history,
        // Автор — тот, кто правил, а не менеджер заказа (доработка 105).
        Number(edit.actorId) || null,
        edit.actorBot ?? null,
        edit.actorName ?? null,
    );

    // Взял менеджер заказ ничейного клиента — клиент закрепляется за ним.
    await attachClientToManager(
        Number(edit.customerId ?? before.customer?.id ?? 0),
        Number(edit.managerId ?? before.managerId ?? 0),
    );
}

/** Поля контакта и как они называются в истории — теми же именами, что в записях RetailCRM. */
const CONTACT_HISTORY: Record<string, string> = {
    firstName: 'first_name',
    lastName: 'last_name',
    patronymic: 'patronymic',
    phone: 'phone',
    additionalPhone: 'additional_phone',
    email: 'email',
    orderMethod: 'order_method',
};

/**
 * Правка контакта, доставки и скидки — тоже в историю. До 15.12.2026 они менялись
 * без следа: было не узнать, кто и когда исправил телефон клиента.
 */
export function contactHistory(before: any, edit: { contact?: Record<string, unknown> }): HistoryEntry[] {
    return Object.entries(CONTACT_HISTORY).flatMap(([key, field]) => {
        const next = edit.contact?.[key];
        if (next === undefined) return [];
        return changedEntry(field, before?.[key], next);
    });
}

export function deliveryHistory(before: any, edit: { delivery?: Record<string, unknown> }): HistoryEntry[] {
    const d = edit.delivery ?? {};
    const was = before?.delivery ?? {};
    return [
        ...(d.address !== undefined ? changedEntry('delivery_address', was.address?.text, d.address) : []),
        ...(d.region !== undefined ? changedEntry('delivery_address.region', was.address?.region, d.region) : []),
        ...(d.city !== undefined ? changedEntry('delivery_address.city', was.address?.city, d.city) : []),
        ...(d.index !== undefined ? changedEntry('delivery_address.index', was.address?.index, d.index) : []),
        ...(d.cost !== undefined ? changedEntry('delivery_cost', Number(was.cost) || 0, Number(d.cost) || 0) : []),
    ];
}

export function discountHistory(
    before: any,
    edit: { discountAmount?: number | null; discountPercent?: number | null },
): HistoryEntry[] {
    return [
        ...(edit.discountAmount !== undefined
            ? changedEntry('discount_manual_amount', Number(before?.discountManualAmount) || 0, Number(edit.discountAmount) || 0) : []),
        ...(edit.discountPercent !== undefined
            ? changedEntry('discount_manual_percent', Number(before?.discountManualPercent) || 0, Number(edit.discountPercent) || 0) : []),
    ];
}

/**
 * Закрепить клиента за менеджером, если клиент ничей.
 *
 * Зачем. Карточка клиента заводится вместе с заявкой, а хозяина у неё не было:
 * заказ с менеджером, клиент ни за кем (16.10.2026 так накопилось 55 карточек,
 * свежие — за те же дни). Раздача заказов идёт по владельцу клиента, поэтому
 * без хозяина заказ некому передать, и клиент выпадает из работы.
 *
 * Чужого клиента не перехватываем: если им уже занимается работающий человек,
 * ничего не меняем — постоянный клиент не должен уйти к другому из-за того, что
 * кто-то тронул один его заказ.
 */
async function attachClientToManager(clientId: number, managerId: number): Promise<void> {
    if (!Number.isFinite(clientId) || clientId <= 0) return;
    if (!Number.isFinite(managerId) || managerId <= 0) return;

    const { data: client } = await supabase
        .from('clients')
        .select('manager_id')
        .eq('id', clientId)
        .maybeSingle();
    if (!client) return;

    const current = Number((client as any).manager_id);
    if (current === managerId) return;

    if (current > 0) {
        // Хозяин есть — трогаем, только если он больше не работает.
        const { data: owner } = await supabase
            .from('managers')
            .select('active')
            .eq('id', current)
            .maybeSingle();
        if ((owner as any)?.active === true) return;
    }

    const { error } = await supabase
        .from('clients')
        .update({ manager_id: String(managerId), updated_at: new Date().toISOString() })
        .eq('id', clientId);
    if (error) console.error('[own-orders] клиент не закрепился за менеджером:', error);
}

/** Наш это заказ или приехал из RetailCRM. */
export async function isOwnOrder(rowId: number): Promise<boolean> {
    const { data } = await supabase.from('orders').select('is_own').eq('id', rowId).maybeSingle();
    return Boolean((data as any)?.is_own);
}
