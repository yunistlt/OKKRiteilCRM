/**
 * ИНН клиента обязателен на сделке: без него нельзя дойти до договора и счёта.
 *
 * Решение владельца 04.10.2026. Корень проблемы: ЦехУспех ищет заказчика только
 * по ИНН (завод работает с юрлицами, дубли по ИНН запрещены), и заказ без ИНН
 * застревал уже на входе в производство — когда менеджер считал работу сделанной.
 *
 * Поэтому проверяем раньше, на переходе в «Договор на согласовании» и «Счёт на
 * оплате»: до этих статусов ИНН должен быть известен. Заодно менеджеру ставится
 * задача уточнить ИНН, чтобы требование не превратилось в тупик.
 */
import { supabase } from '@/utils/supabase';

/** Статусы, до которых ИНН обязателен. Имена берём из справочника, коды — отсюда. */
export const INN_REQUIRED_STATUSES = ['raschet', 'prepayed'] as const;

export const INN_GATE_MESSAGE =
    'У клиента не заполнен ИНН. До договора и счёта он обязателен: по ИНН завод находит заказчика, '
    + 'и без него заказ не уйдёт в производство. Уточните ИНН у клиента и внесите его в карточку.';

/** ИНН считается заполненным, если в нём 10 цифр (организация) или 12 (предприниматель). */
export function hasValidInn(raw: unknown): boolean {
    const digits = String(raw ?? '').replace(/\D/g, '');
    return digits.length === 10 || digits.length === 12;
}

/**
 * ИНН заказа. Хозяин ИНН — карточка клиента, в заказе он лишь отражается
 * (уточнение владельца 04.10.2026). Поэтому сперва спрашиваем карточку: там
 * менеджер его и правит, а в заказе может лежать старое значение или пусто.
 *
 * Заказ остаётся запасным источником: у старых заказов из RetailCRM карточки
 * клиента у нас может не быть вовсе, а реквизиты в заказе сохранились.
 */
export async function orderInn(orderId: number): Promise<string | null> {
    const { data: order } = await supabase
        .from('orders')
        .select('raw_payload')
        .eq('order_id', orderId)
        .maybeSingle();

    const payload: any = (order as any)?.raw_payload || {};

    const clientId = payload.customer?.id;
    if (clientId) {
        const { data: client } = await supabase
            .from('clients')
            .select('inn')
            .eq('id', clientId)
            .maybeSingle();
        const fromClient = (client as any)?.inn || null;
        if (hasValidInn(fromClient)) return String(fromClient);
    }

    const fromOrder = payload.contragent?.INN || payload.contragent?.inn || null;
    return hasValidInn(fromOrder) ? String(fromOrder) : null;
}

/**
 * Пометка в комментарии заказа: ИНН не заполнен, повторную покупку не опознать.
 *
 * ЗАКОН владельца 28.10.2026: «ИНН обязателен для идентификации повторной
 * покупки, если нет ИНН — так и написать в комментариях, что надо внести ИНН».
 * Повод: заказ 54744 ООО «ВологдаСкан» ушёл в производство без ИНН и завёлся
 * на вторую карточку клиента — в зарплате это третья покупка того же
 * заказчика, а считалась она первой покупкой нового (доработка №55).
 *
 * Пишем в момент, когда заказ становится покупкой: раньше ворота ИНН стоят
 * только на «Счёте на оплате» и «Договоре на согласовании», а мимо них заказ
 * до производства доходит.
 */
export const INN_PURCHASE_NOTE =
    'ИНН не заполнен. По ИНН система узнаёт, что это тот же заказчик: без него покупка '
    + 'считается покупкой НОВОГО клиента, даже если он покупает не первый раз. '
    + 'Внесите ИНН в карточку клиента.';

/**
 * Ставит менеджеру задачу уточнить ИНН. Повторно не задваивает: одна открытая
 * задача на заказ — иначе список задач завалило бы одинаковыми строками.
 *
 * Задача помечается системной. Раньше она подписывалась именем того, кто в этот
 * момент двигал статус, и в списке выглядела так, будто человек поставил её
 * себе сам.
 */
export async function ensureInnTask(orderNumber: string): Promise<boolean> {
    const title = 'Уточнить у клиента ИНН и внести в карточку';

    const { data: exists } = await supabase
        .from('order_tasks')
        .select('id')
        .eq('order_number', orderNumber)
        .eq('title', title)
        .eq('done', false)
        .maybeSingle();
    if (exists) return false;

    const { error } = await supabase.from('order_tasks').insert({
        order_number: orderNumber,
        title,
        source: 'system',
        created_by: 'Система',
    });
    if (error) {
        console.error('[inn-gate] задача не создалась:', orderNumber, error.message);
        return false;
    }
    return true;
}

/**
 * ЗАКОН владельца 10.12.2026: работаем только с юрлицами, ИНН хранится в
 * карточке клиента. Заказ, кроме статуса «Новый», нельзя сохранить, пока в
 * карточке клиента нет ИНН. ИНН из самого заказа здесь не считается: его
 * хозяин — карточка. Отдельной задачи «заполнить карточку» не ставим:
 * карточки заполняются по ходу обычной работы (владелец 10.12.2026).
 */
export const INN_SAVE_FREE_STATUSES = [
    'novyi-1',
    // Спам закрываем без ИНН: у спама его нет. Отмена — только с ИНН
    // (владелец 10.12.2026). «Дубль заявки» — тоже только с ИНН: по нему
    // видно, на какую заявку это дубль (владелец 11.12.2026).
    'spam-zayavka',
    'dubl-na-priamuiu-zakupku',
] as const;

export const INN_CARD_MESSAGE =
    'Сохранить нельзя: карточка клиента не заполнена — в ней нет ИНН. Мы работаем только с юрлицами. '
    + 'Внесите ИНН в карточку клиента, после этого заказ сохранится. Без ИНН сохраняется только заказ в статусе «Новый».';

/** ИНН из карточки клиента; null — карточки нет или ИНН не заполнен. */
export async function cardInn(clientId: unknown): Promise<string | null> {
    const id = String(clientId ?? '').trim();
    if (!/^\d+$/.test(id)) return null;
    const { data } = await supabase.from('clients').select('inn').eq('id', id).maybeSingle();
    const inn = (data as any)?.inn ?? null;
    return hasValidInn(inn) ? String(inn) : null;
}
