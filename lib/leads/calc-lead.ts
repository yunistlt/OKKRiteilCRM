// Заявка «расчёт» из конфигураторов сайта (кнопка «Рассчитать …» → window.__OKK_OPEN_WITH_CONTEXT__).
// Конфигураторов несколько (муфельные печи, сушильные шкафы для одежды, лабораторные сушильные
// шкафы), и каждый шлёт свой набор полей. Раньше ответ собирался по шаблону одной печи:
// «Вы подобрали СНОЛЭКС 1100 °C °C / 50 л л (380 В В)» — чужое название, единицы дважды, а сама
// спецификация нигде не сохранялась, менеджер видел только контакт. Здесь — разбор, не привязанный
// к типу товара. Данные приходят из браузера посетителя, поэтому всё чистим и режем по длине.

export type CalcSpecs = Record<string, string>;

const MAX_KEYS = 24;
const MAX_VALUE_LENGTH = 300;

/** Подписи известных полей для сообщения менеджеру. Незнакомое поле показываем по его ключу. */
const SPEC_LABELS: Record<string, string> = {
    category_name: 'Раздел сайта',
    model: 'Модель',
    temp: 'Температура',
    volume: 'Объём камеры',
    phase: 'Питание',
    drive: 'Привод',
    armor: 'Броня пода',
    chamber_size: 'Камера',
    overall_size: 'Габариты',
    chamber_material: 'Материал камеры',
    shelves: 'Полки',
    power: 'Мощность',
    options: 'Опции',
    color: 'Цвет',
    price_note: 'Цена',
    config_url: 'Конфигурация',
};

/** Оставляет только простые значения с допустимыми ключами. */
export function cleanCalcSpecs(raw: unknown): CalcSpecs {
    const out: CalcSpecs = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (Object.keys(out).length >= MAX_KEYS) break;
        if (!/^[a-z0-9_]{1,40}$/i.test(key)) continue;
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        const text = String(value).replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE_LENGTH);
        if (text) out[key] = text;
    }
    return out;
}

/** Цена из конфигуратора: только положительное конечное число, иначе 0 («по запросу»). */
export function cleanCalcPrice(raw: unknown): number {
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
}

/** Дописывает единицу, только если конфигуратор прислал голое число («50» → «50 л», «50 л» не трогаем). */
export function withUnit(value: string | undefined, unit: string): string {
    if (!value) return '';
    return /^[\d\s.,…+\-/–—]+$/.test(value) ? `${value.trim()} ${unit}` : value;
}

function calcDetails(specs: CalcSpecs): string[] {
    return [withUnit(specs.temp, '°C'), withUnit(specs.volume, 'л'), withUnit(specs.phase, 'В')].filter(Boolean);
}

/** Короткое название выбранного товара — в «интересовался» у сессии. */
export function calcProductTitle(specs: CalcSpecs): string {
    const base = specs.model || specs.category_name || 'Оборудование из конфигуратора';
    const details = calcDetails(specs);
    return details.length ? `${base} (${details.join(', ')})` : base;
}

/** Ответ посетителю сразу после нажатия «Рассчитать». */
export function calcGreeting(specs: CalcSpecs, price: number): string {
    const priceText = price > 0
        ? `ориентировочная цена ${price.toLocaleString('ru-RU')} руб. с учётом НДС`
        : 'цену рассчитаем под вашу комплектацию';
    return `Отличный выбор! Вы подобрали: ${calcProductTitle(specs)} — ${priceText}.\n\nЧтобы инженер-технолог подготовил официальное КП с финальным расчётом и техническим паспортом изделия, оставьте, пожалуйста, email — пришлю предложение на фирменном бланке.`;
}

/** Спецификация одним сообщением в переписку: из неё ловец лидов собирает заказ для менеджера. */
export function calcSpecMessage(specs: CalcSpecs, price: number): string {
    const lines = Object.entries(specs)
        .filter(([key]) => key !== 'category_id')
        .map(([key, value]) => `${SPEC_LABELS[key] || key}: ${value}`);
    if (price > 0) lines.push(`Ориентировочная цена: ${price.toLocaleString('ru-RU')} руб.`);
    return ['Заявка из конфигуратора сайта.', ...lines].join('\n');
}
