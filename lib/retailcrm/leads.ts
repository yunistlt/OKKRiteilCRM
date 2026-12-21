import { supabase } from '@/utils/supabase';
import { sanitizeClientName } from '@/lib/leads/client-name';
import { fetchRetailCrmOrder } from './orders';
import {
    buildLeadCustomerCustomFields,
    buildLeadOrderCustomFields,
    unspecifiedLabel,
    type LeadFieldHints,
} from './lead-defaults';
import { routeNewOrder } from '@/lib/own-crm/own-order-insert';
import { clientHintsForOrder, existingClientHint } from '@/lib/own-crm/lead-client';
import { assignManagerForNewOrder } from '@/lib/own-crm/assign-manager';
import { phoneTail7 } from '@/lib/orders-by-phone';

export async function getCrmConfig() {
    const url = process.env.RETAILCRM_URL || process.env.RETAILCRM_BASE_URL;
    const key = process.env.RETAILCRM_API_KEY;
    const site = process.env.RETAILCRM_SITE;
    if (!url || !key) throw new Error('RetailCRM config missing: URL or API_KEY');
    if (!site) throw new Error('RetailCRM config missing: RETAILCRM_SITE (shop code) is not set in environment variables');
    return { url: url.replace(/\/+$/, ''), key, site };
}

export type CorporateLeadDetails = {
    isCorporate?: boolean;
    companyName?: string | null;
    inn?: string | null;
    kpp?: string | null;
    address?: string | null;
    contactName?: string | null;
    contactPhone?: string | null;
    bank?: string | null;
    bik?: string | null;
    bankAccount?: string | null;
    corrAccount?: string | null;
};

/**
 * Заявка из веб-формы без ТЗ (обратный звонок / контактная форма): в теле только
 * телефон + согласие на обработку ПДн + страница, откуда пришли; вложений нет.
 * Сравнивать в тендер-дедупе нечего — иначе разные клиенты с одной страницы товара
 * склеиваются в «дубль». Признак: нет вложений И тело имеет разметку веб-формы.
 */
function isFormWithoutTZ(params: {
    subject?: string;
    bodySnippet?: string;
    attachmentNames?: string[];
    attachmentText?: string;
}): boolean {
    if ((params.attachmentNames || []).filter(Boolean).length > 0) return false;
    if ((params.attachmentText || '').trim().length > 0) return false;
    const haystack = `${params.subject || ''}\n${params.bodySnippet || ''}`.toLowerCase();
    return /с какой страницы|согласие на обработку|обратн\w* звонок|заказать звонок|перезвон/i.test(haystack);
}

/**
 * Создать заявку по входящему ПИСЬМУ (AI-секретарь «Катерина»).
 * Статус «Новая» (novyi-1). Менеджер назначается сразу, если передан.
 * Возвращает id и номер созданного заказа.
 */
/**
 * Заявка без менеджера не создаётся (требование владельца 02.10.2026): её
 * никто не ведёт, она не попадает ни в план дня, ни в зарплату, ни в ОКК.
 * Если поток не назвал менеджера — выбираем так же, как автоприём почты.
 */
async function ensureManager(orderData: any): Promise<void> {
    const assignment = await assignManagerForNewOrder({
        managerId: orderData?.managerId,
        email: orderData?.email,
        phone: orderData?.phone,
    });
    orderData.managerId = assignment.managerId;
}

/**
 * Доп. телефон заказа — первый номер письма, не совпадающий с основным
 * (сравнение по последним семи цифрам, как ищет звонок).
 */
export function pickAdditionalPhone(main: string | null | undefined, phones: string[] | null | undefined): string | null {
    const mainTail = phoneTail7(main);
    for (const p of phones ?? []) {
        const tail = phoneTail7(p);
        if (tail && tail !== mainTail) return p;
    }
    return null;
}

/**
 * Номера из письма без наших линий: в пересылке и цитате бывает подпись нашего
 * менеджера с городским номером ЗМК. Наша линия — та, на которую звонят
 * клиенты (входящие Телфина); списка номеров в коде нет. Один запрос по
 * индексу на номер, номеров в письме — единицы.
 */
