/**
 * Письма клиентов — сразу в «Мой день».
 *
 * Ирина Гордеева, 15.12.2026: «чтобы входящие письма по действующим заказам
 * или прошедшим сразу тоже приходили, как задачи в Мой день, чтобы не
 * пропустить, сразу ответить клиенту». До этого письмо попадало в день только
 * следующим утром, по три на менеджера и только по заказам в работе.
 *
 * Берём ответы клиентов по заказам менеджера с начала прошлого рабочего дня.
 * Более старые письма без ответа по-прежнему добавляет утренний план ИИ-РОПа
 * (`loadUnansweredMailTasks`). Рекламации, производство и доставка менеджеру не
 * идут (правило 5 «Моего дня»): их ведут специалист и логист.
 *
 * Ответ — только письмо: комментарий в заказе ответом не считается.
 */
import { supabase } from '@/utils/supabase';
import { isNoReplySender } from '@/lib/email/classify';
import { stripOrderThreadTag } from '@/lib/email-subject';
import { OUR_MAIL_DOMAIN } from '@/lib/order-mail/recipients';
import { loadMissedSettings } from '@/lib/sales-rop/missed-calls';
import { isWorkingDay, type WorkCalendar } from '@/lib/sales-rop/workdays';

export type MailLetter = { orderNumber: string; receivedAt: string; subject: string | null; from: string | null };

/** Письмо клиента, на которое ждут ответа (answeredAt = null) или уже ответили сегодня. */
export type MailTask = { orderNumber: string; receivedAt: string; subject: string; answeredAt: string | null };

/** Начало прошлого рабочего дня: пятничное письмо в понедельник ещё свежее. */
export function mailSince(date: string, cal: WorkCalendar): string {
    const d = new Date(`${date}T12:00:00Z`);
    for (let i = 0; i < 30; i += 1) {
        d.setUTCDate(d.getUTCDate() - 1);
        if (isWorkingDay(d.toISOString().slice(0, 10), cal)) break;
    }
    return new Date(`${d.toISOString().slice(0, 10)}T00:00:00+03:00`).toISOString();
}

/** Пишет клиент, а не наш сотрудник и не робот. */
export function isClientLetter(from: string | null): boolean {
    const address = String(from ?? '').trim().toLowerCase();
    return address.includes('@') && !address.endsWith(`@${OUR_MAIL_DOMAIN}`) && !isNoReplySender(address);
}

/**
 * По заказу — одна задача, по последнему письму клиента. Ответили сегодня —
 * задача остаётся в сделанном; ответили раньше — её нет.
 */
export function mailTasks(letters: MailLetter[], sent: Array<{ orderNumber: string; at: string }>, dayFrom: string): MailTask[] {
    const ms = (v: string) => new Date(v).getTime();
    const last = new Map<string, MailLetter>();
    for (const l of letters) {
        if (!isClientLetter(l.from)) continue;
        const seen = last.get(l.orderNumber);
        if (!seen || ms(l.receivedAt) > ms(seen.receivedAt)) last.set(l.orderNumber, l);
    }
    const out: MailTask[] = [];
    for (const l of Array.from(last.values())) {
        const answeredAt = sent
            .filter((s) => s.orderNumber === l.orderNumber && ms(s.at) > ms(l.receivedAt))
            .map((s) => s.at)
            .sort((a, b) => ms(a) - ms(b))[0] ?? null;
        if (answeredAt && ms(answeredAt) < ms(dayFrom)) continue;
        out.push({ orderNumber: l.orderNumber, receivedAt: l.receivedAt, subject: stripOrderThreadTag(l.subject ?? '').trim(), answeredAt });
    }
    return out.sort((a, b) => ms(a.receivedAt) - ms(b.receivedAt));
}

/**
 * Нагрузка: четыре коротких запроса по индексам (писем за два дня — около
 * сотни), только при открытом «Моём дне», раз в 20 с.
 */
export async function loadMailTasks(p: {
    managerId: number;
    date: string;
    dayFrom: string;
    now: Date;
    calendar: WorkCalendar;
    orderColumns: string;
}): Promise<Array<{ task: MailTask; order: any }>> {
    const { data: rows, error } = await supabase
        .from('incoming_emails')
        .select('created_crm_order_number, received_at, subject, from_email')
        .eq('email_type', 'reply_thread')
        .not('created_crm_order_number', 'is', null)
        .gte('received_at', mailSince(p.date, p.calendar))
        .lte('received_at', p.now.toISOString())
        .limit(1000);
    if (error) throw new Error(`письма клиентов не загрузились: ${error.message}`);
    const letters: MailLetter[] = ((rows ?? []) as any[]).map((r) => ({
        orderNumber: String(r.created_crm_order_number),
        receivedAt: String(r.received_at),
        subject: r.subject ?? null,
        from: r.from_email ?? null,
    })).filter((l) => isClientLetter(l.from));
    if (!letters.length) return [];

    const [{ data: orders, error: ordersError }, settings] = await Promise.all([
        supabase
            .from('orders')
            .select(p.orderColumns)
            .eq('manager_id', p.managerId)
            .is('crm_deleted_at', null)
            .in('number', Array.from(new Set(letters.map((l) => l.orderNumber)))),
        loadMissedSettings(),
    ]);
    if (ordersError) throw new Error(`заказы писем не загрузились: ${ordersError.message}`);
    const notSales = (status: unknown) => settings.bot.complaintStatuses.has(String(status)) || settings.bot.shippingStatuses.has(String(status));
    const mine = new Map(((orders ?? []) as any[]).filter((o) => !notSales(o.status)).map((o) => [String(o.number), o]));
    if (!mine.size) return [];

    const own = letters.filter((l) => mine.has(l.orderNumber));
    const numbers = Array.from(mine.keys());
    const since = own.map((l) => l.receivedAt).sort()[0];
    // Ответить могли из карточки заказа или прямо из ящика.
    const [card, box] = await Promise.all([
        supabase.from('order_email_sends').select('order_number, created_at').in('order_number', numbers).gte('created_at', since).lte('created_at', p.now.toISOString()).limit(1000),
        supabase.from('outgoing_emails').select('order_number, sent_at').in('order_number', numbers).gte('sent_at', since).lte('sent_at', p.now.toISOString()).limit(1000),
    ]);
    if (card.error || box.error) throw new Error(`наши письма не загрузились: ${(card.error ?? box.error)?.message}`);
    const sent = [
        ...((card.data ?? []) as any[]).map((r) => ({ orderNumber: String(r.order_number), at: String(r.created_at) })),
        ...((box.data ?? []) as any[]).map((r) => ({ orderNumber: String(r.order_number), at: String(r.sent_at) })),
    ];
    return mailTasks(own, sent, p.dayFrom).map((task) => ({ task, order: mine.get(task.orderNumber) }));
}
