/**
 * Слияние карточек одного юрлица.
 *
 * Закон владельца 09.10.2026: одно юрлицо — одна карточка. Опора — `clients.id`
 * (он есть у всех, включая иностранцев без ИНН), а ИНН уникален там, где он
 * заполнен, и просто запрещает дубли.
 *
 * Откуда дубли: автоприём заводил карточку, пока ИНН в письме ещё не был
 * известен, а позже тот же ИНН находился в давней карточке RetailCRM. У «ООО
 * ТД „Пищевые технологии"» так набралось семь карточек, и менеджер не мог
 * внести ИНН в ту, в которой работал.
 *
 * Карточку-дубль НЕ удаляем: на неё ссылаются старые документы и выгрузки.
 * Помечаем `merged_into` — после этого она не показывается в списке, а при
 * открытии ведёт на главную.
 */
import { supabase } from '@/utils/supabase';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { writeOwnHistory } from '@/lib/own-crm/history-write';

export type MergeOptions = {
    /**
     * Отметить реквизиты главной как внесённые человеком (`requisites_updated_*`).
     * Кнопка в карточке — да: слияние делает человек. Массовое слияние
     * скриптом — нет: с этой отметкой карточка перестаёт показывать реквизиты
     * из заказа (КПП, юрадрес), которых в ней самой нет.
     */
    stampRequisites?: boolean;
    /**
     * Доделать уже слитую карточку: перенести то, что на ней осталось (до
     * 11.12.2026 контактные лица не переезжали, а сбой с заказом проходил молча).
     */
    finishMerged?: boolean;
};

/** Текстовые поля: в главную переезжает значение дубля, если в главной пусто. */
const TEXT_FIELDS = [
    'inn', 'kpp', 'OGRN', 'OGRNIP', 'legalName', 'legalAddress', 'full_name',
    'signer_name', 'signer_title', 'signer_basis',
    'bank', 'bankAccount', 'BIK', 'corrAccount', 'bankAddress',
    'email', 'contact_email', 'contact_name', 'company_name', 'contragent_type',
    'manager_id', 'category', 'industry', 'kategoria_klienta', 'kategoria_klienta_po_vidu',
    'source', 'site', 'first_name', 'last_name', 'patronymic',
] as const;

/** Ссылки и признаки, которые тоже нельзя потерять. */
const OTHER_FIELDS = [
    'phones', 'address', 'custom_fields', 'main_contact_id', 'our_legal_entity_id',
    'vip', 'bad', 'is_corporate', 'orders_count', 'total_summ', 'last_order_at',
] as const;

const CARD_COLUMNS = [...TEXT_FIELDS, ...OTHER_FIELDS]
    .map((f) => (/[A-Z]/.test(f) ? `"${f}"` : f))
    .join(', ');

/** Как поле называется для человека — для записи в истории карточки. */
const FIELD_LABELS: Record<string, string> = {
    inn: 'ИНН', kpp: 'КПП', OGRN: 'ОГРН', OGRNIP: 'ОГРНИП', legalName: 'юридическое название',
    legalAddress: 'юридический адрес', full_name: 'полное наименование', signer_name: 'подписант',
    signer_title: 'должность подписанта', signer_basis: 'основание подписи', bank: 'банк',
    bankAccount: 'расчётный счёт', BIK: 'БИК', corrAccount: 'корр. счёт', bankAddress: 'адрес банка',
    email: 'почта', contact_email: 'почта контакта', contact_name: 'контактное лицо',
    company_name: 'название', manager_id: 'менеджер клиента', category: 'категория',
    industry: 'отрасль', kategoria_klienta: 'категория клиента', kategoria_klienta_po_vidu: 'вид клиента',
    phones: 'телефоны', address: 'адрес', custom_fields: 'дополнительные поля',
    main_contact_id: 'основной контакт', vip: 'отметка VIP', bad: 'отметка «плохой клиент»',
};

const blank = (v: unknown): boolean =>
    v === null || v === undefined || String(v).trim() === ''
    || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0)
    || (Array.isArray(v) && v.length === 0);

/**
 * Что дописать в главную карточку из дубля. Главная ничего не теряет: своё
 * значение не перезаписывается никогда, только пустое дополняется.
 */
