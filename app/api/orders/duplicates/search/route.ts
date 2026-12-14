/**
 * Свободный поиск дубля из карточки заказа: строка своими словами — товар,
 * город, заказчик, ИНН (просьба Матвеевой и Гордеевой 14.12.2026).
 *
 * Только по нажатию «Найти», без таймера: один запрос поиска списка заказов
 * (`orders_search_ranked`, по индексу) и одна выборка до 30 строк.
 */
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { searchDuplicatesByText } from '@/lib/orders/duplicates';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const params = new URL(request.url).searchParams;
    const q = String(params.get('q') ?? '').trim();
    if (q.length < 2) return NextResponse.json({ error: 'Впишите, что искать: товар, город, заказчика' }, { status: 400 });
    const orderId = Number(params.get('orderId') ?? 0);

    try {
        const hits = await searchDuplicatesByText(q, Number.isFinite(orderId) && orderId > 0 ? orderId : null);
        return NextResponse.json({ hits });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message ?? 'Поиск не сработал' }, { status: 500 });
    }
}
