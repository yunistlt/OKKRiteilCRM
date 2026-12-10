/**
 * Поиск запчасти в номенклатуре ЦехУспеха для состава заказа.
 *
 * Запчастей на сайте нет, а номенклатура завода целиком в ЦУ — ищем там живым
 * запросом (решение владельца 10.12.2026). Цена — закупка ЦУ × наценка из
 * настроек; закупочную цену наружу не отдаём: менеджеру нужна цена продажи.
 *
 * Нагрузка: запрос только по вводу (не опрос), с задержкой 300 мс в интерфейсе
 * и от трёх букв; один SELECT в ЦУ с LIMIT 20.
 */
import { NextResponse } from 'next/server';
import { searchTsehParts } from '@/lib/tseh-parts';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const query = new URL(request.url).searchParams.get('q')?.trim() || '';
    if (query.length < 3) {
        return NextResponse.json({ items: [], note: 'Введите хотя бы три буквы' });
    }

    try {
        const found = await searchTsehParts(query, 20);
        if (!found.available) {
            return NextResponse.json({ items: [], unavailable: true, note: found.reason });
        }
        return NextResponse.json({
            items: found.items.map((item) => ({
                id: item.id,
                name: item.name,
                unit: item.unit,
                category: item.category,
                price: item.price,
                priceNote: item.priceNote,
                stock: item.stock,
                reserve: item.reserve,
            })),
            markupPercent: found.markupPercent,
            note: found.note,
        });
    } catch (error) {
        console.error('[tseh-parts] поиск не удался:', (error as Error)?.message);
        return NextResponse.json({ items: [], unavailable: true, note: 'ЦехУспех не ответил' });
    }
}
