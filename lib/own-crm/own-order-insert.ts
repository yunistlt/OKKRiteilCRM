/**
 * Куда завести заказ: всегда к нам.
 *
 * Все три потока заявок (почта — Катерина, виджет — Елена, звонок — секретарь
 * Телфина) собирают заказ в виде RetailCRM и раньше отправляли его туда.
 * С 30.09.2026 заказ оставался у нас, только если назначенный менеджер помечен
 * флагом `own_crm`; с 15.10.2026 развилки нет — заказ заводится у нас всегда
 * (решение владельца: все службы работают в ОКК, RetailCRM архив на чтение).
 *
 * Ответ намеренно той же формы, что давал RetailCRM (`success`, `id`,
 * `order.number`): вызывающий код не переписывали.
 *
 * Файл держим отдельным и зависящим только от базы: иначе `leads.ts` и
 * `create-order.ts` начинают ссылаться друг на друга по кругу.
 */
import { supabase } from '@/utils/supabase';
import { addClientPhones, findOrCreateOwnClient } from './own-client';
import { itemLabel, managerValue, moneyValue, statusName, statusValue, writeOwnHistory } from './history-write';

/**
 * С какого номера идут наши строки заказов. `orders.id` у приехавших — это
 * идентификатор RetailCRM (сейчас ~55 тысяч), 900 млн он не достигнет никогда.
 */
export const OWN_ID_BASE = 900_000_000;
/** База человеческого номера своего заказа: 900001, 900002… */
export const OWN_NUMBER_BASE = 900_000;

/**
 * Юрлицо (магазин) новых своих заказов — ООО «ЗМК» (Точка Банк), решение
 * владельца 05.10.2026.
 *
 * Раньше здесь стоял собственный код `own-crm`, которого нет в справочнике
 * витрин. В карточке такое значение не переводилось на человеческий язык, и
 * менеджер видел слагом чужое имя вместо своего юрлица; реквизиты, расчётный
 * счёт и НДС из него тоже не выводятся.
 *
 * Это значение по умолчанию: юрлицо выбирается в форме нового заказа и
 * меняется в карточке (просьба Евгении Матвеевой 16.10.2026 — в форме выбора
 * юрлица не было вовсе, и заказ ПОБТ приходилось переделывать).
 */
export const OWN_SITE = 'zmktlt-ru';

/**
 * Юрлицо нового заказа, если менеджер его не выбрал, — из настроек.
 *
 * Доработка №95 (Елена Парфёнова 18.11.2026): продажи на ПОБТ в приоритете,
 * новый заказ должен заводиться на него сам. Решение владельца 23.11.2026 —
 * переключатель в настройках юрлиц (`legal_entities.default_for_new_orders`),
 * а не правка кода: приоритет меняется решением.
 *
 * `OWN_SITE` остаётся только на случай, когда в настройках не отмечено ни
 * одно действующее юрлицо, — заказ без юрлица завести нельзя.
 */
export async function defaultOrderSite(): Promise<string> {
    const { data } = await supabase
        .from('legal_entities')
        .select('site_code')
        .eq('default_for_new_orders', true)
        .eq('active', true)
        .maybeSingle();

    const site = String((data as any)?.site_code ?? '').trim();
    return site || OWN_SITE;
}

/**
 * Номера для позиций, которые добавили мы.
 *
 * `order_items.id` — общий на все заказы первичный ключ, и у позиций RetailCRM
 * он уже дошёл до 106 857 и растёт. Если нумеровать свои позиции с единицы,
 * триггер состава по `ON CONFLICT (id)` перепишет чужую позицию и перевесит её
 * на наш заказ. Считать от номера заказа тоже нельзя: у забранного заказа
 * RetailCRM номер маленький, и арифметика уезжает в чужой диапазон. Поэтому
 * номера выдаёт отдельный счётчик `own_order_item_seq`.
 */
export async function ownItemIds(count: number): Promise<number[]> {
    if (count <= 0) {
        return [];
    }

    const { data, error } = await supabase.rpc('next_own_order_item_ids', { count_needed: count });
    const ids = ((data ?? []) as any[]).map((row) => Number(typeof row === 'object' ? Object.values(row)[0] : row));

    if (error || ids.length !== count || ids.some((id) => !Number.isFinite(id))) {
        // Счётчик недоступен — берём от максимума своих позиций, чтобы правка
        // состава не встала совсем. Чужой диапазон всё равно не трогаем.
        const { data: rows } = await supabase
            .from('order_items')
            .select('id')
            .gte('id', OWN_ID_BASE)
            .order('id', { ascending: false })
            .limit(1);
        const start = Number((rows as any[])?.[0]?.id ?? OWN_ID_BASE) + 1;
        return Array.from({ length: count }, (_, index) => start + index);
    }

    return ids;
}

export type CrmLikeOrderResult = {
    success: boolean;
    id: number;
    number: string;
    order: { id: number; number: string; site: string };
    /** Признак для вызывающего: заказ остался у нас. */
    own: true;
};

