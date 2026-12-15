/**
 * Запись истории своих заказов.
 *
 * `order_history_log` наполняла только синхронизация RetailCRM, поэтому у
 * заказов, созданных у нас, история была пустой — «Изменений по заказу пока не
 * записано» сразу после создания (замечание владельца 02.10.2026: «создан
 * новый заказ — это уже история, сделай 1 в 1 как в ритейле»).
 *
 * Пишем теми же именами полей, что присылает RetailCRM (`status`,
 * `manager_comment`, `order_product`, `custom_<код>`…) — тогда перевод истории
 * на человеческий язык (`lib/own-crm/history.ts`) работает одинаково для своих
 * и приехавших заказов, и ничего не надо учить заново.
 */
import { supabase } from '@/utils/supabase';
import { statusNamesByCode } from '@/lib/own-crm/status-code';
import { safeEnqueueOrderRefreshJob } from '@/lib/system-jobs';

export type HistoryEntry = {
    /** Имя поля в терминах RetailCRM. */
    field: string;
    oldValue?: string | number | null;
    newValue?: string | number | null;
};

/** Запись, только если значение правда изменилось: карточка шлёт поля и без правки. */
export function changedEntry(field: string, was: unknown, now: unknown): HistoryEntry[] {
    const a = String(was ?? '').trim();
    const b = String(now ?? '').trim();
    return a === b ? [] : [{ field, oldValue: a || null, newValue: b || null }];
}

const text = (value: unknown): string | null => {
    if (value === null || value === undefined || value === '') return null;
    return String(value);
};

/**
 * Записать изменения по заказу. `actorId` — номер менеджера, который правил:
 * история показывает его фамилией, как у RetailCRM.
 *
 * `actorBot` — имя робота, если правку сделал он, а не человек. Без этой
 * отметки правка бота читается как работа менеджера: утренний план сам
 * проставляет дату следующего контакта, и сверка дня объявляла это
 * «переносом даты без причины» — нарушением, которого человек не совершал
 * (жалобы Ирины Гордеевой №86–№90 от 10.11.2026).
 */
export async function writeOwnHistory(
    orderId: number,
    entries: HistoryEntry[],
    actorId?: number | null,
    actorBot?: string | null,
    /** Имя человека без номера менеджера (владелец, ОКК) — иначе строка «Система». */
    actorName?: string | null,
): Promise<void> {
    try {
        await insertOwnHistory(orderId, entries, actorId, actorBot, actorName);
    } catch (e: any) {
        // История важна, но заказ важнее: правка не должна падать из-за неё.
        console.warn('[own-history] не записал историю:', e.message);
    }
}

/**
 * То же, что writeOwnHistory, но ошибку не глотает. Для записей, которые
 * сами по себе — факт учёта (передача заявки менеджером развития: по ней
 * считается премия), а не сопровождение правки.
 */
export async function insertOwnHistory(
    orderId: number,
    entries: HistoryEntry[],
    actorId?: number | null,
    actorBot?: string | null,
    actorName?: string | null,
): Promise<void> {
    const list = entries.filter((entry) => entry.field);
    if (!Number.isFinite(orderId) || !list.length) return;

    {
        // Номера записей — из своего счётчика: `retailcrm_history_id` уникален,
        // и у приехавших из RetailCRM он занят её номерами.
        const { data: ids } = await supabase.rpc('next_own_history_ids', { count_needed: list.length });
        const numbers = ((ids ?? []) as any[]).map((row) =>
            Number(typeof row === 'object' ? Object.values(row)[0] : row),
        );

        if (numbers.length !== list.length || numbers.some((id) => !Number.isFinite(id))) {
            throw new Error('счётчик истории не выдал номера');
        }

        const occurredAt = new Date().toISOString();
        const rows = list.map((entry, index) => ({
            retailcrm_history_id: numbers[index],
            retailcrm_order_id: orderId,
            field: entry.field,
            old_value: text(entry.oldValue),
            new_value: text(entry.newValue),
            user_data: actorBot
                ? { ...(actorId ? { id: Number(actorId) } : {}), bot: String(actorBot) }
                : actorId ? { id: Number(actorId) }
                : actorName ? { name: String(actorName) } : null,
            occurred_at: occurredAt,
        }));

        const { error } = await supabase.from('order_history_log').insert(rows);
        if (error) throw new Error(error.message);

        await requestScoreRefresh(orderId, list);
    }
}

/**
 * Поля, после правки которых оценку ОКК надо пересчитать.
 *
 * Смена статуса и комментарии — это те самые события, ради которых оценка и
 * существует: взяли ли ТЗ, ответили ли вовремя, куда двинулся заказ. Правка
 * суммы или состава на оценку не влияет, поэтому очередь ими не тревожим.
 */
const SCORE_RELEVANT_FIELDS = new Set(['status', 'manager_comment', 'customer_comment']);

