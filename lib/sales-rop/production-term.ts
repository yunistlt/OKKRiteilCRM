/**
 * Ориентир срока для НОВОГО заказа: сколько уже набрано работы и сколько завод отгружает в месяц
 * (владелец 23.12.2026: «если у нас на 20 миллионов, раньше чем через полтора месяца не отгрузим»).
 * Темп — по факту, средняя отгрузка за последние три месяца, а не заданное руками число.
 *
 * Считаем раз в неделю (cron/production-term) по ЦехУспеху и кладём одну строку в sync_state.
 * Василиса во время звонка в ЦехУспех не ходит — читает готовое. Расчёт устарел, не сошёлся
 * или выключен — срока нет, и она отвечает как раньше: «это скажет менеджер».
 */
import { unstable_cache } from 'next/cache';
import { supabase } from '@/utils/supabase';
import { externalDbConfigured, queryExternal } from '@/lib/shtab/external/client';

export const TERM_ENABLED = 'voicebot_inbound_production_term';
export const TERM_STATUSES = 'production_term_statuses';
/** Пока в настройках пусто. Менять — в Настройках ИИ-РОП, а не здесь. */
const DEFAULT_STATUSES = 'Новый, В производстве, Проектирование КД';
export const TERM_STATE_KEY = 'production_term.weekly';
/** Считаем раз в 7 дней; пропустили один прогон — ещё верим, дальше молчим. */
export const TERM_STALE_DAYS = 10;
/** Нет расчёта или пропущен недельный прогон — досчитываем при открытии ОКК, но страницу дольше не держим. */
const REFRESH_DAYS = 7.5;
const REFRESH_TIMEOUT_MS = 3000;
/** Заказы старше года в загрузку не берём: это забытые карточки, а не работа. */
const ORDER_AGE_MONTHS = 12;
/** За сколько последних месяцев считаем темп отгрузки. */
const PACE_MONTHS = 3;

/** capacity — сколько завод отгружает в месяц, ₽. */
export type TermState = { backlog: number; capacity: number; at: string };

/** Вслух и на экране — одно и то же число: Василиса и менеджер не должны расходиться. */
const HALF_MONTHS: Record<string, { say: string; show: string }> = {
    '1': { say: 'месяц-полтора', show: '1–1,5 месяца' },
    '1.5': { say: 'полтора-два месяца', show: '1,5–2 месяца' },
    '2': { say: 'два-два с половиной месяца', show: '2–2,5 месяца' },
    '2.5': { say: 'два с половиной-три месяца', show: '2,5–3 месяца' },
    '3': { say: 'три-три с половиной месяца', show: '3–3,5 месяца' },
    '3.5': { say: 'три с половиной-четыре месяца', show: '3,5–4 месяца' },
};

/** Чистое правило: загрузка → слова. null — срок не называем. Меньше месяца не обещаем. */
function termOf(backlog: number, capacity: number) {
    if (!Number.isFinite(backlog) || !Number.isFinite(capacity) || backlog <= 0 || capacity <= 0) return null;
    const from = Math.max(1, Math.floor((backlog / capacity) * 2) / 2);
    return HALF_MONTHS[String(from)] ?? null;
}

export function termWords(backlog: number, capacity: number): string | null {
    return termOf(backlog, capacity)?.say ?? null;
}

/** Чистое правило: годен ли сохранённый расчёт сейчас. */
function freshState(raw: string | null | undefined, now: Date): TermState | null {
    try {
        const s = JSON.parse(String(raw ?? '')) as TermState;
        const age = now.getTime() - Date.parse(s.at);
        if (!Number.isFinite(age) || age < -60e3 || age > TERM_STALE_DAYS * 86400e3) return null;
        return s;
    } catch {
        return null;
    }
}

export function termFromState(raw: string | null | undefined, now = new Date()): string | null {
    const s = freshState(raw, now);
    return s ? termWords(Number(s.backlog), Number(s.capacity)) : null;
}

export type TermOnScreen = { text: string; at: string };

/** Для шапки ОКК: срок цифрами и день расчёта. Сумм нет: их видят не все. */
export function termOnScreen(raw: string | null | undefined, now = new Date()): TermOnScreen | null {
    const s = freshState(raw, now);
    const term = s ? termOf(Number(s.backlog), Number(s.capacity)) : null;
    return s && term ? { text: term.show, at: s.at } : null;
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
    const statuses = (s.get(TERM_STATUSES) || DEFAULT_STATUSES).split(',').map((x) => x.trim()).filter(Boolean);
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

const readStateCached = unstable_cache(
    async () => {
        const { data, error } = await supabase.from('sync_state').select('value').eq('key', TERM_STATE_KEY).maybeSingle();
        if (error) throw new Error(error.message);
        const saved = ((data as any)?.value as string | undefined) ?? null;
        const now = new Date();
        const fresh = freshState(saved, now);
        if (fresh && now.getTime() - Date.parse(fresh.at) < REFRESH_DAYS * 86400e3) return saved;
        const done = await Promise.race([
            refreshProductionTerm(now).then(({ backlog, capacity, at }) => JSON.stringify({ backlog, capacity, at })).catch((e: any) => {
                console.warn('[production-term] расчёт не удался:', e?.message);
                return null;
            }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), REFRESH_TIMEOUT_MS)),
        ]);
        return done ?? saved;
    },
    [TERM_STATE_KEY],
    { revalidate: 600 },
);

/** Срок в шапке. Число меняется раз в неделю, поэтому база — не чаще раза в 10 минут на всех. Не зависит от того, включён ли срок у Василисы. */
export async function loadTermOnScreen(now = new Date()): Promise<TermOnScreen | null> {
    try {
        return termOnScreen(await readStateCached(), now);
    } catch (e: any) {
        console.warn('[production-term] срок для шапки не прочитали:', e?.message);
        return null;
    }
}