async function withoutOurLines(phones: string[] | undefined): Promise<string[]> {
    const list = (phones ?? []).filter((p) => phoneTail7(p));
    if (!list.length) return [];
    const digits = list.map((p) => p.replace(/\D/g, '').slice(-10));
    const { data, error } = await supabase
        .from('raw_telphin_calls')
        .select('to_number_normalized')
        .eq('direction', 'incoming')
        .in('to_number_normalized', digits)
        .limit(digits.length * 5);
    if (error) {
        // Не проверили — доп. телефон не пишем: лучше без него, чем наш номер у клиента.
        console.warn('[email-lead] наши линии не проверились:', error.message);
        return [];
    }
    const ours = new Set(((data ?? []) as any[]).map((r) => String(r.to_number_normalized)));
    return list.filter((_, i) => !ours.has(digits[i]));
}

export async function createEmailLead(params: {
    email: string;
    name?: string;
    phone?: string;
    /** Все номера из письма: первый, отличный от основного, станет доп. телефоном. */
    otherPhones?: string[];
    subject?: string;
    bodySnippet?: string;
    attachmentNames?: string[];
    managerId?: number | null;
    corporateDetails?: CorporateLeadDetails | null;
    attachmentText?: string;
    fieldHints?: LeadFieldHints;
}): Promise<{ id: number; number: string }> {
    // Клиент всегда корпоративный (B2B). Карточку найдёт или заведёт запись
    // заказа — по ИНН, затем по названию с почтой или телефоном. В RetailCRM
    // карточки больше не уходят (решение владельца 15.10.2026).
    const existingCustomerHint = await existingClientHint({ email: params.email, phone: params.phone });

    // Проверка на дубликат тендера
    let assignedManagerId = params.managerId;
    let duplicateReason = '';
    let duplicateOfNumber: string | null = null;
    
    try {
        if (isFormWithoutTZ(params)) {
            // Веб-форма без ТЗ (обратный звонок / контактная форма): тело — телефон
            // + согласие + страница, сравнивать нечего. Тендер-дедуп не запускаем,
            // иначе разные клиенты с одной страницы товара склеиваются в «дубль».
            console.log('[Tender Duplicate] Пропуск: заявка из веб-формы без ТЗ');
        } else {
            const { findTenderDuplicate } = await import('./tender-duplicates');
            const dupResult = await findTenderDuplicate({
                bodyText: params.bodySnippet || '',
                attachmentText: params.attachmentText || '',
                attachmentNames: params.attachmentNames || [],
                deliveryAddress: params.corporateDetails?.address || null
            });

            if (dupResult) {
                assignedManagerId = dupResult.managerId;
                duplicateOfNumber = dupResult.refOrderNumber;
                duplicateReason = `\n\n⚠️ ДУБЛИКАТ ТЕНДЕРА: обнаружен дублирующий запрос на тендер (ранее создан заказ №${dupResult.refOrderNumber}, ответственный менеджер назначен автоматически)`;
            }
        }
    } catch (dupErr) {
        console.error('Error running duplicate check:', dupErr);
    }

    // Мягкая пометка «возможно дубль»: у клиента уже есть заказ за последние N дней.
    // Заказ всё равно создаём — по разметке менеджеров (78 дублей из 399 заказов секретаря за
    // 60 дней) такие письма примерно в половине случаев оказываются ЗАКОННОЙ новой заявкой, и
    // автоматически отличить их нельзя: ни сходство текста (медиана 0.79 у дублей против 0.80 у
    // законных), ни совпадение темы (47% против 39%) не разделяют. Поэтому решение оставляем
    // менеджеру, но показываем ему предыдущий заказ сразу в карточке, чтобы не искать вручную.
    let recentHint = '';
    if (!duplicateOfNumber && params.email) {
        try {
            const { getDuplicateHintDays } = await import('@/lib/email/routes');
            const hintDays = await getDuplicateHintDays();
            const since = new Date(Date.now() - hintDays * 86400000).toISOString();
            const { data: recent } = await supabase
                .from('orders')
                .select('number, created_at')
                // Регистр email в CRM не нормализован; lower() в фильтр не завернуть (иначе не
                // сработает индекс idx_orders_raw_email_created) — сравниваем оба варианта.
                .in('raw_payload->>email', Array.from(new Set([params.email.trim(), params.email.trim().toLowerCase()])))
                .gte('created_at', since)
                .order('created_at', { ascending: false })
                .limit(1);
            const prev = recent?.[0];
            if (prev) {
                const days = Math.floor((Date.now() - new Date(prev.created_at).getTime()) / 86400000);
                const when = days === 0 ? 'сегодня' : `${days} дн. назад`;
                recentHint = `возможно дубль ${prev.number} (заявка того же клиента ${when}) — проверьте`;
            }
        } catch (hintErr) {
            console.error('Error running recent-order hint:', hintErr);
        }
    }

    const attNames = (params.attachmentNames || []).filter(Boolean);
    const bodyPart = (params.bodySnippet || '').trim()
        || (attNames.length ? 'Тело письма пустое — суть во вложении (прикреплено к заказу).' : 'не распознано — открыть письмо');
    const attLine = attNames.length ? `\n\n📎 Вложения: ${attNames.join(', ')}` : '';
    const comment = `✉️ Заявка принята AI-секретарём (входящее письмо)
 
📧 Email: ${params.email || 'не определён'}${params.phone ? `\n📱 Телефон: ${params.phone}` : ''}
📨 Тема: ${params.subject || '(без темы)'}
 
📝 Текст письма:
${bodyPart}${attLine}${duplicateReason}`;

    const orderData: any = {
        status: 'novyi-1', // всегда «Новая»
        // Имя клиента: без имён наших ботов и заглушек; не узнали — «Лид»
        // (менеджеру не должно прилетать обращение «Елена» к мужчине, доработка №35).
        firstName: sanitizeClientName(params.corporateDetails?.contactName) || sanitizeClientName(params.name) || 'Лид',
        customerComment: comment,
        // Реквизиты из письма: по ИНН и названию запись заказа найдёт карточку
        // клиента или заведёт её. Без них карточка плодилась бы на каждую заявку.
        ...clientHintsForOrder(params.corporateDetails),
        source: { source: 'email-secretary' },
        // Обязательные поля карточки: без них менеджер не сохранит заказ.
        customFields: await buildLeadOrderCustomFields(params.fieldHints),
    };
    if (params.email) orderData.email = params.email;
    if (params.phone) orderData.phone = params.phone;
    const additionalPhone = pickAdditionalPhone(params.phone, await withoutOurLines(params.otherPhones));
    if (additionalPhone) orderData.additionalPhone = additionalPhone;
    if (duplicateOfNumber) {
        orderData.managerComment = `дубль ${duplicateOfNumber}`;
    } else if (recentHint) {
        orderData.managerComment = recentHint;
    }
    if (existingCustomerHint) {
        orderData.managerComment = orderData.managerComment
            ? `${orderData.managerComment}\n${existingCustomerHint}`
            : existingCustomerHint;
    }
    if (assignedManagerId) orderData.managerId = assignedManagerId;

    await ensureManager(orderData);
    const orderResult = await routeNewOrder(orderData);
    const number = (orderResult.order && orderResult.order.number) || orderResult.number || String(orderResult.id);
    return { id: orderResult.id as number, number: String(number) };
}

