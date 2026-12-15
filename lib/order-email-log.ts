/**
 * Реестр исходящих писем по заказу (таблица order_email_sends) — для идемпотентности
 * отправки: не дать задвоить одно и то же письмо даже после перезагрузки страницы.
 */
import { supabase } from '@/utils/supabase';
import { resolveOrderRef } from '@/lib/own-crm/order-ref';

export interface OrderEmailSend {
    created_at: string;
    to_email: string;
    subject: string;
    message_id: string | null;
    sent_by: string | null;
}

/**
 * Письмо, уже отправленное с этим ключом браузера.
 *
 * Ключ рождается при открытии письма и живёт до успешной отправки. Если он
 * уже в журнале — письмо ушло, и второе нажатие «Отправить» (или повтор
 * запроса) ничего отправлять не должно.
 */
export async function findSendByClientKey(clientKey: string): Promise<OrderEmailSend | null> {
    const key = String(clientKey ?? '').trim();
    if (!key) return null;

    const { data } = await supabase
        .from('order_email_sends')
        .select('created_at, to_email, subject, message_id, sent_by')
        .eq('client_key', key)
        .maybeSingle();

    return (data as OrderEmailSend) || null;
}

/** Последняя отправка письма по заказу (по номеру), либо null. */
export async function getLastOrderEmailSend(orderNumber: string): Promise<OrderEmailSend | null> {
    const { data } = await supabase
        .from('order_email_sends')
        .select('created_at, to_email, subject, message_id, sent_by')
        .eq('order_number', orderNumber)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
    return (data as OrderEmailSend) || null;
}

/** Фиксирует факт успешной отправки письма по заказу. Не бросает — журнал не критичен для отправки. */
export async function recordOrderEmailSend(rec: {
    orderNumber: string;
    orderId?: number | null;
    toEmail: string;
    subject: string;
    messageId?: string | null;
    appendedToSent: boolean;
    sentBy?: string | null;
    /** Тело письма: сохраняем сразу, иначе до прихода синка «Отправленных» текста нет. */
    bodyHtml?: string | null;
    bodyText?: string | null;
    /** Ключ письма от браузера — по нему узнаём повтор того же нажатия. */
    clientKey?: string | null;
    /** Копия и скрытая копия — чтобы в переписке было видно, кто ещё получил письмо. */
    cc?: string[] | null;
    bcc?: string[] | null;
}): Promise<void> {
    try {
        // Номер заказа есть всегда, а id карточка не передаёт. Без id письмо
        // не засчитывалось касанием в «Моём дне»: у 2 265 из 2 297 отправок
        // order_id был пуст (доработки 104 и 109, 08.12.2026).
        const orderId = rec.orderId ?? (await resolveOrderRef(rec.orderNumber))?.orderId ?? null;
        await supabase.from('order_email_sends').insert({
            body_html: rec.bodyHtml ?? null,
            body_text: rec.bodyText ?? null,
            order_number: rec.orderNumber,
            order_id: orderId,
            to_email: rec.toEmail,
            subject: rec.subject,
            message_id: rec.messageId ?? null,
            tracked: Boolean(rec.messageId),
            appended_to_sent: rec.appendedToSent,
            sent_by: rec.sentBy ?? null,
            client_key: rec.clientKey ?? null,
            cc_emails: rec.cc?.length ? rec.cc : null,
            bcc_emails: rec.bcc?.length ? rec.bcc : null,
        });
    } catch (e: any) {
        console.warn('[order-email-log] запись не удалась:', e?.message || e);
    }
}
