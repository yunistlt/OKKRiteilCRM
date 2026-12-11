/**
 * Новый заказ из письма.
 *
 * Клиент пишет в ветке старого заказа, а просит уже новое: «участвуем в новом
 * конкурсе, снова интересует…» (письмо apm@1sm.ru 10.12.2026 по заказу 54193).
 * Кнопка «Создать новый заказ» в окне письма заводит заказ тому же клиенту и
 * переносит письмо в него.
 *
 * Заказ заводится той же дверью, что и форма нового заказа
 * (`createManagerOrder`): второго способа создания заказа нет.
 *
 * Откуда что берётся:
 * - карточка клиента — из старого заказа;
 * - менеджер — тот, кто ведёт старый заказ; уволен или выключен — тот, на кого
 *   разобрано письмо; дальше общее распределение (заказ без менеджера не
 *   заводится — закон проекта);
 * - почта и имя — отправитель письма; телефон — из старого заказа, только если
 *   письмо от того же человека (иначе это чужой номер).
 *
 * Письмо у нас привязано к одному заказу (`created_crm_order_number`), поэтому
 * оно ПЕРЕЕЗЖАЕТ в новый заказ: просьба о новом заказе — переписка нового
 * заказа. Если в теме стоит тег старого заказа «[#2/54193]», старый заказ
 * продолжит видеть письмо по тегу — так устроена переписка заказа.
 */
import { supabase } from '@/utils/supabase';
import { taggedOrderNumber } from '@/lib/email/order-tag';
import { createManagerOrder, usableManagerId, type NewOrder } from './create-order';
import { resolveOrderRef } from './order-ref';

export type EmailForOrder = {
    id: string;
    subject: string | null;
    fromEmail: string | null;
    fromName: string | null;
    receivedAt: string | null;
    assignedManagerId: number | null;
};

export type SourceOrder = {
    number: string;
    managerId: number | null;
    customerId: number | null;
    companyName: string | null;
    email: string | null;
    phone: string | null;
    contactName: string | null;
};

const text = (value: unknown): string | null => {
    const s = typeof value === 'string' ? value.trim() : '';
    return s || null;
};

const sameAddress = (a: string | null, b: string | null) =>
    Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

const formatDay = (value: string | null) =>
    value ? new Date(value).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }) : null;

/** Что уйдёт в `createManagerOrder`. Без базы — проверяется тестом. */
export function newOrderFromEmail(letter: EmailForOrder, source: SourceOrder | null): NewOrder {
    const sameSender = Boolean(source && sameAddress(letter.fromEmail, source.email));
    const day = formatDay(letter.receivedAt);

    return {
        customerId: source?.customerId ?? null,
        companyName: source?.companyName ?? null,
        contactName: letter.fromName || (sameSender ? source?.contactName ?? null : null),
        email: letter.fromEmail,
        phone: sameSender ? source?.phone ?? null : null,
        managerId: source?.managerId ?? letter.assignedManagerId ?? null,
        items: [],
        managerComment: [
            `Заведён из письма ${letter.fromEmail || 'клиента'}`,
            day ? `от ${day}` : null,
            letter.subject ? `«${letter.subject}»` : null,
            source ? `— письмо пришло в переписку заказа №${source.number}` : null,
        ].filter(Boolean).join(' '),
        sourceEmailId: letter.id,
    };
}

/** Старый заказ письма: карточка, менеджер и контакты. */
async function loadSourceOrder(number: string | null): Promise<SourceOrder | null> {
    if (!number) return null;
    const ref = await resolveOrderRef(number);
    if (!ref) return null;

    const { data: row } = await supabase
        .from('orders')
        .select('number, manager_id, customer, phone, raw_payload')
        .eq('id', ref.id)
        .maybeSingle();
    if (!row) return null;

    const order = row as any;
    const customerId = Number(order.customer?.id) > 0 ? Number(order.customer.id) : null;
    let companyName = text(order.customer?.nickName);
    if (customerId && !companyName) {
        const { data: card } = await supabase
            .from('clients')
            .select('company_name')
            .eq('id', customerId)
            .maybeSingle();
        companyName = text((card as any)?.company_name);
    }

    return {
        number: String(order.number ?? ref.number),
        managerId: Number(order.manager_id) > 0 ? Number(order.manager_id) : null,
        customerId,
        companyName,
        email: text(order.raw_payload?.email) ?? text(order.customer?.email),
        phone: text(order.phone) ?? text(order.raw_payload?.phone),
        contactName: [text(order.raw_payload?.firstName), text(order.raw_payload?.lastName)].filter(Boolean).join(' ') || null,
    };
}

export class OrderFromEmailError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

export type OrderFromEmailResult = { number: string; previousNumber: string | null };

export async function createOrderFromEmail(emailId: string, who: string): Promise<OrderFromEmailResult> {
    const { data } = await supabase
        .from('incoming_emails')
        .select('id, subject, from_email, from_name, received_at, assigned_manager_id, created_crm_order_number')
        .eq('id', emailId)
        .maybeSingle();
    if (!data) throw new OrderFromEmailError('Письмо не найдено', 404);
    const row = data as any;

    const currentNumber = text(row.created_crm_order_number) ?? taggedOrderNumber(row.subject);

    // Второй щелчок не заводит дубль: письмо уже лежит в заказе, заведённом из него.
    if (row.created_crm_order_number) {
        const ref = await resolveOrderRef(row.created_crm_order_number);
        if (ref) {
            const { data: current } = await supabase
                .from('orders')
                .select('raw_payload')
                .eq('id', ref.id)
                .maybeSingle();
            if (String((current as any)?.raw_payload?.sourceEmailId ?? '') === String(row.id)) {
                throw new OrderFromEmailError(`Заказ из этого письма уже создан: №${ref.number}`, 409);
            }
        }
    }

    const letter: EmailForOrder = {
        id: String(row.id),
        subject: text(row.subject),
        fromEmail: text(row.from_email),
        fromName: text(row.from_name),
        receivedAt: row.received_at ?? null,
        assignedManagerId: Number(row.assigned_manager_id) > 0 ? Number(row.assigned_manager_id) : null,
    };
    const source = await loadSourceOrder(currentNumber);

    // Менеджер старого заказа ушёл — заказ получает тот, на кого разобрано письмо.
    const draft = newOrderFromEmail(letter, source);
    if (!(await usableManagerId(draft.managerId))) {
        draft.managerId = await usableManagerId(letter.assignedManagerId);
    }

    let created;
    try {
        created = await createManagerOrder(draft);
    } catch (error: any) {
        throw new OrderFromEmailError(String(error?.message || error), 502);
    }

    const { error } = await supabase
        .from('incoming_emails')
        .update({
            created_crm_order_number: created.number,
            created_crm_order_id: created.id,
            linked_order_id: created.id,
            reasoning: source
                ? `Новый заказ из письма (${who}); было в заказе №${source.number}`
                : `Новый заказ из письма (${who})`,
            updated_at: new Date().toISOString(),
        })
        .eq('id', letter.id);
    if (error) {
        throw new OrderFromEmailError(
            `Заказ №${created.number} заведён, но письмо к нему не перенеслось: ${error.message}`,
            500,
        );
    }

    return { number: created.number, previousNumber: source?.number ?? null };
}