export function cardPatch(mainRow: Record<string, any>, dupRow: Record<string, any>): Record<string, unknown> {
    const patch: Record<string, unknown> = {};

    for (const field of TEXT_FIELDS) {
        if (blank(mainRow[field]) && !blank(dupRow[field])) patch[field] = String(dupRow[field]).trim();
    }
    for (const field of ['address', 'main_contact_id', 'our_legal_entity_id'] as const) {
        if (blank(mainRow[field]) && !blank(dupRow[field])) patch[field] = dupRow[field];
    }

    // Телефоны складываем: приёмная одной карточки и снабжение другой —
    // это телефоны одной компании.
    const mainPhones = ((mainRow.phones ?? []) as unknown[]).filter(Boolean).map(String);
    const dupPhones = ((dupRow.phones ?? []) as unknown[]).filter(Boolean).map(String);
    const phones = Array.from(new Set([...mainPhones, ...dupPhones]));
    if (phones.length !== mainPhones.length) patch.phones = phones;

    // Дополнительные поля: недостающие ключи из дубля, свои не трогаем.
    const mainCustom = (mainRow.custom_fields ?? {}) as Record<string, unknown>;
    const dupCustom = (dupRow.custom_fields ?? {}) as Record<string, unknown>;
    if (typeof dupCustom === 'object' && !Array.isArray(dupCustom)) {
        const extra = Object.fromEntries(Object.entries(dupCustom).filter(([k, v]) => blank(mainCustom?.[k]) && !blank(v)));
        if (Object.keys(extra).length) patch.custom_fields = { ...(mainCustom || {}), ...extra };
    }

    // Отметки «VIP», «плохой клиент», «юрлицо» — если стоит хоть в одной.
    for (const flag of ['vip', 'bad', 'is_corporate'] as const) {
        if (!mainRow[flag] && dupRow[flag]) patch[flag] = true;
    }

    // Заказы переехали — и счётчики вместе с ними.
    const dupOrders = Number(dupRow.orders_count ?? 0);
    const dupSum = Number(dupRow.total_summ ?? 0);
    if (dupOrders) patch.orders_count = Number(mainRow.orders_count ?? 0) + dupOrders;
    if (dupSum) patch.total_summ = Number(mainRow.total_summ ?? 0) + dupSum;
    if (dupRow.last_order_at && (!mainRow.last_order_at || dupRow.last_order_at > mainRow.last_order_at)) {
        patch.last_order_at = dupRow.last_order_at;
    }

    return patch;
}

/** Ключ клиента в снимке отношений: ИНН карточки, а без него — «cust:<id>». */
export function relationKey(id: string | number, inn: string | null | undefined): string {
    const value = String(inn ?? '').trim();
    return value || `cust:${id}`;
}

/** Поля снимка отношений, которые дописывают люди и обогащение по ИНН. */
const RELATION_ENRICHMENT = [
    'okved_code', 'activity', 'region', 'branches', 'company_alive', 'company_status',
    'enriched_at', 'potential', 'employees', 'revenue', 'revenue_year',
] as const;

/**
 * Перенести строку снимка отношений на новый ключ клиента.
 *
 * Ключ меняется, когда карточку сливают или ей проставляют ИНН. Пересчёт
 * снимка старую строку не трогает: она так и висела бы отдельным клиентом со
 * своей датой контакта, а новая строка начиналась бы с чистого листа — без
 * даты, которую назначил человек, и без отметки «не беспокоить».
 */