// Форматирует найденные в каталоге ЗМК позиции с реальной ценой — для менеджера.
// Цена показывается только менеджеру в комментарии заказа; клиенту в чате она не озвучивается.
export function formatMatchedCatalogProducts(
    products?: Array<{ name: string; price: number; url?: string; category?: string; priceSource?: 'live' | 'cache' | 'none' }>
): string {
    if (!products || products.length === 0) return '';
    const lines = products
        .filter((p) => p && p.name)
        .map((p, i) => {
            let priceStr: string;
            if (p.price > 0) {
                const note = p.priceSource === 'cache' ? ' (из кэша, сверьте на сайте)' : ' (актуально с сайта)';
                priceStr = `${Math.round(p.price).toLocaleString('ru-RU')} ₽${note}`;
            } else {
                // Цены нет ни живой, ни в выгрузке: на сайте её не задали.
                priceStr = 'цены на сайте нет — надо актуализировать';
            }
            return `${i + 1}. ${p.name} — ${priceStr}${p.url ? ` — ${p.url}` : ''}`;
        });
    if (lines.length === 0) return '';
    return `\n📦 НАЙДЕНО В КАТАЛОГЕ ЗМК (реальная цена — для менеджера; клиенту НЕ озвучена):\n${lines.join('\n')}\n`;
}

