/**
 * Метка позиции заказа, взятой из номенклатуры ЦехУспеха.
 *
 * Лежит в `offer.xmlId` позиции: `tseh-item:6049` — позиция 6049 в ЦУ. По ней
 * карточка заказа показывает «запчасть из ЦУ» вместо поиска на сайте, а
 * производство узнаёт позицию без подбора по названию.
 *
 * Отдельный файл без зависимостей — его импортирует и интерфейс.
 */
export const TSEH_ITEM_PREFIX = 'tseh-item:';

export function tsehItemXmlId(tsehItemId: number): string {
    return `${TSEH_ITEM_PREFIX}${tsehItemId}`;
}

/** Номер позиции ЦУ из `offer.xmlId`, если позиция взята из ЦУ. */
export function tsehItemIdOf(xmlId: string | null | undefined): number | null {
    const raw = String(xmlId ?? '');
    if (!raw.startsWith(TSEH_ITEM_PREFIX)) return null;
    const id = Number(raw.slice(TSEH_ITEM_PREFIX.length));
    return Number.isInteger(id) && id > 0 ? id : null;
}
