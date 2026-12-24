/**
 * Поиск товара для состава заказа — напрямую по каталогу сайта.
 *
 * Своей копии номенклатуры у нас нет и не будет: товары живут на сайте
 * (решение владельца 30.09.2026). Названия и ссылки берём из витрины,
 * цену уточняем живым запросом к сайту, и честно помечаем, какая это цена.
 */
import { NextResponse } from 'next/server';
import { CATALOG_DOWN_NOTE, catalogSearch } from '@/lib/shtab/lvz';
import { enrichWithLivePrice } from '@/lib/webasyst';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const query = new URL(request.url).searchParams.get('q')?.trim() || '';
    if (query.length < 3) {
        return NextResponse.json({ items: [], note: 'Введите хотя бы три буквы' });
    }

    const found: any = await catalogSearch(query, 15, { typing: true });
    if (found?.down) {
        console.error('[catalog/search]', found.reason);
        return NextResponse.json({ items: [], unavailable: true, note: CATALOG_DOWN_NOTE });
    }
    if (found?.available === false) {
        return NextResponse.json({ items: [], unavailable: true, note: String(found.reason || 'Каталог недоступен') });
    }

    const items = await enrichWithLivePrice(found.items || []);
    return NextResponse.json({
        items: items.map((item: any) => ({
            id: item.id,
            article: (item as any).article ?? null,
            name: item.name,
            price: item.price,
            priceLive: item.priceSource === 'live',
            priceSource: item.priceSource,
            category: item.category,
            url: item.url,
            active: item.active,
            // Модификации: размер и цена выбираются при добавлении в заказ.
            variants: (item as any).variants ?? [],
        })),
        /**
         * Запрос ослаблен — это главное, что надо сказать, и говорим первым.
         *
         * «ЛВЖ 1200»: шкафов ЛВЖ с 1200 в названии на сайте нет ни одного,
         * поиск показывает список по одному слову «ЛВЖ». Пока об этом молчали,
         * менеджер считал выдачу ответом на свой запрос (жалоба владельца
         * 15.10.2026).
         */
        weakened: Boolean(found.weakened),
        note: found.weakened
            ? `По запросу «${query}» на сайте ничего нет${found.missedQuery ? ` (не нашлось: ${found.missedQuery})` : ''} — показано по «${found.usedQuery}»`
            : found.completedNumber
                ? `Точно «${found.completedNumber}» нет — показаны размеры, которые с него начинаются`
            // Три разных сообщения: нет цены вообще — это работа для сайта, а не
            // «цена из витрины» (требование владельца 02.10.2026).
            : items.some((i: any) => i.priceSource === 'none')
                ? `У ${items.filter((i: any) => i.priceSource === 'none').length} из ${items.length} товаров на сайте не указана цена — её надо актуализировать`
                : items.some((i: any) => i.priceSource === 'cache')
                    ? 'Часть цен — из выгрузки каталога, а не живые с сайта: сверьте перед КП'
                    : null,
    });
}