export async function createLeadInCrm(params: {
    /** Имя клиента, если он назвался; не назвался — не передаём (в карточке будет «ИИ-Лид»). */
    name?: string;
    phone?: string;
    email?: string;
    telegram?: string;
    query_summary: string;
    domain?: string;
    utm?: any;
    items?: string[];
    city?: string;
    history?: Array<{ role: string; content: string }>;
    visitedPages?: Array<{ url: string; title: string }>;
    managerId?: number | null;
    matchedCatalogProducts?: Array<{ name: string; price: number; url?: string; category?: string; priceSource?: 'live' | 'cache' | 'none' }>;
    corporateDetails?: CorporateLeadDetails | null;
    orderMethod?: string;
    fieldHints?: LeadFieldHints;
}) {
    console.log('Creating lead in RetailCRM:', params);
    // Категорию товара подсказывает каталог, если Елена подобрала позиции.
    const fieldHints: LeadFieldHints = {
        productCategory: params.matchedCatalogProducts?.find((p) => p.category)?.category || null,
        ...params.fieldHints,
    };

    /**
     * Клиента в RetailCRM не заводим: карточку найдёт или создаст у себя
     * `insertOwnOrder` (по ИНН, затем по названию с почтой или телефоном).
     * Раньше карточка появлялась в RetailCRM, у нас её не было, и в заказе
     * пустовали компания и реквизиты — разбор заказа 1039А (02.10.2026).
     */
    const existingCustomerHint = await existingClientHint({ email: params.email, phone: params.phone });

    // 3. Format Manager Comment
    const visitedPagesStr = params.visitedPages?.slice(-5).map(p => p.url).join(', ') || 'неизвестно';
    const cityStr = params.city || 'не определен';
    const telegramStr = params.telegram ? `Telegram: ${params.telegram}` : '';
    
    let historyLog = '';
    if (params.history) {
        historyLog = params.history.map(h => `${h.role === 'user' ? 'Клиент' : 'ИИ'}: ${h.content}`).join('\n');
    }

    const catalogBlock = formatMatchedCatalogProducts(params.matchedCatalogProducts);

    const managerComment = `🔥 НОВЫЙ ЛИД ИЗ ИИ-ЧАТА

📍 ГЕО: ${cityStr}
📱 КОНТАКТЫ: ${telegramStr || params.phone || params.email || 'указаны в карточке'}

📝 СУТЬ ЗАПРОСА (Анализ от Семёна):
${params.query_summary}

-------------------------------------------
🔎 ДЕТАЛИ:
- Страницы: ${visitedPagesStr}
- Товары: ${params.items?.join(', ') || 'не указаны'}
${catalogBlock}
📜 КРАТКИЙ ЛОГ ДИАЛОГА:
${historyLog.split('\n').slice(-10).join('\n')}
`;

    // 2. Create Order/Lead
    const orderData: any = {
        status: 'novyi-1', // Correct code for "Новый" from dictionary
        orderMethod: params.orderMethod || 'live-chat',
        lastName: 'ИИ-Лид',
        // Имени не узнали — оставляем пустым: в карточке будет «ИИ-Лид», а не
        // выдуманное имя и не имя нашего бота (доработка №35).
        firstName: sanitizeClientName(params.corporateDetails?.contactName) || sanitizeClientName(params.name) || '',
        phone: params.phone,
        email: params.email,
        customerComment: managerComment,
        ...clientHintsForOrder(params.corporateDetails),
        ...(existingCustomerHint ? { managerComment: existingCustomerHint } : {}),
        source: {
            source: params.utm?.source || 'ai-widget',
            medium: params.utm?.medium || 'chat',
            campaign: params.utm?.campaign || ''
        },
        // Обязательные поля карточки: без них менеджер не сохранит заказ.
        customFields: await buildLeadOrderCustomFields(fieldHints),
    };


    if (params.managerId) {
        orderData.managerId = params.managerId;
    }

    if (params.items && params.items.length > 0) {
        orderData.customerComment += `\nИнтересовался товарами: ${params.items.join(', ')}`;
    }

    await ensureManager(orderData);
    // Заказ заводится у нас; не записался — `insertOwnOrder` бросает сам.
    return routeNewOrder(orderData);
}

