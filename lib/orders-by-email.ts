/**
 * Заказы по адресу почты — один поиск для автоприёма писем.
 *
 * Вопрос «есть ли у этого адреса заказы» задают три места: назначение менеджера
 * (`lib/email/assign.ts`), справка для модели (`lib/email/dossier.ts`) и поиск
 * карточки клиента (`lib/own-crm/own-client.ts`). Первые два искали почту
 * внутри `raw_payload` — по трём путям JSON. Под ними нет индекса, и каждый
 * запрос упирался в лимит базы 8 с. Ошибку никто не проверял, поэтому таймаут
 * читался как «заказов нет»:
 * - назначение писало «новый клиент» и раздавало заявку по кругу;
 * - справка сообщала модели «заказов в CRM НЕТ (новый контакт)».
 *
 * Разбор 14.12.2026 (ООО «РеКорд», заказ 900834): клиент с отгруженным
 * заказом 54820 написал про недокомплект, а секретарь завёл новую заявку
 * «новому клиенту». С 23.11.2026 автоприём не узнал ни одного клиента: из 614
 * заявок за два месяца 218 от клиентов с прежними заказами ушли «новыми».
 *
 * Ищем по колонке `orders.email` — под ней индекс триграмм, ответ за доли
 * секунды. Колонка совпадает с почтой из заказа у всех заказов с 06.2025, где
 * она заполнена (6 171 из 6 214, проверено 14.12.2026).
 *
 * Ошибка базы здесь — исключение, а не пустой список: «не смогли проверить» и
 * «заказов нет» — разные ответы, и вызывающий обязан их различать.
 */
import { supabase } from '@/utils/supabase';

/** Адрес для сравнения: без пробелов, в нижнем регистре; не похожий на почту — пусто. */
export function normalizeEmail(email: string | null | undefined): string {
    const value = String(email ?? '').trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+$/.test(value) ? value : '';
}

/**
 * Шаблон ilike, совпадающий только с самим адресом: «_» и «%» в адресе —
 * подстановочные знаки ilike, «*» PostgREST тоже считает подстановкой.
 */
export function exactIlikePattern(email: string): string {
    return email.replace(/[\\%_*]/g, (ch) => `\\${ch}`);
}

export type OrdersByEmailOptions = {
    /** Какие колонки нужны. Колонка `email` добавляется сама — по ней сверяем адрес. */
    columns: string;
    /** Сколько заказов вернуть, свежими вперёд. */
    limit?: number;
    /** Только заказы с менеджером. */
    withManager?: boolean;
};

/** Заказы с этим адресом, свежими вперёд. Ошибка базы — исключение. */
export async function findOrdersByEmail(email: string | null | undefined, opts: OrdersByEmailOptions): Promise<any[]> {
    const wanted = normalizeEmail(email);
    if (!wanted) return [];

    let query = supabase
        .from('orders')
        .select(`${opts.columns}, email`)
        .ilike('email', exactIlikePattern(wanted))
        .is('crm_deleted_at', null);
    if (opts.withManager) query = query.not('manager_id', 'is', null);

    const { data, error } = await query
        .order('created_at', { ascending: false })
        .limit(opts.limit ?? 10);
    if (error) throw new Error(`заказы по почте ${wanted} не загрузились: ${error.message}`);

    // Страховка к шаблону: берём только точное совпадение адреса.
    return ((data ?? []) as any[]).filter((row) => normalizeEmail(row.email) === wanted);
}
