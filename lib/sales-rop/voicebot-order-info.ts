/**
 * Что Василиса может сама сказать клиенту о его заказе, если логист не взял трубку
 * (владелец 22.12.2026, тестово): статус и даты из ЦехУспеха, с оговоркой
 * «ориентировочно, по тому, что вижу в системе».
 *
 * Источник — вкладка «Доставка» карточки заказа ЦехУспеха (владелец показал её
 * 22.12.2026): транспортная компания, накладная, «Дата предполагаемой отгрузки» —
 * это Orders.DatePlanDelivery. Пусто — дату не называем.
 *
 * Сервер Василисы ждёт ответа ОКК 4 с, пока у клиента идут гудки, поэтому на
 * ЦехУспех — не больше ORDER_INFO_TIMEOUT_MS; не успели — звонок идёт как раньше.
 */
import { supabase } from '@/utils/supabase';
import { externalDbConfigured, queryExternal } from '@/lib/shtab/external/client';

export const ORDER_INFO_SETTING = 'voicebot_inbound_order_info';
export const ORDER_INFO_TIMEOUT_MS = 1500;

export type TsehOrderFacts = {
    status: string | null;
    /** «Дата предполагаемой отгрузки» со вкладки «Доставка». */
    planShip: string | null;
    /** Фактически готов к отгрузке. */
    ready: string | null;
    /** Фактически отгружен. */
    shipped: string | null;
    transport: string | null;
    wayBill: string | null;
    pickup: boolean;
};

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

/** «2026-12-29» → «29 декабря»; год добавляем, если он не текущий. */
export function sayDate(iso: string | null, now = new Date()): string | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
    if (!m) return null;
    const month = MONTHS[Number(m[2]) - 1];
    if (!month) return null;
    const year = Number(m[1]);
    return `${Number(m[3])} ${month}` + (year !== now.getUTCFullYear() ? ` ${year} года` : '');
}

/** Чистое правило: текст для Василисы. null — сказать нечего. */
export function orderInfoText(orderNumber: string, f: TsehOrderFacts | null, now = new Date()): string | null {
    if (!f) return null;
    const lines: string[] = [];
    const shipped = sayDate(f.shipped, now);
    const ready = sayDate(f.ready, now);
    const plan = sayDate(f.planShip, now);
    const transport = f.transport ? `Транспортная компания: ${f.transport}.` : null;
    if (shipped) {
        lines.push(`Заказ отгружен ${shipped}.`);
        if (transport) lines.push(transport);
        if (f.wayBill) lines.push(`Номер накладной транспортной компании: ${f.wayBill}.`);
    } else if (ready) {
        lines.push(`Заказ готов к отгрузке с ${ready}.`);
        if (plan) lines.push(`Дата предполагаемой отгрузки: ${plan}.`);
        if (transport) lines.push(transport);
        if (f.pickup) lines.push('Доставка — самовывоз из Тольятти.');
        else if (!plan) lines.push('Когда заберёт транспортная компания — в системе не видно, это скажет логист.');
    } else {
        if (f.status) lines.push(`Статус заказа: «${f.status}».`);
        lines.push(plan
            ? `Дата предполагаемой отгрузки: ${plan}.`
            : 'Дата отгрузки в системе не стоит: называть её нельзя, её скажет логист.');
        if (transport) lines.push(transport);
        if (f.pickup) lines.push('Доставка — самовывоз из Тольятти.');
    }
    return lines.length ? `Заказ №${orderNumber}. ${lines.join(' ')}` : null;
}

function isoDate(v: unknown): string | null {
    if (!v) return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : new Date(v.getTime() - v.getTimezoneOffset() * 60e3).toISOString().slice(0, 10);
    const s = String(v).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && s !== '0000-00-00' ? s : null;
}

async function loadFacts(orderNumber: string): Promise<TsehOrderFacts | null> {
    const rows = await queryExternal<any>(
        'tseh',
        `SELECT S.NameStatus, O.DatePlanDelivery, O.DateReadyDelivery, O.DateDelivery, O.WayBill, O.AdressDelivery,
                (SELECT C.NameCounterParty FROM CounterParties C WHERE C.ID = O.IDTransportComp) AS TransportName
           FROM Orders O LEFT JOIN StatusesOrders S ON S.ID = O.IDStatus
          WHERE O.NumberSourceOrder = ? AND (O.Deleted IS NULL OR O.Deleted = 0) AND (O.Basket IS NULL OR O.Basket = 0)
          ORDER BY O.ID DESC LIMIT 1`,
        [orderNumber],
    );
    const r = rows[0];
    if (!r) return null;
    return {
        status: r.NameStatus ? String(r.NameStatus) : null,
        planShip: isoDate(r.DatePlanDelivery),
        ready: isoDate(r.DateReadyDelivery),
        shipped: isoDate(r.DateDelivery),
        transport: String(r.TransportName ?? '').trim() || null,
        wayBill: String(r.WayBill ?? '').trim() || null,
        pickup: /самовывоз/i.test(String(r.AdressDelivery ?? '')),
    };
}

/** Сведения о заказе для разговора. Выключено, нет базы, не успели, ошибка — null: Василиса работает как раньше. */
export async function loadOrderInfo(orderNumber: string | null, now = new Date()): Promise<string | null> {
    const number = String(orderNumber ?? '').trim();
    if (!number || !externalDbConfigured('tseh')) return null;
    try {
        const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', ORDER_INFO_SETTING).maybeSingle();
        if (String((data as any)?.value ?? '').trim() !== 'true') return null;
        const facts = await Promise.race([
            loadFacts(number),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), ORDER_INFO_TIMEOUT_MS)),
        ]);
        return orderInfoText(number, facts, now);
    } catch (e: any) {
        console.warn('[voicebot-order-info] заказ в ЦехУспехе не прочитали:', number, e?.message);
        return null;
    }
}
