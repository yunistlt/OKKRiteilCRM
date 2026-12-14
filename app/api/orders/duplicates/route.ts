/**
 * Похожие заказы — кандидаты в дубли для одного заказа.
 *
 * Нужен экрану «Работа по Моему дню»: над новой заявкой показываем, нет ли
 * её дубля (просьба владельца 11.12.2026). Экран спрашивает один раз на заказ,
 * не по таймеру — нагрузки это не добавляет (ЗАКОН о нагрузке).
 *
 * Ищем у всех менеджеров: дубль почти всегда лежит у соседа. Список заказов
 * отдела менеджеру и так открыт.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { supabase } from '@/utils/supabase';
import { loadDuplicateCandidates, suggestDuplicateQuery } from '@/lib/orders/duplicates';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const params = new URL(request.url).searchParams;
    const orderId = Number(params.get('orderId') ?? 0);
    // Заготовку строки поиска просит только кнопка «Поиск дубля» в карточке;
    // «Мой день» её не берёт — лишний запрос на каждую заявку ни к чему.
    const withSuggestion = params.get('suggest') === '1';
    if (!Number.isFinite(orderId) || orderId <= 0) {
        return NextResponse.json({ error: 'Не указан заказ' }, { status: 400 });
    }

    try {
        const [found, own] = await Promise.all([
            loadDuplicateCandidates([orderId]),
            // Заготовка для свободного поиска: первая позиция и город доставки.
            withSuggestion
                ? supabase
                .from('orders')
                .select('item:raw_payload->items->0->offer->>name, product:raw_payload->items->0->>productName, city:raw_payload->customFields->>gorod_dostavki_menedzheram_op')
                .eq('order_id', orderId)
                .maybeSingle()
                : Promise.resolve({ data: null }),
        ]);
        const row: any = own.data ?? {};
        return NextResponse.json({
            candidates: found.get(orderId) ?? [],
            suggestedQuery: withSuggestion ? suggestDuplicateQuery(row.item || row.product, row.city) : undefined,
        });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message ?? 'Поиск дублей не сработал' }, { status: 500 });
    }
}