export async function rekeyClientRelation(fromKey: string, toKey: string): Promise<void> {
    if (!fromKey || !toKey || fromKey === toKey) return;

    const { data: rows } = await supabase
        .from('sales_client_relation')
        .select('*')
        .in('client_key', [fromKey, toKey]);
    const from = ((rows ?? []) as any[]).find((r) => r.client_key === fromKey);
    const to = ((rows ?? []) as any[]).find((r) => r.client_key === toKey);
    if (!from) return;

    if (!to) {
        const { error } = await supabase.from('sales_client_relation').update({ client_key: toKey }).eq('client_key', fromKey);
        if (error) throw new Error(`Снимок отношений не перенёсся: ${error.message}`);
    } else {
        const patch: Record<string, unknown> = {};
        // Дата следующего контакта — обещание клиенту (закон 01.09.2026): из
        // двух будущих дат берём ближнюю, чтобы ни одно обещание не пропало.
        const today = new Date().toISOString().slice(0, 10);
        const future = [from.next_contact_at, to.next_contact_at].filter((d) => d && String(d) >= today).sort();
        if (future.length && future[0] !== to.next_contact_at) patch.next_contact_at = future[0];
        if (from.muted && !to.muted) {
            patch.muted = true;
            patch.muted_reason = from.muted_reason;
        }
        for (const field of RELATION_ENRICHMENT) {
            if (blank(to[field]) && !blank(from[field])) patch[field] = from[field];
        }
        if (Object.keys(patch).length) {
            const { error } = await supabase.from('sales_client_relation').update(patch).eq('client_key', toKey);
            if (error) throw new Error(`Снимок отношений не дополнился: ${error.message}`);
        }
        await supabase.from('sales_client_relation').delete().eq('client_key', fromKey);
    }

    // Подсказка аналитика по клиенту — туда же, если у нового ключа своей нет.
    const { data: insight } = await supabase.from('sales_client_insight').select('client_key').eq('client_key', toKey).maybeSingle();
    if (!insight) await supabase.from('sales_client_insight').update({ client_key: toKey }).eq('client_key', fromKey);
}

/** История карточки, группа компаний и задачи РОПа — на главную карточку. */
async function moveLinks(main: string, dup: string): Promise<void> {
    const mainId = Number(main);
    const dupId = Number(dup);

    const { error: historyError } = await supabase.from('client_history_log').update({ client_id: mainId }).eq('client_id', dupId);
    if (historyError) throw new Error(`История карточки не перенеслась: ${historyError.message}`);

    const { error: taskError } = await supabase.from('sales_rop_task').update({ client_card_id: mainId }).eq('client_card_id', dupId);
    if (taskError) throw new Error(`Задачи по клиенту не перенеслись: ${taskError.message}`);

    // Звонки, письма и итоги контакта из карточки — тоже на главную: иначе
    // они пропадут из ленты и перестанут закрывать задачу развития.
    for (const [table, label] of [
        ['client_call_bindings', 'Звонки из карточки'],
        ['client_email_sends', 'Письма из карточки'],
        ['client_contact_notes', 'Итоги контакта'],
    ] as const) {
        const { error } = await supabase.from(table).update({ client_id: mainId }).eq('client_id', dupId);
        if (error) throw new Error(`${label} не перенеслись: ${error.message}`);
    }

    // В группе компаний карточка может стоять только в одной группе. Главная
    // уже в группе — её группа и остаётся; нет — встаёт в группу дубля.
    const { data: members } = await supabase.from('company_group_members').select('client_id, group_id').in('client_id', [mainId, dupId]);
    const mainMember = ((members ?? []) as any[]).find((m) => Number(m.client_id) === mainId);
    const dupMember = ((members ?? []) as any[]).find((m) => Number(m.client_id) === dupId);
    if (dupMember && !mainMember) {
        const { error } = await supabase.from('company_group_members').update({ client_id: mainId }).eq('client_id', dupId);
        if (error) throw new Error(`Группа компаний не перенеслась: ${error.message}`);
    }
}

export type MergeResult = {
    mainId: string;
    mergedId: string;
    /** Сколько заказов переехало на главную карточку. */
    movedOrders: number;
    /** Сколько контактных лиц переехало. */
    movedContacts: number;
};

/** Данные карточки, нужные для решения «кто главный». */
type Card = { id: string; company_name: string | null; ordersHere: number };

async function card(id: string, allowMerged = false): Promise<Card | null> {
    const { data } = await supabase
        .from('clients')
        .select('id, company_name, merged_into')
        .eq('id', id)
        .maybeSingle();

    if (!data) return null;
    if ((data as any).merged_into && !allowMerged) {
        throw new Error(`Карточка №${id} уже слита с №${(data as any).merged_into}`);
    }

    const { count } = await supabase
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .filter('customer->>id', 'eq', id);

    return { id: String((data as any).id), company_name: (data as any).company_name ?? null, ordersHere: Number(count ?? 0) };
}

