/**
 * Ориентир срока для НОВОГО заказа: сколько уже набрано работы и сколько завод отгружает в месяц
 * (владелец 23.12.2026: «если у нас на 20 миллионов, раньше чем через полтора месяца не отгрузим»).
 * Темп — по факту, средняя отгрузка за последние три месяца, а не заданное руками число.
 *
 * Считаем раз в неделю (cron/production-term) по ЦехУспеху и кладём одну строку в sync_state.
 * Василиса во время звонка в ЦехУспех не ходит — читает готовое. Расчёт устарел, не сошёлся
 * или выключен — срока нет, и она отвечает как раньше: «это скажет менеджер».
 */
import { supabase } from '@/utils/supabase';
import { externalDbConfigured, queryExternal } from '@/lib/shtab/external/client';

export const TERM_ENABLED = 'voicebot_inbound_production_term';
export const TERM_STATUSES = 'production_term_statuses';
export const TERM_STATE_KEY = 'production_term.weekly';
/** Считаем раз в 7 дней; пропустили один прогон — ещё верим, дальше молчим. */
export const TERM_STALE_DAYS = 10;
/** Заказы старше года в загрузку не берём: это забытые карточки, а не работа. */
const ORDER_AGE_MONTHS = 12;
/** За сколько последних месяцев считаем темп отгрузки. */
const PACE_MONTHS = 3;

/** capacity — сколько завод отгружает в месяц, ₽. */
export type TermState = { backlog: number; capacity: number; at: string };

const HALF_MONTHS: Record<string, string> = {
    '1': 'месяц-полтора',
    '1.5': 'полтора-два месяца',
    '2': 'два-два с половиной месяца',
    '2.5': 'два с половиной-три месяца',
    '3': 'три-три с половиной месяца',
    '3.5': 'три с половиной-четыре месяца',
};

/** Чистое правило: загрузка → слова. null — срок не называем. Меньше месяца не обещаем. */
export function termWords(backlog: number, capacity: number): string | null {
    if (!Number.isFinite(backlog) || !Number.isFinite(capacity) || backlog <= 0 || capacity <= 0) return null;
    const from = Math.max(1, Math.floor((backlog / capacity) * 2) / 2);
    return HALF_MONTHS[String(from)] ?? null;
}

/** Чистое правило: годен ли сохранённый расчёт сейчас. */
export function termFromState(raw: string | null | undefined, now = new Date()): string | null {
    try {
        const s = JSON.parse(String(raw ?? '')) as TermState;
        const age = now.getTime() - Date.parse(s.at);
        if (!Number.isFinite(age) || age < -60e3 || age > TERM_STALE_DAYS * 86400e3) return null;
        return termWords(Number(s.backlog), Number(s.capacity));
    } catch {
        return null;
    }
}

/** «10-15 рабочих дней», «две недели», «через месяц»: срок в старом ответе менеджера. */
const TERM_IN_TEXT = /(\d+|один|одну|одного|два|две|двух|три|трёх|трех|четыре|пять|пяти|шесть|семь|десять|десяти|пятнадцать|пятнадцати|двадцать|двадцати|тридцать|полтора|пару|несколько|через|за)[^.!?]{0,20}?(дн[яейию]|день|недел|месяц)/i;

/** Подсказки Василисе берём из старых разговоров: срок оттуда давно неверен, такую подсказку не отдаём. */
export function mentionsTerm(text: string | null | undefined): boolean {
    return TERM_IN_TEXT.test(String(text ?? ''));
}

async function settings(keys: string[]): Promise<Map<string, string>> {
    const { data, error } = await supabase.from('sales_rop_settings').select('key, value').in('key', keys);
    if (error) throw new Error(error.message);
    return new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '').trim()]));
}

/** Недельный расчёт. Бросает ошибку, если считать не из чего: старое значение тогда остаётся до TERM_STALE_DAYS. */
export async function refreshProductionTerm(now = new Date()): Promise<TermState & { words: string | null }> {
    if (!externalDbConfigured('tseh')) throw new Error('База ЦехУспеха не настроена');
    const s = await settings([TERM_STATUSES]);
    const statuses = (s.get(TERM_STATUSES) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!statuses.length) throw new Error('Не заданы статусы загрузки');
    const rows = await queryExternal<any>(
        'tseh',
        `SELECT S.NameStatus, SUM(I.TotalPriceFact) AS Total
           FROM Orders O
           JOIN StatusesOrders S ON S.ID = O.IDStatus
           JOIN ItemsOrders I ON I.IDOrder = O.ID
          WHERE (O.Deleted IS NULL OR O.Deleted = 0) AND (O.Basket IS NULL OR O.Basket = 0)
            AND O.DateOrder >= DATE_SUB(CURDATE(), INTERVAL ${ORDER_AGE_MONTHS} MONTH)
            AND S.NameStatus IN (${statuses.map(() => '?').join(', ')})
          GROUP BY S.NameStatus`,
        statuses,
    );
    const backlog = Math.round(rows.reduce((sum, r) => sum + (Number(r.Total) || 0), 0));
    if (!(backlog > 0)) throw new Error('В ЦехУспехе не нашлось заказов в этих статусах');
    const [shipped] = await queryExternal<any>(
        'tseh',
        `SELECT SUM(I.TotalPriceFact) AS Total
           FROM Orders O JOIN ItemsOrders I ON I.IDOrder = O.ID
          WHERE (O.Deleted IS NULL OR O.Deleted = 0) AND (O.Basket IS NULL OR O.Basket = 0)
            AND O.DateDelivery >= DATE_SUB(CURDATE(), INTERVAL ${PACE_MONTHS} MONTH) AND O.DateDelivery < CURDATE()`,
        [],
    );
    const capacity = Math.round((Number(shipped?.Total) || 0) / PACE_MONTHS);
    if (!(capacity > 0)) throw new Error('В ЦехУспехе нет отгрузок за последние месяцы');
    const at = now.toISOString();
    const state: TermState = { backlog, capacity, at };
    const { error } = await supabase
        .from('sync_state')
        .upsert([{ key: TERM_STATE_KEY, value: JSON.stringify(state), updated_at: at }], { onConflict: 'key' });
    if (error) throw new Error(error.message);
    return { ...state, words: termWords(backlog, capacity) };
}

/** Срок для разговора. Выключено, устарело, ошибка — null: Василиса работает как раньше. */
export async function loadProductionTerm(now = new Date()): Promise<string | null> {
    try {
        const [s, { data }] = await Promise.all([
            settings([TERM_ENABLED]),
            supabase.from('sync_state').select('value').eq('key', TERM_STATE_KEY).maybeSingle(),
        ]);
        return s.get(TERM_ENABLED) === 'true' ? termFromState((data as any)?.value, now) : null;
    } catch (e: any) {
        console.warn('[production-term] срок не прочитали:', e?.message);
        return null;
    }
}