/** Следующий номер своего заказа: 1001А. Буква — признак нашего заказа. */
/**
 * Номер своего заказа: 900001, 900002…
 *
 * Шесть знаков и девятка в начале — на разряд длиннее номеров RetailCRM (54935),
 * поэтому свой заказ виден сразу и ни с чем не путается. Прежний формат с
 * кириллической «А» («1039А») оказался неудобен: буква мешала в поиске, ломала
 * ссылки и пути в хранилище (решение владельца 02.10.2026).
 */
export async function nextOwnOrderNumber(): Promise<{ number: string; seq: number }> {
    const { data, error } = await supabase.rpc('nextval_own_order_number');

    if (error || data === null || data === undefined) {
        // Счётчик недоступен — считаем от максимума своих строк, чтобы приём
        // заявок не встал из-за номера.
        const { data: rows } = await supabase
            .from('orders')
            .select('id')
            .gte('id', OWN_ID_BASE)
            .order('id', { ascending: false })
            .limit(1);
        const seq = Number((rows as any[])?.[0]?.id ?? OWN_ID_BASE) - OWN_ID_BASE + 1;
        return { number: String(OWN_NUMBER_BASE + seq), seq };
    }

    const seq = Number(data);
    return { number: String(OWN_NUMBER_BASE + seq), seq };
}

/** Работает ли этот менеджер в нашей базе. */
function itemsTotal(items: any[] | undefined): number {
    return (items || []).reduce(
        (sum, item) => sum + (Number(item.initialPrice ?? item.price ?? 0) * Number(item.quantity ?? 0)),
        0,
    );
}

/** Есть ли у нас такая карточка клиента. */
async function existingClientId(id: number): Promise<number | null> {
    const { data } = await supabase.from('clients').select('id').eq('id', id).maybeSingle();
    return data ? Number((data as any).id) : null;
}

/**
 * Записать заказ у нас. `orderData` — тот же объект, который ушёл бы в
 * RetailCRM: колонки и позиции из него разложит тот же триггер, что и для
 * приехавших заказов.
 */