/**
 * Слить карточку `dupId` в `mainId`.
 *
 * Переносим заказы и контактных лиц, дополняем пустые реквизиты главной тем,
 * что было в дубле (их вносил человек — терять нельзя), и помечаем дубль.
 */
export async function mergeClients(
    mainId: string | number,
    dupId: string | number,
    actor?: string | null,
    options: MergeOptions = {},
): Promise<MergeResult> {
    const main = String(mainId);
    const dup = String(dupId);

    if (main === dup) throw new Error('Это одна и та же карточка');

    const [mainCard, dupCard] = await Promise.all([card(main), card(dup, options.finishMerged === true)]);
    if (!mainCard) throw new Error(`Карточка №${main} не найдена`);
    if (!dupCard) throw new Error(`Карточка №${dup} не найдена`);

    // Заказы: клиент у заказа живёт в `customer->>id` и в `raw_payload`
    // (закон «клиент из raw_payload->customer->id»), держим их в согласии.
    const { data: orders } = await supabase
        .from('orders')
        .select('id, order_id, customer, raw_payload')
        .filter('customer->>id', 'eq', dup);

    let movedOrders = 0;
    for (const row of ((orders ?? []) as any[])) {
        const customer = { ...(row.customer || {}), id: Number(main) };
        const payload = { ...(row.raw_payload || {}) };
        payload.customer = { ...(payload.customer || {}), id: Number(main) };

        const { error } = await supabase.from('orders').update({ customer, raw_payload: payload }).eq('id', row.id);
        // Заказ, оставшийся на дубле, пропадает из виду: дубль скрыт. Поэтому
        // при ошибке слияние останавливается ДО пометки дубля — повтор доделает.
        if (error) throw new Error(`Заказ ${row.id} не переехал на главную карточку: ${error.message}`);
        movedOrders += 1;
        await writeOwnHistory(
            Number(row.order_id ?? row.id),
            [{
                field: 'customer',
                oldValue: `${dupCard.company_name ?? 'клиент'} (карточка ${dup})`,
                newValue: `${mainCard.company_name ?? 'клиент'} (карточка ${main}) — карточки объединены`,
            }],
            null,
            null,
            actor ?? null,
        );
    }

    // Контактные лица: люди компании должны оказаться в одной карточке.
    // Ключ таблицы — пара «карточка + контакт»: контакт, который уже есть в
    // главной, оставляем как есть, переносим остальных.
    const { data: links } = await supabase.from('client_contacts').select('client_id, contact_id').in('client_id', [Number(main), Number(dup)]);
    const inMain = new Set(((links ?? []) as any[]).filter((l) => String(l.client_id) === main).map((l) => String(l.contact_id)));
    const toMove = ((links ?? []) as any[])
        .filter((l) => String(l.client_id) === dup && !inMain.has(String(l.contact_id)))
        .map((l) => Number(l.contact_id));
    let movedContacts = 0;
    if (toMove.length) {
        const { error } = await supabase.from('client_contacts').update({ client_id: Number(main) }).eq('client_id', dup).in('contact_id', toMove);
        if (error) throw new Error(`Контактные лица не переехали: ${error.message}`);
        movedContacts = toMove.length;
    }

    // Поля карточки: берём из дубля только то, чего у главной нет. Главная
    // ничего своего не теряет, дубль — ничего, что в главной пусто.
    const { data: rows } = await supabase
        .from('clients')
        .select(`id, ${CARD_COLUMNS}`)
        .in('id', [Number(main), Number(dup)]);
    const mainRow = ((rows ?? []) as any[]).find((r) => String(r.id) === main) ?? {};
    const dupRow = ((rows ?? []) as any[]).find((r) => String(r.id) === dup) ?? {};

    const patch = cardPatch(mainRow, dupRow);
    // Ключи снимка отношений — до правок: после слияния они другие.
    const dupKeyBefore = relationKey(dup, String(dupRow.inn ?? '').trim());
    const mainKeyBefore = relationKey(main, String(mainRow.inn ?? '').trim());
    const mainKey = relationKey(main, String(mainRow.inn ?? '').trim() || String(patch.inn ?? '').trim());
    const filled = Object.keys(patch).filter((f) => FIELD_LABELS[f]).map((f) => FIELD_LABELS[f]);

    /**
     * Сначала помечаем дубль слитым и снимаем с него ИНН — и только потом
     * переносим реквизиты в главную.
     *
     * Порядок важен: уникальный индекс по ИНН считает только неслитые
     * карточки. Пока дубль «живой», запись его ИНН в главную отклоняется — и
     * при слиянии «Пищевых технологий» (09.10.2026) ИНН так и не доехал:
     * ошибку никто не проверял, слияние отчиталось успехом, а компания
     * осталась без ИНН вообще.
     */
    const { error: markError } = await supabase
        .from('clients')
        .update({ merged_into: Number(main), inn: null, updated_at: new Date().toISOString() })
        .eq('id', dup);

    if (markError) throw new Error(`Карточка не пометилась слитой: ${markError.message}`);

    if (Object.keys(patch).length) {
        patch.updated_at = new Date().toISOString();
        if (actor && options.stampRequisites !== false) {
            patch.requisites_updated_by = actor;
            patch.requisites_updated_at = new Date().toISOString();
        }
        const { error } = await supabase.from('clients').update(patch).eq('id', main);
        // Молчать нельзя: иначе главная остаётся без реквизитов дубля, а дубль
        // уже слит — данные некуда возвращать.
        if (error) throw new Error(`Реквизиты не перенеслись в главную карточку: ${error.message}`);
    }

    // Остальные ссылки на карточку: история, группа компаний, задачи РОПа,
    // снимок отношений с клиентом. Без них дубль уносил с собой то, что про
    // клиента уже знали, — карточка-дубль скрыта, а значит, и всё это тоже.
    await moveLinks(main, dup);
    await rekeyClientRelation(dupKeyBefore, mainKey);
    // Главная могла получить ИНН от дубля — тогда сменился и её собственный ключ.
    await rekeyClientRelation(mainKeyBefore, mainKey);

    await writeClientHistory(main, [{
        field: 'Объединение карточек',
        newValue: `присоединена карточка №${dup}${dupRow.company_name ? ` «${dupRow.company_name}»` : ''}: `
            + `заказов ${movedOrders}, контактных лиц ${movedContacts}`
            + (filled.length ? `; дополнено из неё: ${filled.join(', ')}` : ''),
    }], { name: actor ?? null });

    return { mainId: main, mergedId: dup, movedOrders, movedContacts };
}