/**
 * Заявка по телефонному звонку — общая часть секретаря Телфина и ИИ-РОПа.
 * Статус всегда «Новая» (novyi-1). Менеджера выбирает общее правило всех потоков
 * (`ensureManager` → указанный, хозяин клиента по телефону, поровну по нагрузке).
 */
async function createPhoneLead(params: {
    phone: string;
    name?: string | null;
    comment: string;
    source: string;
    managerId?: number | null;
    fieldHints?: LeadFieldHints;
}): Promise<{ id: number; number: string; managerId: number }> {
    // Клиент всегда корпоративный (B2B). Карточку найдёт или заведёт запись
    // заказа: по звонку известен только телефон, по нему и ищем.
    const existingCustomerHint = await existingClientHint({ phone: params.phone });

    const orderData: any = {
        status: 'novyi-1', // всегда «Новая»
        firstName: sanitizeClientName(params.name) || 'Лид',
        phone: params.phone,
        customerComment: params.comment,
        ...(existingCustomerHint ? { managerComment: existingCustomerHint } : {}),
        source: { source: params.source },
        // Обязательные поля карточки: без них менеджер не сохранит заказ.
        customFields: await buildLeadOrderCustomFields(params.fieldHints),
    };
    if (params.managerId) orderData.managerId = params.managerId;

    await ensureManager(orderData);
    const orderResult = await routeNewOrder(orderData);

    const number = (orderResult.order && orderResult.order.number) || orderResult.number || String(orderResult.id);
    return { id: orderResult.id as number, number: String(number), managerId: Number(orderData.managerId) };
}

/**
 * Заявка по входящему звонку, который приняла Василиса (владелец 21.12.2026):
 * она выяснила, что нужна продукция. Менеджер — хозяин клиента или по правилу
 * распределения новых заявок (`ensureManager`), если поток его не знает.
 */
export async function createBotInboundLead(params: {
    phone: string;
    managerId: number | null;
    calledAt: string;
    summary: string;
    clientName?: string | null;
    company?: string | null;
}): Promise<{ id: number; number: string; managerId: number }> {
    const when = new Date(params.calledAt).toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const comment = `📞 Входящий звонок ${when} (МСК) приняла Василиса (голосовой помощник) и завела заявку.

📱 Телефон: ${params.phone}${params.company ? `\n🏢 Компания: ${params.company}` : ''}

📝 Что нужно клиенту (со слов в разговоре):
${params.summary.trim() || 'уточнить у клиента — запись разговора в карточке'}`;
    return createPhoneLead({
        phone: params.phone,
        name: params.clientName,
        comment,
        source: 'telphin-secretary',
        managerId: params.managerId,
    });
}

/**
 * Создать заявку по входящему звонку (AI-секретарь Телфина).
 * Возвращает id заказа, номер (для озвучки клиенту) и назначенного менеджера —
 * на него же секретарь переводит звонок.
 */