/**
 * Пересчитать баллы заказа сразу после значимой правки.
 *
 * ПОЧЕМУ ЗДЕСЬ. Раньше это делал приём изменений из RetailCRM: оттуда прилетала
 * история, и она же ставила пересчёт. Приём выключили 05.10.2026, когда ОКК стала
 * единственной системой учёта, — и пересчёт по статусу и комментарию потерялся.
 * Ночная сверка затыкала дыру сплошным обходом всех рабочих заказов: 1 377 работ
 * каждую ночь при 8 разобранных в день (17.10.2026).
 *
 * Запись истории — единственное место, через которое проходит любая правка
 * заказа, поэтому триггер живёт здесь, а не в каждом вызывающем.
 */
async function requestScoreRefresh(orderId: number, entries: HistoryEntry[]): Promise<void> {
    if (!entries.some((entry) => SCORE_RELEVANT_FIELDS.has(String(entry.field)))) return;

    // Через safe-дверь: сорванная постановка в очередь не должна отменять правку
    // заказа. Не поставили сейчас — заказ подберёт ночная сверка по этой же
    // записи истории.
    await safeEnqueueOrderRefreshJob({
        jobType: 'order_score_refresh',
        orderId,
        source: 'order_edit',
        // Свежая правка важнее ночного разбора (30), но уступает плану дня (12).
        priority: 20,
    });
}

/**
 * Значение статуса для истории — в том же виде, что писала синхронизация
 * RetailCRM: `{"code":"send-assembling","name":"Передано в производство"}`.
 *
 * Почему именно так. Расчёт зарплаты ищет вход заказа в производство по КОДУ
 * внутри истории. Пока правки шли через RetailCRM, код там был; когда заказы
 * стали править только у нас, в историю писалось одно название, и зарплата
 * перестала видеть переходы: за октябрь в выручку попали 4 заказа из 91
 * (владелец 12.10.2026: «почему не актуальные данные»).
 *
 * Название тоже храним — историю читают люди.
 */
export async function statusValue(code: unknown): Promise<string | null> {
    const value = String(code ?? '').trim();
    if (!value) return null;
    return JSON.stringify({ code: value, name: await statusName(value) });
}

/**
 * Человеческие значения для истории: в RetailCRM история читается словами, а
 * не кодами. Статус — названием, менеджер — фамилией, сумма — с разрядами.
 */
export async function statusName(code: unknown): Promise<string> {
    const value = String(code ?? '').trim();
    if (!value) return '';
    // Статус ищем по обоим кодам: свой основной и старый из RetailCRM.
    const names = await statusNamesByCode([value]);
    return names.get(value) || value;
}

/**
 * Менеджер в историю — НОМЕРОМ, а не фамилией.
 *
 * Фамилия в данных — мина: сменит человек фамилию, и все прошлые записи
 * перестанут с ним сопоставляться. Разбор 16.10.2026: зарплата должна считать
 * по тому, кто вёл заказ НА МОМЕНТ продажи, а восстановить это можно только по
 * истории — значит в ней должен лежать неизменный код.
 *
 * Формат тот же, что годами писала синхронизация RetailCRM: {"id": 249}.
 * Имя подставляется при показе (lib/own-crm/history.ts), из справочника —
 * по закону «имена берём из справочника, а не храним копиями».
 */
export function managerValue(id: unknown): string {
    const value = Number(id);
    if (!Number.isFinite(value) || value <= 0) return '';
    return JSON.stringify({ id: value });
}

export function moneyValue(amount: unknown): string {
    const value = Number(amount);
    return Number.isFinite(value) ? `${Math.round(value).toLocaleString('ru-RU')} ₽` : '';
}

/**
 * Значение своего поля заказа человеческим языком: код справочника
 * («verstaki») заменяем на его название («Верстаки»). Имена берём из
 * справочников RetailCRM — закон «имена из RetailCRM».
 */
export async function customFieldValueName(fieldCode: string, value: unknown): Promise<string> {
    const raw = String(value ?? '').trim();
    if (!raw) return '';

    const { data: field } = await supabase
        .from('retailcrm_custom_fields')
        .select('dictionary')
        .eq('code', fieldCode)
        .not('dictionary', 'is', null)
        .limit(1)
        .maybeSingle();

    const dictionary = (field as any)?.dictionary;
    if (!dictionary) return raw;

    const { data: item } = await supabase
        .from('retailcrm_dictionaries')
        .select('item_name')
        .eq('entity_type', 'customField')
        .eq('dictionary_code', dictionary)
        .eq('item_code', raw)
        .maybeSingle();

    return String((item as any)?.item_name || raw);
}

/** Человеческое имя позиции для записи «Добавлен товар». */
export function itemLabel(item: { name?: string | null; quantity?: number | null; price?: number | null }): string {
    const parts = [String(item.name ?? 'Позиция').trim()];
    if (item.quantity) parts.push(`${item.quantity} шт`);
    if (item.price) parts.push(`${Math.round(Number(item.price)).toLocaleString('ru-RU')} ₽`);
    return parts.join(' · ');
}