/** Контрольные цифры ИНН (10 цифр — организация, 12 — предприниматель). */
export function isValidInn(raw: unknown): boolean {
    const d = String(raw ?? '').replace(/\D/g, '');
    const sum = (weights: number[]) => (weights.reduce((acc, w, i) => acc + w * Number(d[i]), 0) % 11) % 10;
    if (/^0+$/.test(d)) return false;
    if (d.length === 10) return sum([2, 4, 10, 3, 5, 9, 4, 6, 8]) === Number(d[9]);
    if (d.length === 12) {
        return sum([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === Number(d[10])
            && sum([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === Number(d[11]);
    }
    return false;
}

/**
 * Вписать в карточку ИНН, который до сих пор жил только в её заказах.
 *
 * Хозяин ИНН — карточка (закон 10.12.2026), а у старых карточек RetailCRM он
 * лежал в каждом заказе отдельно. Карточка его показывала, но не хранила, и
 * сохранить заказ по такому клиенту было нельзя. Пишем только в пустое поле.
 */
export async function fillCardInn(clientId: string | number, inn: string, actor: string): Promise<boolean> {
    const id = Number(clientId);
    const { data: current } = await supabase.from('clients').select('inn, merged_into').eq('id', id).maybeSingle();
    if (!current || (current as any).merged_into) return false;
    if (String((current as any).inn ?? '').trim()) return false;

    const { error } = await supabase.from('clients').update({ inn, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) throw new Error(`ИНН ${inn} не записался в карточку №${id}: ${error.message}`);

    await writeClientHistory(id, [{ field: 'ИНН', oldValue: null, newValue: `${inn} (перенесён из заказов клиента)` }], { name: actor });
    await rekeyClientRelation(relationKey(id, null), relationKey(id, inn));
    return true;
}
