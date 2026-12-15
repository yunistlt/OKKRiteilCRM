/**
 * Письма Елены посетителю сайта: напоминание о себе и список просмотренных
 * товаров. В журнал писем заказа они не пишутся — читаем из её же записей.
 */
import { supabase } from '@/utils/supabase';
import { letterMarks, type LetterMarks } from '@/lib/email/letter-marks';

export type ElenaLetter = {
    id: string;
    title: string;
    subject: string;
    to: string | null;
    at: string | null;
    marks: LetterMarks | null;
};

/** Письма по диалогам виджета, свежие сверху. Бросает, если база не ответила. */
export async function loadElenaLetters(sessionIds: string[]): Promise<ElenaLetter[]> {
    if (!sessionIds.length) return [];
    const [reminders, wishlists] = await Promise.all([
        supabase.from('lead_reminders')
            .select('id, recipient_email, sent_at, tracked, opened_at, catalog_at')
            .in('session_id', sessionIds).eq('type', 'reactivation').eq('status', 'sent'),
        supabase.from('widget_wishlist_requests')
            .select('id, email, created_at, tracked, opened_at, catalog_at')
            .in('session_id', sessionIds).eq('status', 'sent')
            .order('created_at', { ascending: false }).limit(20),
    ]);
    const error = reminders.error ?? wishlists.error;
    if (error) throw new Error(error.message);

    return [
        ...(reminders.data ?? []).map((r: any) => ({ id: r.id, title: 'Напоминание о себе', subject: 'Мы всё ещё здесь — ЗМК', to: r.recipient_email, at: r.sent_at, marks: letterMarks(r) })),
        ...(wishlists.data ?? []).map((r: any) => ({ id: r.id, title: 'Список просмотренных товаров', subject: 'Ваш список просмотренных товаров ЗМК', to: r.email, at: r.created_at, marks: letterMarks(r) })),
    ].sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
}

/** Письма Елены клиенту этого заказа. Не бросает: без них переписка всё равно откроется. */
export async function loadElenaLettersByOrder(orderId: number | null): Promise<ElenaLetter[]> {
    if (orderId === null) return [];
    try {
        const { data } = await supabase.from('widget_sessions').select('id').eq('crm_order_id', orderId).limit(20);
        return await loadElenaLetters((data ?? []).map((s: any) => s.id));
    } catch (e: any) {
        console.warn('[elena-letters] письма не загрузились:', e?.message ?? e);
        return [];
    }
}
