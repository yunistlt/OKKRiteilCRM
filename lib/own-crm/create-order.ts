/**
 * Создание заказа менеджером из нашего интерфейса.
 *
 * Заказ заводится у нас (`insertOwnOrder`) и остаётся здесь: производство,
 * зарплата, ОКК и боты читают нашу базу. До 15.10.2026 заказ уходил в
 * RetailCRM, если менеджер ещё не был переведён на свою CRM; теперь переведены
 * все службы, и такой развилки нет.
 */
import { supabase } from '@/utils/supabase';
import { itemTotalWithDiscount, orderTotals } from './discount';
import { assignManagerForNewOrder } from './assign-manager';
import { clientHintsForOrder } from './lead-client';
import { insertOwnOrder } from './own-order-insert';
import { sellerOptions } from './documents';

export type NewOrderItem = {
    /** Название позиции — то, что увидит клиент в счёте. */
    name: string;
    quantity: number;
    /** Цена за единицу до скидки. */
    price: number;
    /** Скидка рублями на единицу — как `discountManualAmount` в RetailCRM. */
    discountAmount?: number | null;
    /** Скидка процентом от цены единицы — как `discountManualPercent`. */
    discountPercent?: number | null;
    /** Артикул с сайта, если позицию выбрали из каталога. */
    article?: string | null;
    /** Идентификатор товара на сайте — по нему сверяем цену и строим ссылку. */
    xmlId?: string | null;
    /** То же id сайта, явно: уходит в `offer.externalId`, как у RetailCRM. */
    siteId?: string | null;
};

export type NewOrder = {
    /**
     * Оставить заказ за менеджером по развитию клиентов, если он указан.
     * Ставит только обработчик, который убедился, что заказ заводит сам этот
     * менеджер (lib/sales-roles.ts).
     */
    allowClientDev?: boolean;
    /** Покупатель в RetailCRM, если уже известен. */
    customerId?: number | null;
    contactName?: string | null;
    phone?: string | null;
    email?: string | null;
    companyName?: string | null;
    inn?: string | null;
    items: NewOrderItem[];
    managerId?: number | null;
    /** Код статуса; по умолчанию «Новая». */
    statusCode?: string | null;
    customerComment?: string | null;
    managerComment?: string | null;
    /**
     * Наше юрлицо-продавец (магазин). От него идут реквизиты, расчётный счёт и
     * НДС. Не выбрано — заказ заводится на юрлицо по умолчанию.
     */
    site?: string | null;
    /** Разовая скидка на заказ, рублями. */
    discountAmount?: number | null;
    /** Разовая скидка на заказ, процентом. */
    discountPercent?: number | null;
    /**
     * Письмо, из которого заведён заказ (кнопка «Создать новый заказ» в окне
     * письма). Ложится в заказ, чтобы второй щелчок не завёл дубль.
     */
    sourceEmailId?: string | null;
    /** Поля заказа сразу при создании, например дата следующего контакта. */
    customFields?: Record<string, unknown> | null;
    /**
     * Кто завёл заказ, если это не его менеджер: в истории создание подпишется
     * им (менеджер по развитию заводит заказ на менеджера клиента).
     */
    authorId?: number | null;
};

export type CreatedOrder = { id: number; number: string; site: string };

const DEFAULT_STATUS = 'novyi-1';

/**
 * Менеджер, которого RetailCRM примет.
 *
 * У наших внутренних учёток бывает номер менеджера, которого в RetailCRM нет:
 * у админской стоит 999 «Системный Администратор», и заказ от неё не
 * создавался вовсе — CRM отвечала «User with code=999 does not exist»
 * (поймано 30.09.2026). Проверяем по справочнику менеджеров: настоящие приехали
 * из CRM и у них заполнены исходные данные.
 */
export async function usableManagerId(managerId: number | null | undefined): Promise<number | null> {
    if (!managerId) {
        return null;
    }

    const { data } = await supabase
        .from('managers')
        .select('id, active, raw_data')
        .eq('id', managerId)
        .maybeSingle();

    const known = data && (data as any).raw_data && (data as any).active !== false;
    return known ? Number(managerId) : null;
}

/** Сумма позиции с учётом количества и скидки — считаем сами, чтобы показать человеку. */
export function itemTotal(item: NewOrderItem): number {
    return itemTotalWithDiscount(item);
}

