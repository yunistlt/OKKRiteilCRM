/**
 * Оплата пришла — менеджер узнаёт об этом в CRM, а не только в Телеграме.
 *
 * Доработка 107 (Ирина Гордеева, 08.12.2026): «чтобы оповещение об оплате
 * приходило в CRM менеджеру: заказ оплачен и передан в производство. И где не
 * заполнено „Для производства“ — чтобы менеджер сразу видел и внёс».
 *
 * Пишем системную задачу по заказу: она сама попадает в колокольчик и в
 * задачи менеджера заказа, и её закрывают руками — значит, её не пропустить.
 * Сообщение в Телеграм отдела остаётся как было.
 */
import { supabase } from '@/utils/supabase';
import { productionComment } from '@/lib/own-crm/tseh-production-notes';

const rub = (value: number) => `${Math.round(value).toLocaleString('ru-RU')} ₽`;

export async function createPaymentTask(params: {
    orderNumber: string;
    amountRub: number;
    movedToProduction: boolean;
}): Promise<void> {
    const orderNumber = String(params.orderNumber ?? '').trim();
    if (!orderNumber) return;

    try {
        let title = `Оплата ${rub(params.amountRub)} получена`;
        if (params.movedToProduction) {
            title += ', заказ передан в производство';
            const [comment, { count }] = await Promise.all([
                productionComment(orderNumber),
                supabase
                    .from('order_files')
                    .select('id', { count: 'exact', head: true })
                    .eq('order_number', orderNumber)
                    .eq('for_production', true)
                    .is('deleted_at', null)
                    .is('archived_at', null),
            ]);
            const gaps = [
                !comment ? 'текст для цеха' : null,
                !count ? 'файлы для цеха' : null,
            ].filter(Boolean);
            if (gaps.length) title += ` — заполните вкладку «Для производства»: ${gaps.join(' и ')}`;
            else title += ' — проверьте вкладку «Для производства»';
        }

        // Повтор того же платежа (крон пробует снова) — вторую задачу не ставим.
        const { data: exists } = await supabase
            .from('order_tasks')
            .select('id')
            .eq('order_number', orderNumber)
            .eq('title', title)
            .eq('done', false)
            .maybeSingle();
        if (exists) return;

        const { error } = await supabase.from('order_tasks').insert({
            order_number: orderNumber,
            title,
            source: 'system',
            created_by: 'Система',
            // Сегодня по Москве.
            due_date: new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10),
        });
        if (error) console.error('[payments] задача менеджеру не создалась:', orderNumber, error.message);
    } catch (e: any) {
        // Оплата уже разнесена — задача вторична, не роняем разнос.
        console.error('[payments] задача менеджеру не создалась:', orderNumber, e?.message || e);
    }
}
