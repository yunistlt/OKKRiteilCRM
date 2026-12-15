/**
 * Семён как помощник, а не только консультант.
 *
 * Решение владельца 02.11.2026: «Семён должен стать полноценным помощником для
 * девочек — уметь выполнять их просьбы: поставить задачи, найти заказ,
 * проанализировать заказы и подсказать».
 *
 * Здесь инструменты: план дня, поиск заказов, проверка заказа на дубль и
 * постановка задачи по заказу.
 *
 * Почему задачу Семён ставит сам, а письма и звонки — нет. Задача живёт внутри
 * системы, видна в карточке заказа и в «Оповещениях», снимается одной кнопкой —
 * ошибиться не страшно. Письмо и звонок уходят клиенту, их не вернуть, и по
 * прежнему решению владельца их готовит помощник, а отправляет человек.
 */
import { supabase } from '@/utils/supabase';
import { clientIdsByText } from '@/lib/orders-customer-search';
import { loadClientCards, orderContactFrom } from '@/lib/own-crm/order-contact';
import { isPlanGated, PLAN_GATED } from '@/lib/training/talk';
import { formatRub } from '@/lib/format';
import { loadStatusDirectory } from '@/lib/own-crm/status-code';
import { cardIdsForOrders, cardLabel, findClientCards } from '@/lib/okk-consultant-client-search';
import { DUPLICATE_WINDOW_DAYS, KIND_LABEL, loadDuplicateCandidates } from '@/lib/orders/duplicates';

/** Сколько заказов отдаём: список для разговора, а не выгрузка. */
const MAX_ORDERS = 15;