/** Сумма заказа: позиции со скидками, минус разовая скидка, плюс доставка. */
export function orderTotal(
    items: NewOrderItem[],
    options: { discountAmount?: number | null; discountPercent?: number | null; deliveryCost?: number | null } = {},
): number {
    return orderTotals(items, options).total;
}

/** Проверка до отправки: что не так с заказом, человеческим языком. */
export function validateNewOrder(order: NewOrder): string[] {
    const problems: string[] = [];

    // Позиций может не быть: заявка приходит до просчёта — менеджер заводит её
    // сразу после звонка, а состав добавляет, когда посчитает (решение владельца
    // 02.10.2026, то же правило, что и при сохранении карточки).

    order.items.forEach((item, index) => {
        if (!item.name?.trim()) {
            problems.push(`Позиция ${index + 1}: не указано название`);
        }
        if (!(Number(item.quantity) > 0)) {
            problems.push(`Позиция ${index + 1}: количество должно быть больше нуля`);
        }
        if (Number(item.price) < 0) {
            problems.push(`Позиция ${index + 1}: цена не может быть отрицательной`);
        }
    });

    if (!order.customerId && !order.phone && !order.email && !order.companyName) {
        problems.push('Не указан клиент: нужен хотя бы телефон, почта или название компании');
    }

    return problems;
}

/** Завести заказ. Возвращает номер, который можно показать клиенту. */
export async function createManagerOrder(order: NewOrder): Promise<CreatedOrder> {
    const problems = validateNewOrder(order);
    if (problems.length) {
        throw new Error(problems.join('; '));
    }

    // У заявки обязательно есть менеджер (требование владельца 02.10.2026):
    // если учётка не даёт годного (у админской номер 999, которого в CRM нет),
    // выбираем так же, как автоприём почты, а не создаём заказ-сироту.
    const assignment = await assignManagerForNewOrder({
        managerId: order.managerId,
        email: order.email,
        phone: order.phone,
        allowClientDev: order.allowClientDev === true,
    });
    const managerId = assignment.managerId;

    // Заказ заводится у нас всегда (решение владельца 15.10.2026): RetailCRM —
    // архив на чтение, туда не уходит ни заказ, ни карточка клиента.

    const orderData: any = {
        status: order.statusCode || DEFAULT_STATUS,
        firstName: order.contactName || order.companyName || 'Клиент',
        items: order.items.map((item) => ({
            productName: item.name.trim(),
            initialPrice: Number(item.price) || 0,
            quantity: Number(item.quantity),
            ...(item.xmlId || item.article
                ? { offer: { ...(item.xmlId ? { xmlId: item.xmlId } : {}), ...(item.article ? { article: item.article } : {}) } }
                : {}),
        })),
        source: { source: 'crm-manager' },
    };

    /**
     * Юрлицо, выбранное менеджером в форме. Пустое не передаём — иначе затрём
     * значение по умолчанию пустотой.
     *
     * Код сверяем со справочником витрин: от юрлица идут реквизиты, счёт и
     * НДС, и заказ на несуществующем юрлице молча остался бы без них. Если сам
     * справочник не ответил (пустой список), берём то, что выбрал человек: не
     * заводить заказ из-за недоступного справочника хуже.
     */
    if (order.site) {
        const known = await sellerOptions().catch(() => []);
        if (known.length && !known.some((option) => option.code === order.site)) {
            throw new Error('Выбранного юрлица нет в справочнике — обновите страницу и выберите заново.');
        }
        orderData.site = order.site;
    }

    if (order.phone) orderData.phone = order.phone;
    if (order.email) orderData.email = order.email;
    if (order.customerComment) orderData.customerComment = order.customerComment;
    if (order.managerComment) orderData.managerComment = order.managerComment;
    orderData.managerId = managerId;
    if (order.sourceEmailId) orderData.sourceEmailId = order.sourceEmailId;
    if (order.customFields) orderData.customFields = order.customFields;
    // Карточка клиента: выбранная человеком — как есть, иначе её найдут или
    // заведут по ИНН и названию при записи заказа.
    if (order.customerId) {
        orderData.customer = {
            id: order.customerId,
            type: 'customer_corporate',
            ...(order.companyName ? { nickName: order.companyName } : {}),
        };
    } else {
        Object.assign(orderData, clientHintsForOrder({
            inn: order.inn,
            legalName: order.companyName,
            companyName: order.companyName,
            contactName: order.contactName,
        }));
    }

    const own = await insertOwnOrder({ ...orderData, managerId }, { authorId: order.authorId });
    return { id: own.id, number: own.number, site: own.order.site };
}