export async function createSecretaryLead(params: {
    phone: string;
    name?: string;
    summary?: string;            // распознанная суть запроса (voice_navigator_STT)
    managerId?: number | null;   // если поток уже знает менеджера
    fieldHints?: LeadFieldHints;
}): Promise<{ id: number; number: string; managerId: number }> {
    const comment = `📞 Заявка принята AI-секретарём (входящий звонок)

📱 Телефон: ${params.phone || 'не определён'}

📝 Суть запроса (распознано):
${params.summary?.trim() || 'не распознано — уточнить у клиента'}`;

    return createPhoneLead({
        phone: params.phone,
        name: params.name,
        comment,
        source: 'telphin-secretary',
        managerId: params.managerId,
        fieldHints: params.fieldHints,
    });
}

/** Код источника: человек позвонил, никто не взял трубку. Не `missed-call` — тот про заказ обратного звонка с сайта. */
export const MISSED_PHONE_CALL_SOURCE = 'missed-phone-call';

/**
 * Заявка по неотвеченному звонку с нового номера (ТЗ владельца 13.12.2026):
 * чтобы номер не потерялся и был виден в воронке. Разговора не было, поэтому
 * о запросе ничего не известно — менеджер узнает, когда перезвонит.
 */
export async function createMissedCallLead(params: {
    phone: string;
    managerId: number | null;
    callStartedAt: string;
}): Promise<{ id: number; number: string; managerId: number }> {
    const when = new Date(params.callStartedAt).toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const comment = `📞 Заявка по неотвеченному звонку ${when} (МСК): человек позвонил, трубку никто не взял.

📱 Телефон: ${params.phone}

📝 Что хотел клиент — не известно: перезвонить и узнать. Задача «перезвонить» стоит первой в плане дня.`;

    return createPhoneLead({
        phone: params.phone,
        comment,
        source: MISSED_PHONE_CALL_SOURCE,
        managerId: params.managerId,
    });
}

/**
 * Заявка, которую завёл ИИ-РОП по расшифровке разговора: звонок с незнакомого
 * номера, менеджер поговорил, а заказ не завёл. Менеджер — тот, кто говорил.
 */
export async function createCallLead(params: {
    phone: string;
    managerId: number | null;
    callStartedAt: string;
    summary: string;
    clientName?: string | null;
    company?: string | null;
}): Promise<{ id: number; number: string; managerId: number }> {
    const when = new Date(params.callStartedAt).toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const comment = `📞 Заказ завёл ИИ-РОП по входящему звонку ${when} (МСК): разговор был, заказ не заведён.

📱 Телефон: ${params.phone}${params.company ? `\n🏢 Компания: ${params.company}` : ''}

📝 Что хотел клиент (по расшифровке):
${params.summary.trim() || 'уточнить у клиента — запись разговора в карточке'}`;

    return createPhoneLead({
        phone: params.phone,
        name: params.clientName,
        comment,
        source: 'call-ai',
        managerId: params.managerId,
    });
}

/** Код источника: Василиса позвонила своему клиенту, и ему нужна продукция. */
export const BOT_DEV_CALL_SOURCE = 'voicebot-dev';

/** Заявка по звонку Василисы своему клиенту: раньше покупал, теперь снова что-то нужно. */
export async function createBotDevLead(params: {
    phone: string;
    managerId: number | null;
    calledAt: string;
    summary: string;
    clientName?: string | null;
    company?: string | null;
}): Promise<{ id: number; number: string; managerId: number }> {
    const when = new Date(params.calledAt).toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const comment = `📞 Василиса (голосовой помощник) позвонила клиенту ${when} (МСК): раньше покупал, сейчас есть потребность.

📱 Телефон: ${params.phone}${params.company ? `\n🏢 Компания: ${params.company}` : ''}

📝 Что нужно клиенту:
${params.summary.trim() || 'уточнить у клиента — запись разговора в карточке'}`;

    return createPhoneLead({
        phone: params.phone,
        name: params.clientName,
        comment,
        source: BOT_DEV_CALL_SOURCE,
        managerId: params.managerId,
    });
}