export const ASSISTANT_TOOLS = [
    {
        type: 'function' as const,
        function: {
            name: 'day_plan',
            description:
                'План на день: заказы, по которым сегодня нужно поработать, причина каждого, отработан ли он уже и чем (звонок, письмо, комментарий, смена статуса). Вызывай на «что у меня на сегодня», «разбери мой план», «что осталось», «почему этот заказ в плане». Менеджер видит свой план, руководитель — по всему отделу.',
            parameters: {
                type: 'object',
                properties: {
                    date: { type: 'string', description: 'День, ГГГГ-ММ-ДД. По умолчанию сегодня' },
                },
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'orders_find',
            description:
                'Найти заказы: по номеру, названию клиента, городу доставки, почте, статусу или периоду создания. Отдаёт номер, клиента, статус, сумму, менеджера и дату следующего контакта. Вызывай на просьбы «найди заказ», «какие у меня заказы в таком-то статусе», «покажи заказы клиента», «что у меня висит в просчёте», «заказ в такой-то город», «чья это почта». Менеджер получает только свои заказы.',
            parameters: {
                type: 'object',
                properties: {
                    number: { type: 'string', description: 'Номер заказа целиком или его начало' },
                    client: { type: 'string', description: 'Название клиента, его часть или ИНН — как сказал человек: кавычки, АО/ООО, порядок слов и опечатки не мешают, ищется похожее' },
                    city: { type: 'string', description: 'Город, область или часть адреса доставки в именительном падеже, например «Губаха»' },
                    email: { type: 'string', description: 'Почта клиента целиком или только домен, например «sales@firma.ru» или «firma.ru»' },
                    status: { type: 'string', description: 'Название статуса по-русски, например «В просчёте»' },
                    created_from: { type: 'string', description: 'Создан не раньше этой даты, ГГГГ-ММ-ДД' },
                    created_to: { type: 'string', description: 'Создан не позже этой даты, ГГГГ-ММ-ДД' },
                },
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'order_duplicates',
            description:
                'Проверить заказ на дубль: найти незакрытые заказы за 30 дней до и после него с тем же клиентом, ИНН, почтой, телефоном или тем же составом — у любого менеджера. Вызывай на «проверь на дубль», «это не дубль?», «есть похожие заказы?», «клиент уже писал?». В ответе перечисли номера заказов и что у каждого совпало; каждый номер пиши со знаком «№» (№900895) — так он станет ссылкой. Решение «дубль или нет» за человеком: ты показываешь кандидатов.',
            parameters: {
                type: 'object',
                properties: {
                    order_number: { type: 'string', description: 'Номер заказа, который проверяем' },
                },
                required: ['order_number'],
            },
        },
    },
    {
        type: 'function' as const,
        function: {
            name: 'create_order_task',
            description:
                'Поставить задачу по заказу: она появится в карточке заказа и в «Оповещениях» у того, кто просит. Вызывай, когда человек просит «поставь задачу», «напомни», «надо перезвонить такого-то числа». Задачу ставь только по прямой просьбе и обязательно скажи, по какому заказу и на какой срок её поставил.',
            parameters: {
                type: 'object',
                properties: {
                    order_number: { type: 'string', description: 'Номер заказа' },
                    title: { type: 'string', description: 'Что сделать — словами человека, коротко' },
                    due_date: { type: 'string', description: 'Срок, ГГГГ-ММ-ДД. Без срока задача будет без даты' },
                    due_time: { type: 'string', description: 'Время, ЧЧ:ММ — если человек его назвал' },
                },
                required: ['order_number', 'title'],
            },
        },
    },
] as const;

export const ASSISTANT_TOOL_NAMES: ReadonlySet<string> = new Set<string>(ASSISTANT_TOOLS.map((t) => t.function.name));

export interface AssistantToolContext {
    userRole?: string;
    retailCrmManagerId?: number | null;
    /** Кто просит: этим именем подписывается задача. */
    actorName?: string | null;
    actorUserId?: string | null;
}

/** Ё и Е — одна буква: люди пишут «в просчёте», на доске «В просчете». */
export function plainLetters(value: string): string {
    return String(value).trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

/**
 * Ядро названия клиента: без организационной формы и кавычек.
 *
 * Одно юрлицо записано по-разному: «АО " ИТЕКО Ресурс"», «АО «ИТЕКО Ресурс»».
 * Человек спрашивает третьим способом — и подстрока с кавычками не совпадает
 * ни с одной записью. Ищем по самому названию: «ИТЕКО Ресурс».
 */
export function clientNameCore(value: string): string {
    const cleaned = String(value)
        .replace(/[«»"'“”„`]/g, ' ')
        .replace(/[,()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // \b с кириллицей в JS не работает — границу слова задаём пробелом.
    const core = cleaned
        .replace(/^(?:ооо|оао|зао|пао|ао|ип|нао|фгуп|муп|гуп|ано)(?:\s+|$)/i, '')
        .trim();
    return core || cleaned;
}

/** Текст для поиска по строке заказа: она в нижнем регистре, знаки шаблона и условия убираем. */
function plainSearch(value: unknown): string {
    return String(value ?? '').toLowerCase().replace(/[%,()"\\]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Менеджер работает только со своими заказами; ОКК, РОП и владелец видят весь отдел. */
function seesWholeTeam(role?: string | null): boolean {
    return role === 'admin' || role === 'okk' || role === 'rop';
}

async function findOrders(args: any, ctx: AssistantToolContext): Promise<any> {
    const statuses = await loadStatusDirectory({ withInactive: true });

    let query = supabase
        .from('orders')
        .select('number, status, totalsumm, customer, customer_id, manager_id, createdAt, raw_payload')
        .is('crm_deleted_at', null)
        .order('createdAt', { ascending: false })
        .limit(MAX_ORDERS);

    if (args?.number) query = query.ilike('number', `${String(args.number).trim()}%`);
    /**
     * Клиента ищем по карточке, похожим названием, а заказы берём по её номеру.
     * Было `ilike` по JSON заказа: таймаут на 38 000 строк и только точное
     * написание (Андрей 11.12.2026, «АО " ИТЕКО Ресурс"»).
     */
    let clientMatch: { matched: string[]; similarOnly: boolean; otherVariants?: string[] } | undefined;
    if (args?.client) {
        const found = await findClientCards(String(args.client));
        if (!found.ok) return { available: false, reason: found.reason };
        if (found.cards.length === 0) {
            return {
                available: false,
                reason: `Клиента, похожего на «${String(args.client).trim()}», нет ни среди карточек, ни по ИНН.`,
            };
        }
        query = query.in('customer_id', cardIdsForOrders(found.cards));
        clientMatch = {
            matched: found.cards.map(cardLabel),
            similarOnly: found.similarOnly,
            otherVariants: found.otherVariants.length ? found.otherVariants.map(cardLabel) : undefined,
        };
    }
    /**
     * Город и почта лежат в поисковой строке заказа — той же, по которой ищет
     * раздел «Заказы» (триграммный индекс, без перебора таблицы). Почта бывает
     * записана только в карточке клиента, поэтому смотрим и туда.
     */
    if (args?.city) query = query.ilike('search_text', `%${plainSearch(args.city)}%`);
    if (args?.email) {
        const mail = plainSearch(args.email).replace(/^@/, '');
        if (mail.length < 4) return { available: false, reason: 'Назовите почту или домен целиком.' };
        const cards = await clientIdsByText(mail);
        query = query.or([
            `search_text.ilike.%${mail}%`,
            ...(cards.length ? [`customer_id.in.(${cards.filter((id) => /^\d+$/.test(id)).join(',')})`] : []),
        ].join(','));
    }
    if (args?.created_from) query = query.gte('createdAt', String(args.created_from));
    if (args?.created_to) query = query.lte('createdAt', `${String(args.created_to)}T23:59:59`);

    if (args?.status) {
        // Человек пишет «в просчёте», на доске статус назван «В просчете»:
        // сравнение в лоб не находило ничего, и Семён отвечал «такого статуса
        // нет». Ё и Е при сравнении — одна буква (та же грабля, что в правилах).
        const wanted = plainLetters(args.status);
        const match = statuses.find((row) => plainLetters(row.name) === wanted)
            ?? statuses.find((row) => plainLetters(row.name).includes(wanted));
        if (!match) {
            return {
                available: false,
                reason: `Статуса «${args.status}» нет на доске. Назовите статус так, как он написан в «Статусах и переходах».`,
            };
        }
        query = query.eq('status', match.code);
    }

    if (!seesWholeTeam(ctx.userRole)) {
        if (!ctx.retailCrmManagerId) {
            return { available: false, reason: 'Не вижу, чьи заказы показывать: у вашей учётной записи нет номера менеджера.' };
        }
        if (await isPlanGated(Number(ctx.retailCrmManagerId))) return { available: false, reason: PLAN_GATED };
        query = query.eq('manager_id', ctx.retailCrmManagerId);
    }

    const { data, error } = await query;
    if (error) return { available: false, reason: error.message };

    const nameByCode = new Map(statuses.map((row) => [row.code, row.name]));

    // Почта и телефон: без них нельзя ни написать письмо, ни позвонить, а
    // Семён шёл сюда именно за этим и упирался в «не хватает email».
    const cardById = await loadClientCards(((data ?? []) as any[]).map((o) => o.customer_id));

    const managerIds = Array.from(new Set(((data ?? []) as any[]).map((o) => o.manager_id).filter(Boolean)));
    const managerById = new Map<number, string>();
    if (managerIds.length > 0) {
        const { data: managers } = await supabase.from('managers').select('id, first_name, last_name').in('id', managerIds);
        for (const row of (managers ?? []) as any[]) {
            managerById.set(Number(row.id), [row.first_name, row.last_name].filter(Boolean).join(' '));
        }
    }

    const orders = ((data ?? []) as any[]).map((o) => ({
        number: o.number,
        client: o.customer?.nickName ?? o.raw_payload?.contragent?.legalName ?? null,
        status: nameByCode.get(o.status) ?? o.status,
        amount: Number(o.totalsumm ?? 0),
        amountText: formatRub(o.totalsumm),
        manager: o.manager_id ? managerById.get(Number(o.manager_id)) ?? null : null,
        ...orderContactFrom(o, cardById.get(Number(o.customer_id))),
        createdAt: String(o.createdAt ?? '').slice(0, 10),
        nextContactDate: o.raw_payload?.customFields?.data_kontakta ?? null,
    }));

    return {
        available: true,
        found: orders.length,
        // Каких клиентов нашёл: если точного совпадения не было, Семён обязан
        // сказать «нашёл похожего» и назвать, а не выдавать за точное.
        client: clientMatch
            ? {
                ...clientMatch,
                note: clientMatch.similarOnly
                    ? 'Точного совпадения нет — взяты похожие названия. Назови их человеку.'
                    : undefined,
            }
            : undefined,
        limited: orders.length === MAX_ORDERS ? `Показаны первые ${MAX_ORDERS}, уточните запрос` : undefined,
        orders,
    };
}

/**
 * Похожие заказы. Ищем у всех менеджеров, а не только у того, кто спрашивает:
 * дубль почти всегда лежит у соседа — клиент написал на почту и позвонил, и
 * заявки разошлись по разным людям. Список заказов отдела менеджеру и так
 * открыт, нового доступа это не даёт.
 */
async function findDuplicates(args: any): Promise<any> {
    const number = String(args?.order_number ?? '').replace(/[^\dА-Яа-яA-Za-z-]/g, '').trim();
    if (!number) return { available: false, reason: 'Нужен номер заказа.' };

    const { data: order } = await supabase
        .from('orders')
        .select('order_id, number')
        .eq('number', number)
        .is('crm_deleted_at', null)
        .maybeSingle();
    if (!order) return { available: false, reason: `Заказа №${number} нет в базе.` };

    const candidates = (await loadDuplicateCandidates([Number((order as any).order_id)]))
        .get(Number((order as any).order_id)) ?? [];

    return {
        available: true,
        order: number,
        rule: `Ищем незакрытые заказы за ${DUPLICATE_WINDOW_DAYS} дней до и после этого, двух видов. Повтор заявки этого клиента — совпала карточка клиента, ИНН, почта или телефон. Возможный дубль на тендер — другая организация, но хотя бы одна позиция совпала по товару и количеству (доставку и монтаж не сравниваем) и тот же город доставки; если город доставки не заполнен у одного из заказов, заказ показываем с пометкой «город не указан», разные города — не дубль. Почта и телефон, общие для пяти и больше клиентов (номер 8-800, ящик посредника), не в счёт.`,
        found: candidates.length,
        candidates: candidates.slice(0, MAX_ORDERS).map((c) => ({
            number: c.orderNumber,
            client: c.client,
            status: c.statusName,
            manager: c.manager,
            createdAt: c.createdAt,
            kind: KIND_LABEL[c.kind],
            matched: c.matchedText,
            matchedItems: c.matchedItems ?? undefined,
            deliveryCity: c.kind === 'tender' ? (c.cityMatch === 'same' ? c.deliveryCity : 'город доставки не указан') : undefined,
        })),
        limited: candidates.length > MAX_ORDERS ? `Показаны первые ${MAX_ORDERS} из ${candidates.length}` : undefined,
        note: candidates.length === 0 ? 'Похожих незакрытых заказов не нашлось.' : undefined,
    };
}

async function createTask(args: any, ctx: AssistantToolContext): Promise<any> {
    const orderNumber = String(args?.order_number ?? '').trim();
    const title = String(args?.title ?? '').trim();
    if (!orderNumber || !title) return { available: false, reason: 'Нужны номер заказа и что сделать.' };

    const { data: order } = await supabase
        .from('orders')
        .select('number, manager_id, customer')
        .eq('number', orderNumber)
        .is('crm_deleted_at', null)
        .maybeSingle();

    if (!order) return { available: false, reason: `Заказа №${orderNumber} нет в базе.` };

    // Чужой заказ менеджеру не трогаем: задача попадёт не тому человеку.
    if (!seesWholeTeam(ctx.userRole)
        && ctx.retailCrmManagerId
        && Number((order as any).manager_id) !== Number(ctx.retailCrmManagerId)) {
        return { available: false, reason: `Заказ №${orderNumber} ведёт другой менеджер — задачу по нему поставить нельзя.` };
    }

    const { data, error } = await supabase
        .from('order_tasks')
        .insert({
            order_number: orderNumber,
            title,
            due_date: args?.due_date || null,
            due_time: args?.due_time || null,
            // Задачу просил человек, Семён только записал — поэтому источник
            // «manager», а автор тот, кто спрашивал.
            source: 'manager',
            created_by: ctx.actorName || 'Семён по просьбе',
            created_by_user_id: ctx.actorUserId ?? null,
        })
        .select('id, order_number, title, due_date, due_time')
        .maybeSingle();

    if (error) return { available: false, reason: error.message };

    return {
        available: true,
        created: true,
        task: data,
        where: `Задача видна в карточке заказа №${orderNumber} и во вкладке «Задачи» в «Оповещениях».`,
    };
}

async function dayPlan(args: any, ctx: AssistantToolContext): Promise<any> {
    const date = String(args?.date ?? '').match(/^\d{4}-\d{2}-\d{2}$/)
        ? String(args.date)
        : new Date().toISOString().slice(0, 10);

    let query = supabase
        .from('sales_rop_task')
        .select('order_number, client, amount, reason_text, status_name, touched, touch_kind, manager_id')
        .eq('plan_date', date);

    if (!seesWholeTeam(ctx.userRole)) {
        if (!ctx.retailCrmManagerId) {
            return { available: false, reason: 'Не вижу, чей план показывать: у вашей учётной записи нет номера менеджера.' };
        }
        query = query.eq('manager_id', ctx.retailCrmManagerId);
    }

    const { data, error } = await query;
    if (error) return { available: false, reason: error.message };

    const rows = (data ?? []) as any[];
    if (rows.length === 0) {
        return { available: true, date, total: 0, note: `На ${date} задач в плане нет.` };
    }

    const managerIds = Array.from(new Set(rows.map((r) => r.manager_id).filter(Boolean)));
    const managerById = new Map<number, string>();
    if (managerIds.length > 1) {
        const { data: managers } = await supabase.from('managers').select('id, first_name, last_name').in('id', managerIds);
        for (const row of (managers ?? []) as any[]) {
            managerById.set(Number(row.id), [row.first_name, row.last_name].filter(Boolean).join(' '));
        }
    }

    const tasks = rows.map((r) => ({
        order: r.order_number,
        client: r.client,
        amount: Number(r.amount ?? 0),
        amountText: formatRub(r.amount),
        status: r.status_name,
        reason: r.reason_text,
        done: Boolean(r.touched),
        // Чем именно закрыли задачу: перенос даты её не закрывает.
        doneBy: r.touch_kind ?? null,
        manager: managerById.get(Number(r.manager_id)) ?? undefined,
    }));

    return {
        available: true,
        date,
        total: tasks.length,
        done: tasks.filter((t) => t.done).length,
        left: tasks.filter((t) => !t.done).length,
        rule: 'Задача считается отработанной, если по заказу сегодня был звонок, письмо, комментарий или смена статуса. Перенос даты следующего контакта задачу не закрывает.',
        tasks,
    };
}

export async function executeAssistantTool(name: string, args: any, ctx: AssistantToolContext): Promise<any> {
    if (name === 'day_plan') return dayPlan(args, ctx);
    if (name === 'orders_find') return findOrders(args, ctx);
    if (name === 'order_duplicates') return findDuplicates(args);
    if (name === 'create_order_task') return createTask(args, ctx);
    return { available: false, reason: `Неизвестный инструмент помощника: ${name}` };
}