export async function insertOwnOrder(orderData: any, opts: { authorId?: number | null } = {}): Promise<CrmLikeOrderResult> {
    const { number, seq } = await nextOwnOrderNumber();
    // Юрлицо выбрал менеджер в форме заказа; не выбрал — то, что отмечено
    // в настройках юрлиц.
    const site = String(orderData.site ?? '').trim() || await defaultOrderSite();

    /**
     * Клиент заказа — карточка в НАШЕЙ базе.
     *
     * Раньше заявка ссылалась на карточку RetailCRM, которой у нас нет, и в
     * заказе пустовали компания и реквизиты (разбор заказа 1039А, 02.10.2026).
     * Ищем по ИНН, затем по названию с почтой или телефоном, не нашли — заводим
     * свою. В RetailCRM такие карточки не уходят.
     */
    const contragent = orderData.contragent || {};
    const customerHints = {
        inn: contragent.INN || orderData.inn || null,
        companyName: contragent.legalName || orderData.companyName || orderData.customer?.nickName || null,
        email: orderData.email || null,
        phone: orderData.phone || (orderData.phones || [])[0]?.number || null,
        contactName: [orderData.firstName, orderData.lastName].filter(Boolean).join(' ') || null,
        // Карточка заводится на того, кто ведёт заказ: клиент не должен
        // оставаться ничьим (разбор 16.10.2026).
        managerId: orderData.managerId ?? null,
    };
    /**
     * Карточку выбрал человек (новый заказ из письма по старому заказу) —
     * берём её как есть. Поиск по подсказкам здесь вреден: без ИНН и названия
     * он заводил бы клиенту вторую карточку по одной почте.
     */
    const chosenId = Number(orderData.customer?.id);
    const chosen = chosenId > 0 ? await existingClientId(chosenId) : null;
    const client = chosen
        ? { id: chosen, created: false }
        : await findOrCreateOwnClient(customerHints);
    const itemIds = await ownItemIds((orderData.items || []).length);
    const id = OWN_ID_BASE + seq;
    const total = itemsTotal(orderData.items);

    const payload = {
        ...orderData,
        id,
        number,
        site,
        // Клиента карточка читает из `customer.id` — закон проекта.
        ...(client
            ? {
                customer: {
                    ...(orderData.customer || {}),
                    id: client.id,
                    type: 'customer_corporate',
                    ...(customerHints.companyName ? { nickName: customerHints.companyName } : {}),
                },
            }
            : {}),
        createdAt: orderData.createdAt || new Date().toISOString().slice(0, 19).replace('T', ' '),
        currency: orderData.currency || 'RUB',
        totalSumm: orderData.totalSumm ?? total,
        summ: orderData.summ ?? total,
        // Позициям нужны номера в нашем диапазоне и название в `offer`: карточка,
        // документы и состав читают именно `offer.name`.
        items: (orderData.items || []).map((item: any, index: number) => ({
            ...item,
            id: item.id ?? itemIds[index],
            price: item.price ?? item.initialPrice ?? 0,
            offer: item.offer?.name
                ? item.offer
                : { ...(item.offer || {}), name: item.productName || item.name || 'Позиция' },
        })),
        customFields: orderData.customFields || {},
    };

    /**
     * Телефоны кладём и в колонки, не только внутрь `raw_payload`.
     *
     * У приехавших из RetailCRM заказов колонки `phone` и `customer_phones`
     * заполняет перенос, и поиск в списке заказов ищет именно по ним. Свои
     * заказы их не заполняли, и заказ нельзя было найти по номеру телефона —
     * клиент звонит, не помня номера заказа, а список отвечает «под этот фильтр
     * заказов нет» (Ирина Гордеева и Евгения Матвеева, 06.10.2026).
     */
    const orderPhone = payload.phone || (payload.phones || [])[0]?.number || null;
    const additionalPhone = (payload as any).additionalPhone || null;
    const allPhones = Array.from(new Set([
        orderPhone,
        additionalPhone,
        ...(payload.phones || []).map((item: any) => item?.number),
    ].filter(Boolean).map(String)));

    const { error } = await supabase.from('orders').insert({
        id,
        order_id: id,
        number,
        site,
        status: orderData.status || 'novyi-1',
        manager_id: orderData.managerId ?? null,
        is_own: true,
        created_at: new Date().toISOString(),
        phone: orderPhone,
        additionalPhone,
        customer_phones: allPhones.length ? allPhones : null,
        /**
         * Клиента пишем и в колонку, не только внутрь `raw_payload`.
         *
         * У приехавших заказов `orders.customer` заполняет перенос, и по этой
         * колонке читается всё: карточка заказа, фильтр по клиенту, сверка
         * номеров телефонов, группы компаний. Свои заказы её не заполняли —
         * карточка клиента заводилась и телефон в неё попадал, но заказ с ней
         * связан не был: 90 своих заказов из 121 показывали пустого покупателя,
         * а номер из заказа не вёл в карточку (разбор 08.10.2026).
         */
        customer: (payload as any).customer ?? null,
        raw_payload: payload,
    });

    if (error) {
        throw new Error(`Не удалось завести заказ у нас: ${error.message}`);
    }

    /**
     * Телефон заказа дописываем в карточку клиента.
     *
     * Номер вписал человек — это проверенный телефон клиента, и в карточке он
     * обязан быть: из реестра звонков звонят только по номерам карточки. До
     * 08.10.2026 телефон получала только НОВАЯ карточка, а найденная по ИНН
     * оставалась без него (заказ 900096).
     */
    if (client) {
        await addClientPhones(client.id, allPhones);
    }

    // История с первой секунды: создание заказа — это уже событие, как в
    // RetailCRM (требование владельца 02.10.2026). Пишем статус, менеджера,
    // сумму и состав — то же, что показывает их история нового заказа.
    const managerId = orderData.managerId ? Number(orderData.managerId) : null;
    await writeOwnHistory(
        id,
        [
            // Статус в историю — кодом и названием (`statusValue`), а не одним
            // названием: по коду расчёт зарплаты ищет вход заказа в
            // производство, а вечерний отчёт РОПа — счета и продажи дня.
            // Здесь годами писалось одно название «Новый» — 12 324 строки, на
            // которых вечерний отчёт падал с «invalid input syntax for type json».
            { field: 'status', newValue: await statusValue(payload.status || 'novyi-1') },
            ...(managerId ? [{ field: 'manager', newValue: managerValue(managerId) }] : []),
            ...(payload.orderMethod ? [{ field: 'order_method', newValue: String(payload.orderMethod) }] : []),
            ...(payload.customerComment ? [{ field: 'customer_comment', newValue: String(payload.customerComment) }] : []),
            ...(payload.managerComment ? [{ field: 'manager_comment', newValue: String(payload.managerComment) }] : []),
            ...(payload.items || []).map((item: any) => ({
                field: 'order_product',
                newValue: itemLabel({
                    name: item.offer?.name || item.productName,
                    quantity: item.quantity,
                    price: item.price ?? item.initialPrice,
                }),
            })),
            { field: 'summ', newValue: moneyValue(payload.totalSumm ?? total) },
        ],
        opts.authorId ?? managerId,
    );

    return { success: true, id, number, order: { id, number, site: payload.site }, own: true };
}

/**
 * Единственная дверь для новой заявки от любой службы: заказ заводится у нас.
 * Оставлена отдельной функцией, чтобы потоки звали её, а не `insertOwnOrder`
 * напрямую — и чтобы правка «куда заводить» жила в одном месте.
 */
export async function routeNewOrder(orderData: any): Promise<CrmLikeOrderResult> {
    return insertOwnOrder(orderData);
}
