/**
 * Семён смотрит в ЦехУспех: что стояло в заказе и какие есть запчасти.
 *
 * Зачем. Клиент просит заменить вентилятор в шкафу, купленном в 2020 году, а
 * менеджер не знает, какой именно там стоял, — раньше спрашивали технолога
 * (Лена Парфёнова, 10.12.2026). Ответ лежит в ЦУ: расход материалов на заказ.
 * Ошибка тут — не тот вентилятор, второй выезд и недовольный клиент, поэтому
 * Семён называет позицию дословно из ЦУ и номер заказа, по которому её нашёл.
 *
 * Только чтение: запросы идут через тот же слой, что у Тамары (тройная защита
 * от записи — lib/shtab/external/client.ts).
 */
import { findTsehOrderParts, searchTsehParts } from '@/lib/tseh-parts';

export const TSEH_TOOLS = [
    {
        type: 'function' as const,
        function: {
            name: 'tseh_order_parts',
            description:
                'Что стояло в заказе по данным ЦехУспеха (производство завода): изделия заказа и покупные комплектующие, ушедшие на него (вентиляторы, ТЭНы, нагреватели, контроллеры). '
                + 'Используй, когда нужна запчасть или замена к уже проданному изделию: «какой вентилятор стоял», «что за ТЭН в шкафу 2020 года». '
                + 'Ищет по нашему номеру заказа, покупателю (название или ИНН) или изделию («Ranger 8.1»); part сужает состав до нужной позиции. '
                + 'Покупатель не назван — ищи по изделию и году (date_from/date_to) и отвечай по полю summary: '
                + 'это раскладка по всем подходящим заказам «модель → позиция → штук на изделие → сколько заказов и за какие даты». '
                + 'Разные позиции у разных модификаций (RANGER 8 и 8.1) или в разные годы — так и скажи: в одном изделии стоит одна, а не обе. '
                + 'per_unit пусто — в заказе было несколько изделий, на шкаф не делится; part пусто — состав в ЦУ не расписан. '
                + 'searched_as задано — модель была с опечаткой, назови, как она записана в ЦУ. '
                + 'К каждому выводу давай номера заказов в виде «№21244» (поле example_orders, order_ref) — в чате они становятся ссылками на заказ.',
            parameters: {
                type: 'object',
                properties: {
                    order_number: { type: 'string', description: 'Наш номер заказа, например 10869.' },
                    customer: { type: 'string', description: 'Покупатель: часть названия или ИНН.' },
                    product: { type: 'string', description: 'Изделие, например «Ranger 8.1» или «ШС-4».' },
                    part: { type: 'string', description: 'Какая позиция нужна: «вентилятор», «нагреватель», «ТЭН».' },
                    date_from: { type: 'string', description: 'Заказы с даты ГГГГ-ММ-ДД.' },
                    date_to: { type: 'string', description: 'Заказы по дату ГГГГ-ММ-ДД.' },
                    limit: { type: 'integer', description: 'Сколько заказов вернуть, до 15. По умолчанию 8.' },
                },
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'tseh_parts_search',
            description:
                'Поиск запчасти в номенклатуре ЦехУспеха: точное название и цена продажи (закупка ЦУ × наценка из настроек). Остатков склада нет — складские данные ЦУ сейчас неактуальны, о наличии не говори. '
                + 'Это та же база, из которой менеджер добавляет запчасть в заказ кнопкой «Запчасти ЦУ». Цены нет — скажи почему (поле price_note).',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Слова из названия: «тангенциальный вентилятор 360».' },
                },
                required: ['query'],
            },
        },
    },
];

export const TSEH_TOOL_NAMES = new Set(TSEH_TOOLS.map((t) => t.function.name));

export async function executeTsehConsultantTool(name: string, args: any): Promise<any> {
    try {
        if (name === 'tseh_order_parts') {
            const found = await findTsehOrderParts({
                orderNumber: args?.order_number ?? null,
                customer: args?.customer ?? null,
                product: args?.product ?? null,
                part: args?.part ?? null,
                dateFrom: args?.date_from ?? null,
                dateTo: args?.date_to ?? null,
                limit: args?.limit,
            });
            if (!found.available) return found;
            return {
                available: true,
                searched_as: found.searchedAs ?? null,
                total_orders: found.totalOrders ?? found.orders.length,
                summary: found.summary?.map((r) => ({
                    model: r.model,
                    part: r.part,
                    per_unit: r.perUnit,
                    orders: r.orders,
                    first_date: r.firstDate,
                    last_date: r.lastDate,
                    example_orders: r.exampleOrders.map((n) => `№${n}`),
                })),
                orders: found.orders.map((o) => ({ ...o, order_ref: o.ourNumber ? `№${o.ourNumber}` : null })),
                note: found.note,
            };
        }
        if (name === 'tseh_parts_search') {
            const found = await searchTsehParts(String(args?.query ?? ''), 15);
            if (!found.available) return found;
            return {
                available: true,
                markup_percent: found.markupPercent,
                note: found.note,
                items: found.items.map((item) => ({
                    id: item.id,
                    name: item.name,
                    unit: item.unit,
                    price: item.price,
                    price_note: item.priceNote,
                })),
            };
        }
    } catch (error) {
        return { available: false, reason: `ЦехУспех не ответил: ${(error as Error)?.message || 'ошибка'}` };
    }
    return { available: false, reason: `Неизвестный инструмент: ${name}` };
}
