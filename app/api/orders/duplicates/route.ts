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
import { loadDuplicateCandidates } from '@/lib/orders/duplicates';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const session = await getSession();
    if (!session?.user) return NextResponse.json({ error: 'Неавторизован' }, { status: 401 });

    const orderId = Number(new URL(request.url).searchParams.get('orderId') ?? 0);
    if (!Number.isFinite(orderId) || orderId <= 0) {
        return NextResponse.json({ error: 'Не указан заказ' }, { status: 400 });
    }

    try {
        const found = await loadDuplicateCandidates([orderId]);
        return NextResponse.json({ candidates: found.get(orderId) ?? [] });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message ?? 'Поиск дублей не сработал' }, { status: 500 });
    }
}
