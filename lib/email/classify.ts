/**
 * Маршрутизатор входящей почты «Катерина»: по СОДЕРЖАНИЮ письма выбирает один маршрут —
 * новая заявка (→ заказ менеджеру), бухгалтерия / логистика / юрист (→ пересылка в отдел)
 * или «не заявка» (пропуск).
 *
 * Решение:
 *  1) Детерминированные пре-фильтры (в воркере): noreply-отправитель → пропуск без AI;
 *     переписка по заказу (Re/тег CRM) не может стать НОВОЙ заявкой (заказ не плодим), но
 *     по содержанию всё равно может уйти в отдел.
 *  2) AI выбирает ровно один маршрут из пяти.
 *
 * Прод-промпт живёт в БД (ai_prompts, key 'email_secretary_classifier');
 * здесь встроенный дефолт-fallback.
 */
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { supabase } from '@/utils/supabase';
import { recordAiUsage, AiAgent } from '@/lib/ai-usage';
import { recordOpenAiOk, recordOpenAiQuotaError } from '@/lib/openai-health';
import { decodeHtmlEntities } from '@/lib/email/html-text';
import { MODELS } from '@/lib/ai/models';

export const SECRETARY_PROMPT_KEY = 'email_secretary_classifier';

/** Технические коды маршрутов, которые возвращает AI. Отделы = пересылка, остальное — заказ/пропуск. */
export type EmailRoute = 'new_request' | 'accounting' | 'logistics' | 'legal' | 'procurement' | 'not_request';
export const DEPARTMENT_ROUTES: ReadonlyArray<EmailRoute> = ['accounting', 'logistics', 'legal', 'procurement'];

export interface CorporateDetails {
    isCorporate: boolean;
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
}

export interface RouteVerdict {
    route: EmailRoute;
    confidence: number; // 0..1
    reasoning: string; // на русском
    orderNumber?: string | null;
    failed?: boolean;  // true = анализ не выполнен (сбой AI / не настроен) — НЕ финализировать, повторить
    /**
     * В письме есть КОНКРЕТНЫЙ новый запрос на просчёт (позиция + количество/характеристики/объект),
     * а не уточнение по уже обсуждаемому. Признак сильнее эвристик «это переписка»: клиент часто
     * отвечает на нашу старую ветку, начиная НОВЫЙ запрос (инцидент 11.08.2026, ТД Карусель).
     */
    newInquiry?: boolean;
    corporateDetails?: CorporateDetails | null;
}

export interface EmailAttachmentMeta {
    filename?: string | null;
    contentType?: string | null;
}

export interface EmailForClassification {
    fromEmail?: string | null;
    fromName?: string | null;
    subject?: string | null;
    bodyText?: string | null;
    bodyHtml?: string | null; // фолбэк, когда plain-текста нет (HTML-only письма)
    attachments?: EmailAttachmentMeta[] | null;
    /**
     * Справка из CRM (см. lib/email/dossier.ts): проверенные кодом факты — есть ли в базе заказ
     * с указанным в письме номером, история клиента и адреса. Отдаём модели вместе с письмом,
     * чтобы она решала по фактам, а не по формулировкам («новый заказ 1005469» ≠ существующая сделка).
     */
    crmDossier?: string | null;
}

/**
 * Грубое извлечение текста из HTML для классификации (когда plain-части нет — HTML-only письма).
 * Не для отображения, только чтобы модель увидела суть письма. Режем стили/скрипты/теги,
 * раскрываем базовые сущности, схлопываем пробелы.
 */
export function stripHtml(html?: string | null): string {
    if (!html) return '';
    return html
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<head[\s\S]*?<\/head>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        // Сущности разбирает общий модуль: своим списком из шести штук мы
        // выкидывали кириллицу, записанную числом (`&#1047;`), и модель читала
        // письмо без слов (заказ 900475, 06.11.2026).
        .replace(/&[a-z]+;/gi, (whole) => {
            const decoded = decodeHtmlEntities(whole);
            return decoded === whole ? ' ' : decoded;
        })
        .replace(/&#x?[0-9a-f]+;/gi, (whole) => decodeHtmlEntities(whole))
        .replace(/[^\S\n]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Имена «документных» вложений (ТЗ/спецификации/счета и т.п.) — сильный сигнал о сути письма,
 * особенно когда тело пустое (запрос целиком в файле). Инлайн-картинки из подписи/тела
 * (image/*, встроенные png/jpg, message/rfc822) отбрасываем — это шум, а не вложенный документ.
 */
export function documentAttachmentNames(attachments?: EmailAttachmentMeta[] | null): string[] {
    if (!Array.isArray(attachments)) return [];
    const DOC_EXT = /\.(pdf|docx?|xlsx?|rtf|odt|ods|csv|txt|7z|zip|rar)$/i;
    const out: string[] = [];
    for (const a of attachments) {
        const name = (a?.filename || '').trim();
        const ct = (a?.contentType || '').toLowerCase();
        if (!name) continue;                       // безымянные части (вложенные письма) пропускаем
        if (ct.startsWith('image/')) continue;     // инлайн-картинки из подписи/тела
        if (ct === 'message/rfc822') continue;     // вложенное письмо целиком
        if (ct.startsWith('image/') && !DOC_EXT.test(name)) continue;
        if (!DOC_EXT.test(name) && !ct) continue;  // без расширения и типа — не считаем документом
        out.push(name);
    }
    return out;
}

/**
 * Извлекает реальный контакт клиента из структурированного тела письма (напр. уведомления
 * сайта-магазина webasyst: блоки «Email:», «Телефон:», «ПОЛУЧАТЕЛЬ»). Нужно, когда From = адрес
 * робота (noreply@webasyst.biz), а настоящий клиент — в теле. Возвращает то, что нашлось.
 */
export function extractLeadContact(body?: string | null): { email?: string; phone?: string; phones?: string[]; name?: string; company?: string } {
    const out: { email?: string; phone?: string; phones?: string[]; name?: string; company?: string } = {};
    if (!body) return out;

    // 1. Попробуем извлечь из пересылаемого сообщения (Fwd/Forwarded)
    // От: Митяшина Дарья Александровна <d.mitiashina@avp-group.org>
    // From: ...
    const forwardedM = body.match(/(?:От|From)\s*:\s*([^<\r\n]+?)\s*<([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})>/i);
    if (forwardedM) {
        out.name = forwardedM[1].trim();
        out.email = forwardedM[2].trim().toLowerCase();
    }

    // 2. Если email не найден в шапке пересылки, ищем e-mail по тексту
    if (!out.email) {
        // Поддержка "E - mail : email" и "e-mail: email"
        const emailM = body.match(/(?:e\s*-\s*mail|email|e-mail)\s*[:：]\s*([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);
        if (emailM) {
            out.email = emailM[1].toLowerCase();
        } else {
            // Фолбэк на старый regex
            const emailOldM = body.match(/e-?mail\s*[:：]\s*([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);
            if (emailOldM) out.email = emailOldM[1].toLowerCase();
        }
    }

    // 3. Извлечение телефона
    // Поддержка "тел. +7 ...", "тел: +7 ...", "тел +7 ...", "телефон +7 ...", "phone +7 ..."
    const phoneM = body.match(/(?:тел(?:ефон)?|phone)\s*[\.:：]?\s*(\+?\d[\d()\-\s]{5,}\d)/i);
    if (phoneM) {
        out.phone = phoneM[1].replace(/[()\-\s]/g, '');
    }

    /**
     * Телефон из подписи, где слова «тел» нет вовсе: «8(846)201-00-17».
     *
     * Клиент пишет сам и подписывается названием, именем и номером — так было в
     * письме ЭЛКО, и телефон терялся (разбор заказа 1039А, 02.10.2026).
     * Берём строку, которая почти целиком состоит из номера: иначе в телефон
     * попали бы ИНН, расчётный счёт и номера из текста письма.
     */
    if (!out.phone) {
        for (const line of body.split(/\r?\n/)) {
            const text = line.trim();
            if (!text || text.length > 40) continue;
            const match = text.match(/^\+?[78]?\s*\(?\d{3,4}\)?[\d\-\s]{6,12}$/);
            if (!match) continue;
            const digits = text.replace(/\D/g, '');
            // Российский номер — 10 цифр без кода страны или 11 с ним.
            if (digits.length === 10 || (digits.length === 11 && /^[78]/.test(digits))) {
                out.phone = digits.length === 11 ? `+7${digits.slice(1)}` : `+7${digits}`;
                break;
            }
        }
    }

    /**
     * Название компании из подписи: строка с организационно-правовой формой.
     * Нужна, чтобы завести карточку контрагента, а не безымянную заявку.
     */
    if (!out.company) {
        const companyM = body.match(/^\s*((?:ООО|ОАО|ЗАО|ПАО|НАО|АО|ИП)\s*[«"']?[^\r\n]{2,80})$/im);
        if (companyM) out.company = companyM[1].replace(/[«»"']/g, '').trim();
    }

    // 4. Извлечение имени получателя/плательщика (для форм с сайта)
    if (!out.name) {
        const nameM = body.match(/ПОЛУЧАТЕЛЬ\s*[\r\n]+\s*([^\r\n]{1,80})/i)
            || body.match(/ПЛАТЕЛЬЩИК\s*[\r\n]+\s*([^\r\n]{1,80})/i);
        if (nameM) out.name = nameM[1].trim();
    }

    // 5. Все номера письма — второй уходит в «доп. телефон» заказа.
    const phones = extractSignaturePhones(body);
    if (phones.length) out.phones = phones;

    return out;
}

/**
 * Все российские номера из письма клиента, без повторов, в виде +7XXXXXXXXXX.
 *
 * Зачем: клиент подписывается двумя номерами, а заказ хранил один. Со второго
 * он звонил — и пропущенный звонок считался «новым номером»: задача ушла
 * другому менеджеру, хотя клиент уже был в работе (заказ 900918 при живом
 * 900782, жалоба Матвеевой 14.12.2026).
 *
 * Номер берём только оформленный как номер: «+7…» или «8» с пробелом, скобкой
 * или дефисом — так ИНН, ОГРН и счета не попадают. Цитату ответа отрезаем:
 * там подпись нашего менеджера.
 */
export function extractSignaturePhones(body?: string | null): string[] {
    if (!body) return [];
    // Пересылку («От: …») не режем: в ней как раз письмо клиента.
    const quoteAt = body.search(/^(?:>|-{2,}\s*(?:Original Message|Исходное сообщение)|.*(?:пишет|wrote)\s*:\s*$)/im);
    const own = quoteAt > 0 ? body.slice(0, quoteAt) : body;
    // Код — российский (3xx, 4xx, 8xx, 9xx): «8(017)…» — Беларусь. 8-800 не берём:
    // с бесплатного номера клиент не звонит, звонок по нему заказ не найдёт.
    const re = /(?<!\d)(\+7|8)([\s(\-]{0,3})([349]\d\d|8[1-9]\d)([\s)\-]{0,3})(\d{3})([\s\-]?)(\d{2})([\s\-]?)(\d{2})(?!\d)/g;
    const out: string[] = [];
    for (const m of Array.from(own.matchAll(re))) {
        const separators = m[2] + m[4] + m[6] + m[8];
        // «+7» сам выдаёт номер; «8» без разделителей — это может быть ИНН или счёт.
        if (m[1] === '8' && !separators) continue;
        const phone = `+7${m[3]}${m[5]}${m[7]}${m[9]}`;
        if (!out.includes(phone)) out.push(phone);
    }
    return out;
}

/**
 * Признак «письмо относится к существующему заказу» → переписку пропускаем (AI не читаем).
 * Срабатывает на ЛЮБОЙ из двух признаков:
 *  1) латинский токен `Re` перед двоеточием (Re:, RE:, RE[2]:, "RE: RE:") — ответ в ветке;
 *     кириллическое «Ре…» (Реквизиты) и `Fwd`/`FW` без `Re` сюда НЕ относятся;
 *  2) служебный тег RetailCRM `[#N/NNNNN]` в теме — CRM сама вешает его на переписку по заказу,
 *     поэтому он = существующий заказ независимо от Re/FW (ловит FW-переписку).
 */
export function isReplyThread(subject?: string | null): boolean {
    if (!subject) return false;
    if (/\[#\d+\/\d+\]/.test(subject)) return true; // CRM-тег существующего заказа
    return /(^|\s)re(\s*\[\d+\])?\s*:/i.test(subject);
}

/**
 * В теме есть служебный тег RetailCRM `[#N/NNNNN]` — ОПРЕДЕЛЁННО переписка по существующему заказу
 * (CRM сама вешает его). В отличие от «Re:», тег не бывает у спама — надёжный признак.
 */
export function hasCrmOrderTag(subject?: string | null): boolean {
    return !!subject && /\[#\d+\/\d+\]/.test(subject);
}

/** Домен наших исходящих (из ящика секретаря). Нужен, чтобы опознать цитату нашего письма. */
export function ourOutboundDomain(): string | null {
    const addr = process.env.IMAP_USER || process.env.SMTP_USER || '';
    const dom = addr.split('@')[1]?.trim().toLowerCase();
    return dom || null;
}

// Хосты почтовых релеев, через которые уходят НАШИ письма по заказам (RetailCRM). Инфраструктура
// интеграции, а не бизнес-данные — держим списком здесь. Если письмо — ответ (In-Reply-To/References)
// на сообщение с такого хоста, значит клиент отвечает на наше письмо по существующему заказу.
const OUTBOUND_RELAY_HINTS = /@[^\s>]*(mlgnr\.com|rcrm-tech\.ru|retailcrm)/i;

/**
 * Признак «письмо — ОТВЕТ клиента на НАШЕ исходящее» (переписка по существующему заказу).
 * Холодный новый лид процитировать нас не может — поэтому это надёжный признак, что заявку плодить
 * не нужно, ДАЖЕ если ИИ уверенно видит «новую заявку». Два независимых сигнала:
 *   1) In-Reply-To / References указывают на наш почтовый релей или наш домен — заголовок-ответ;
 *   2) тело содержит строку-цитату нашего исходящего: «…@наш-домен пишет:», «<…@наш-домен>:»,
 *      «От/Кому: …@наш-домен» или цитату «> …@наш-домен».
 *
 * Инцидент 23.07.2026 (53987 «пока нет инфо» / 53986): голый «Re:» без тега [#N/N] и без номера
 * заказа в теме, confidence 0.9 — ни один прежний признак не срабатывал, а письмо цитировало наше
 * же follow-up-письмо («Ваш запрос актуален? КП во вложении»). Заводились дубли-заявки.
 */
export function repliesToOurOutbound(
    e: { inReplyTo?: string | null; refs?: string | string[] | null; bodyText?: string | null; bodyHtml?: string | null },
    ourDomain: string | null
): boolean {
    // 1) Заголовки треда (машинный, самый надёжный сигнал).
    const refs = Array.isArray(e.refs) ? e.refs.join(' ') : (e.refs || '');
    const headers = `${e.inReplyTo || ''} ${refs}`;
    if (headers.trim()) {
        if (OUTBOUND_RELAY_HINTS.test(headers)) return true;
        if (ourDomain && new RegExp(`@[^\\s>]*${ourDomain.replace(/\./g, '\\.')}`, 'i').test(headers)) return true;
    }
    // 2) Цитата нашего письма в теле.
    if (!ourDomain) return false;
    const body = (e.bodyText && e.bodyText.trim()) ? e.bodyText : stripHtml(e.bodyHtml);
    if (!body) return false;
    const d = ourDomain.replace(/\./g, '\\.');
    const quotePatterns = [
        new RegExp(String.raw`\S*@${d}\b[^\n]{0,40}(пишет|wrote)\s*:`, 'i'),   // "…, rop@zmktlt.ru пишет:"
        // ТОЛЬКО «От:/From:» — «Кому:/To: …@наш.домен» означает письмо, адресованное НАМ, и ловило
        // Fwd клиентом СВОЕГО первого обращения как переписку (инцидент 27.08.2026: «Fwd: стол для
        // измерения», заявка потеряна).
        new RegExp(String.raw`(^|\n)\s*(от|from)\s*:[^\n]*@${d}`, 'i'),          // От:/From: …@zmktlt.ru
        new RegExp(String.raw`(^|\n)\s*>[^\n]*@${d}`, 'i'),                     // цитата "> …@zmktlt.ru"
        new RegExp(String.raw`@${d}["'»<>\s]*:`, 'i'),                          // "<rop@zmktlt.ru>:"
    ];
    return quotePatterns.some((r) => r.test(body));
}

/**
 * Отправитель-робот (noreply/no-reply/donotreply) — тендерные площадки и авто-уведомления.
 * По решению владельца такие письма НЕ заводим как заявку (= спам), AI не вызываем.
 */
export function isNoReplySender(fromEmail?: string | null): boolean {
    if (!fromEmail) return false;
    const local = fromEmail.split('@')[0]?.toLowerCase() || '';
    return /no-?reply|donotreply|do-not-reply/.test(local);
}

/**
 * Отрезает цитату старой переписки: оставляет только текст, который отправитель написал В ЭТОМ письме.
 * Нужно, чтобы «Актуально» в ответ на нашу ветку не читалось как новый запрос — в цитате ниже лежат
 * старые запросы КП, и модель принимает их за содержание письма (проверено на живых письмах).
 * Режем по первому маркеру цитаты; если новый текст получился пустым — отдаём исходный (не теряем суть).
 */
export function stripQuotedReply(body?: string | null): string {
    const src = (body || '').trim();
    if (!src) return '';
    const markers = [
        /^\s*(From|От|От кого|Отправитель)\s*:\s.+$/im,
        /^\s*(Sent|Отправлено)\s*:\s.+$/im,
        /^\s*_{5,}\s*$/m,
        /^\s*-{2,}\s*(Исходное сообщение|Original Message|Пересылаемое сообщение)/im,
        /^\s*\d{1,2}\s+\S+\s+\d{4}.{0,40}(написал|wrote)\b.*$/im,
        /^\s*>/m,
    ];
    let cut = src.length;
    for (const re of markers) {
        const m = src.match(re);
        if (m?.index != null && m.index < cut) cut = m.index;
    }
    const head = src.slice(0, cut).trim();
    return head || src;
}

/**
 * Приглашение к участию в ЭЛЕКТРОННЫХ торгах: участие возможно только через электронную площадку
 * или портал закупок. Компания в таких торгах не участвует — заказ по ним заводить не надо.
 *
 * ВАЖНО, что признак НЕ ловит: внутренние тендеры и закупки заказчика, где ТКП/КП просят прислать
 * на e-mail («закупочная сессия», «запрос предложений», «данная закупка не является торгами»,
 * извещение и ТЗ во вложении) — в них компания участвует, это заявка. Поэтому требуем ОБА условия:
 * письмо про закупочную процедуру И явный признак площадки/портала.
 *
 * На одной модели не строим: gpt-4o-mini по слову «приглашение к участию» уводила в «не заявка»
 * и внутренние тендеры (проверено на письмах СИСЭнергострой и Дорогобуж/Акрон).
 */
export function isElectronicTenderInvite(input: {
    subject?: string | null;
    body?: string | null;
    fromEmail?: string | null;
    fromName?: string | null;
}): boolean {
    const subject = (input.subject || '').toLowerCase();
    const body = (input.body || '').toLowerCase();
    const from = `${input.fromEmail || ''} ${input.fromName || ''}`.toLowerCase();
    const text = `${subject}\n${body}`;

    const aboutProcedure = /(приглаша|приглашение|к участию|на участие|закупк|тендер|аукцион|конкурс|запрос предложений|запрос котировок|отбор\b|извещени|лот\b|процедур)/.test(text);
    if (!aboutProcedure) return false;

    // Признаки площадки/портала: участие вне почты.
    const platform = [
        /портал закупок/,
        /электронн\w* (торгов\w* )?площадк/,
        /\bэтп\b/,
        /торгов\w* площадк/,
        /личн\w* кабинет/,
        /(зарегистрироват|регистрац\w+|аккредитац\w+)[^.]{0,60}(площадк|портал|систем|сайт)/,
        /(подач\w+|подать|подайте|разместит\w*)[^.]{0,60}(на площадк|на портал|в личном кабинете|на сайте закупк|через (площадк|портал|систем))/,
        /(подтвердит\w*|подтверждени\w*) участия[^.]{0,60}(на площадк|на портал|в кабинете|нажав)/,
        /письмо (создано|сформировано) автоматически/,
        /(44|223)[-\s]?фз/,
        /\bеис\b|zakupki\.gov\.ru/,
        /roseltorg|sberbank-ast|rts-tender|b2b-center|etpgpb|tektorg|fabrikant|otc\.ru|zakupki\.mos\.ru/,
    ].some((re) => re.test(text) || re.test(from));
    if (!platform) return false;

    // Контр-признак: предложение просят прислать письмом — значит участие идёт по почте.
    const byEmail = /(на|по) электронн\w* (почтов\w* )?адрес|направит\w*[^.]{0,40}(на почту|письмом|на e-?mail)|(ткп|кп|предложени\w*)[^.]{0,60}(на e-?mail|на почту|на адрес[^.]{0,30}@)|@[a-z0-9.-]+\.[a-z]{2,}[^.]{0,40}(для|куда)? ?(подач|направлени)/.test(text);
    return !byEmail;
}

/**
 * Детерминированный гейт для признака «новый запрос на просчёт» (см. RouteVerdict.newInquiry).
 * Проверяет ТОЛЬКО новый текст письма (без цитаты): должен быть и запрос (цена/срок/КП/просчёт),
 * и конкретика (количество или габариты). Модель одна этот признак не тянет: на письме «Актуально»
 * с длинной цитатой gpt-4o-mini уверенно ставила new_inquiry=true (проверено на живых письмах),
 * а такой ложный сигнал завёл бы дубль заказа по идущей переписке.
 */
export function looksLikeNewInquiry(freshText?: string | null): boolean {
    const t = (freshText || '').toLowerCase();
    if (t.length < 40) return false;
    const asks = /(цен[ауые]|стоимост|прайс|срок|кп\b|коммерческ|просчит|просчёт|просчет|рассчит|расчёт|расчет|наличи|изготов|поставит|счёт|счет)/.test(t);
    const specifics = /(\d+\s*(шт|компл|ед\b|штук)|\d{3,4}\s*[xх*]\s*\d{2,4}|\d+\s*(мм|см|м2|кв\.?м|тонн|кг)\b)/.test(t);
    return asks && specifics;
}

const DEFAULT_SYSTEM_PROMPT = `Ты — Катерина, секретарь компании, торгующей металлоконструкциями/шкафами/стеллажами (B2B).
Твоя задача — определить ЕДИНСТВЕННЫЙ маршрут входящего письма по его СОДЕРЖАНИЮ и при наличии реквизитов извлечь данные компании (корпоративного клиента).

Верни ровно один код маршрута (route):

1) "new_request" — НОВАЯ ЗАЯВКА от клиента: запрос коммерческого предложения (КП), счёта, цены, наличия, расчёта, сроков изготовления/поставки; просьба прислать ФОТО, чертёж, характеристики, сертификат или паспорт КОНКРЕТНОГО изделия (названо изделие, размеры или модель — «пришлите фото шкафа для ЛВЖ 2000х2300х1400»): клиент выбирает НАШУ продукцию, менеджер ответит фото и предложит цену; ТЗ/спецификация на просчёт; приглашение к участию во внутреннем тендере/закупке заказчика, где предложение отправляется НАМ ПО ПОЧТЕ. Любое реальное намерение купить НАШУ продукцию / получить НАШЕ предложение. ИСКЛЮЧЕНИЕ: электронные торги (участие через ЭТП/портал) — см. п.6.

2) "accounting" — БУХГАЛТЕРИЯ: ТОЛЬКО вопрос по ДОКУМЕНТАМ и деньгам по УЖЕ ИДУЩЕЙ сделке — подтверждение оплаты, акты сверки, закрывающие документы (акты, накладные, УПД, счёт-фактуры), обмен реквизитами, ЭДО по документам, возврат денежных средств, дебиторка и кредиторка. ВАЖНО: просьба клиента ВЫСТАВИТЬ СЧЁТ на покупку продукции — это НЕ бухгалтерия, а "new_request" (клиент хочет купить). Бухгалтерия начинается там, где счёт уже выставлен.
   НИКОГДА не "accounting", если клиент спрашивает ЦЕНУ, СРОК ИЗГОТОВЛЕНИЯ, НАЛИЧИЕ, РАСЧЁТ или просит КП — это "new_request", даже если в теме есть «НДС 5%», «Коммерческое предложение», номер заказа или «Re:». Слова «НДС», «счёт», «оплата» в ТЕМЕ (тема часто наша же, из старой переписки) бухгалтерией письмо не делают — смотри, что клиент СПРАШИВАЕТ В ТЕЛЕ письма.
   ПОВТОРНАЯ ПОКУПКА — это тоже "new_request". Ссылка на ПРЕЖНИЙ заказ («на поставку по заказу 42519 от 17.12.2024», «как в прошлый раз», «повторить заказ») НЕ делает письмо бухгалтерией: если клиент просит выставить счёт на НОВУЮ поставку/отгрузку (новое количество, новый адрес доставки, новая карточка предприятия/реквизиты) — это НОВАЯ сделка → "new_request". "accounting" — только когда счёт по ЭТОЙ поставке УЖЕ выставлен и вопрос идёт про документы или оплату по нему.

3) "logistics" — ЛОГИСТИКА: доставка и отгрузка, сроки и статус доставки, самовывоз, адрес доставки, транспортная компания, габариты/вес/упаковка для перевозки, повреждение/недостача при доставке.

4) "legal" — ЮРИСТ: договоры и их согласование, претензии и рекламации с юридическими требованиями, суд/иски, штрафы/неустойки/пени, проверка контрагента, юридические запросы и официальные требования.

5) "procurement" — СНАБЖЕНИЕ: отправитель САМ ПРЕДЛАГАЕТ продать нам товар или услуги — прайсы, каталоги, рекламные рассылки поставщиков («в наличии», «акция», «новинка», «снижение цен»), предложения поставки и сотрудничества, предложения услуг (сертификация, обучение, логистика, реклама, IT, клининг). Отдел снабжения сам решает, что из этого ему полезно. Переписка по нашему собственному заказу (тег вида [#номер], «Re:», «уточнение по заказу») — это НЕ снабжение.

6) "not_request" — НЕ относится к работе: **приглашения к участию в ЭЛЕКТРОННЫХ торгах (участие через ЭТП/портал закупок) — компания в них НЕ участвует** (подробно ниже; внутренние тендеры заказчика с подачей КП по почте — это "new_request"); авто-уведомления (пропущенный звонок, голосовая почта, уведомления площадок и порталов); автоматические дайджесты закупок торговых площадок; отказ и «неактуально»; нерелевантные письма; рассылки, НЕ связанные с поставкой нам товаров или услуг (например, приглашения на мероприятия не по нашему профилю). ВАЖНО: рекламные рассылки ПОСТАВЩИКОВ, которые предлагают нам товары или услуги, — это "procurement", а не "not_request".

Правила выбора:
- Маршрут ровно один — выбери НАИБОЛЕЕ подходящий по сути письма.
- Если письмо одновременно про оплату и про новую покупку — приоритет у "new_request" (это новый клиент/сделка).
- Отправитель предлагает нам свой товар или услуги → "procurement" (это не клиентская заявка).
- Если сомневаешься между отделом и "not_request", и в письме есть реальный рабочий запрос — выбери отдел.
- ВАЖНО про вложения: суть письма часто только во вложении (ТЗ, спецификация, заявка), а тело пустое.
  Пустое тело САМО ПО СЕБЕ не означает "not_request". Учитывай тему и имена вложений: если в теме или в
  названии файла есть "заявка", "запрос", "ТЗ", "техническое задание", "спецификация", "КП", "просчёт",
  "смета", "стоимость", "прайс под наш заказ" и т.п. — это, как правило, "new_request" (или нужный отдел),
  а не "not_request". Не отбрасывай письмо только потому, что текста в теле нет.

СПРАВКА ИЗ CRM (если она есть в конце сообщения) — ЭТО ФАКТЫ, ОНИ СИЛЬНЕЕ СЛОВ ПИСЬМА:
- Номер из письма НЕ найден в CRM → сделки у нас нет. Значит это НЕ бухгалтерия и НЕ переписка по заказу; если в письме есть покупка нашей продукции (заказ с сайта-магазина, позиции, сумма, контакт клиента) — это "new_request".
- Номер НАЙДЕН в CRM → письмо действительно про существующую сделку; выбирай отдел по сути (документы и деньги → "accounting", доставка → "logistics", договор и претензия → "legal").
- Уведомление нашего интернет-магазина об оформленном заказе («Новый заказ N», состав, сумма, контакты покупателя), которого нет в CRM, — это НОВАЯ ЗАЯВКА клиента: "new_request".
- Клиент без заказов в CRM («новый контакт») — довод против трактовки «уже идущая сделка».

НОВЫЙ КОНТАКТ — НЕ ЗАЯВКА (жёсткое правило):
- "new_request" ставится ТОЛЬКО при ЯВНОМ запросе к нам: просят цену/КП/счёт/расчёт/сроки/наличие, просят фото/чертёж/характеристики КОНКРЕТНОГО изделия (с размерами или моделью), прислали ТЗ или спецификацию на просчёт, зовут в конкретную закупку/тендер. Запрос должен быть обращён К НАМ самим отправителем-клиентом: заголовок-вопрос в рассылке или статье («Как подобрать…?», кейс, обзор) — это не запрос, а контент → "not_request" или "procurement"; наши собственные служебные уведомления (Ловец Лидов, «клиент ждёт ответа», отчёты системы с нашего домена) — "not_request", даже если в них перечислены товары. Нет явного запроса — маршрут НЕ "new_request", даже если тема совпадает с нашей тематикой.
- То, что отправитель НОВЫЙ или незнакомый, НИКОГДА не является доводом ЗА заявку. Не повышай маршрут до "new_request" из-за «нового контакта», наличия реквизитов, подписи, карточки предприятия или обращения к адресату по имени-отчеству. Реквизиты извлекай, но маршрут от них не зависит.
- Информационные и контентные письма (рассылки, статьи, новости и обзоры отрасли, приглашения на вебинары и выставки, презентация компании и её услуг, «будем рады сотрудничеству» без конкретного запроса) — это "not_request", а если отправитель предлагает продать что-то НАМ — "procurement".

КАК ОТЛИЧИТЬ ЗАЯВКУ ОТ СНАБЖЕНИЯ — СМОТРИ, ЧТО ДЕЛАЕТ ОТПРАВИТЕЛЬ:
- ПРОСИТ У НАС (счёт, КП, цену, наличие, сроки, расчёт; «нужно», «требуется», «можете изготовить/поставить»; прислал ТЗ, спецификацию или карточку предприятия на просчёт) → "new_request". Запрос счёта НА ПОКУПКУ нашей продукции — это "new_request", а не бухгалтерия: бухгалтерия занимается документами по УЖЕ существующей сделке.
- ПРЕДЛАГАЕТ НАМ свой товар или услуги → "procurement". Сюда же письма, где отправитель ОПИСЫВАЕТ СВОЮ продукцию, условия и цены — «коммерческое предложение» от него, прайс, каталог, презентация предприятия, «готовы поставить вам», предложение сотрудничества. Слова «коммерческое предложение» в теме заявкой это не делают: важно, чьё предложение — наше просят или своё присылают.
- ПРИГЛАШЕНИЕ к участию в закупке, тендере, закупочной сессии, отборе или запросе предложений, где ТКП/КП просят прислать НАМ НА ПОЧТУ → "new_request". Это внутренний тендер заказчика: менеджер отвечает письмом, заявку заводим. Извещение, ТЗ, проект договора во вложении и слова «закупка», «лот», «отбор» этого не меняют.
- И ТОЛЬКО если участвовать можно ИСКЛЮЧИТЕЛЬНО через электронную площадку или портал закупок → "not_request": в электронных торгах компания не участвует. Признаки: нужна регистрация/аккредитация на площадке, подтверждение участия в личном кабинете, подача заявки на портале; письмо от портала закупок («Портал закупок …», «письмо создано автоматически, не отвечайте»); аукцион/конкурс на ЭТП, торги по 44-ФЗ/223-ФЗ, ЕИС; вместо позиций — ссылка на площадку. Если в письме есть позиции и адрес почты для ТКП — это заявка, а не электронные торги.
- НО: автоматические дайджесты и рассылки торговых площадок с ПЕРЕЧНЕМ закупок за дату («Закупки по вашей сфере деятельности за 07.07», «Позиции планов закупок», «ЦЗ за …») → "not_request": это подписка на ленту процедур, а не адресное приглашение. Услуги по сопровождению тендеров, предлагаемые нам, → "procurement".
- Должность отправителя и слова «снабжение», «закуп», «тендер» в адресе, подписи или теме значения НЕ имеют — смотри только на то, просят у нас или предлагают нам.

Верни СТРОГО JSON:
{
  "route": "new_request" | "accounting" | "logistics" | "legal" | "procurement" | "not_request",
  "confidence": число от 0 до 1,
  "reasoning": "краткое обоснование на русском (1 предложение)",
  "new_inquiry": true, // Суди ТОЛЬКО по блоку «НОВЫЙ ТЕКСТ ОТПРАВИТЕЛЯ» (если его нет — по телу письма): true, только если там КОНКРЕТНЫЙ новый запрос на просчёт — названо изделие и указано количество, габариты/характеристики или объект («подскажите цену и сроки на … — 20 шт», список позиций, ТЗ во вложении). false — если это уточнение по уже обсуждаемому (скидка, обрешётка, реквизиты, статус, «актуально», «неактуально», «когда ответ?»), вопрос по документам или письмо не от клиента. Запросы из ЦИТАТЫ старой переписки не считаются
  "order_number": "найденный в теме или тексте письма номер заказа (строка только из цифр, например: '53759'), если в теме/письме явно указан конкретный номер существующего заказа нашей компании; иначе null",
  "corporate_details": {
    "is_corporate": true, // true, если в письме/теме есть реквизиты компании (ИНН, КПП, ОГРН, р/счет, название компании вроде ООО, ИП, ЗАО, ОАО, АО) или запрос явно исходит от организации/бизнеса; иначе false
    "company_name": "Краткое название компании (например: ООО «Нейровет» или ИП Иванов)", // null, если нет
    "inn": "ИНН компании (строка только из цифр)", // null, если нет
    "kpp": "КПП компании (строка только из цифр)", // null, если нет
    "address": "Фактический или юридический адрес компании", // null, если нет
    "contact_name": "Имя контактного лица (ФИО или Имя из подписи/текста, например: Александр Тельнов)", // null, если нет
    "contact_phone": "Телефон контактного лица (только цифры)", // null, если нет
    "bank": "Название банка для реквизитов", // null, если нет
    "bik": "БИК банка для реквизитов (только цифры)", // null, если нет
    "bank_account": "Расчетный счет (р/с, только цифры)", // null, если нет
    "corr_account": "Корреспондентский счет (к/с, только цифры)" // null, если нет
  }
}`;

/**
 * Загружает системный промпт секретаря из ai_prompts (key=email_secretary_classifier).
 * При отсутствии/ошибке — встроенный дефолт. Так инструкция живёт там же, где у других агентов.
 */
/**
 * Обрезка текста для отправки в разбор — без разрубленных эмодзи.
 *
 * Обычный `slice` режет строку по UTF-16, и эмодзи на границе распадается на
 * половинку (непарный суррогат). Такое письмо OpenAI отбивает: «400 Invalid
 * body: failed to parse JSON value», воркер оставляет письмо на повтор — и оно
 * висит вечно. Поймано 05.10.2026 на рассылке с эмодзи в теле: два письма
 * семь часов крутились неразобранными и будили сторожа.
 */
export function cutForAi(text: string | null | undefined, limit: number): string {
    const source = String(text ?? '');
    // Режем по символам, а не по кодовым единицам: эмодзи остаётся целым.
    const cut = Array.from(source).slice(0, limit).join('');
    // Подчищаем одиночные суррогаты, если они были в самом тексте.
    return cut.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

export async function loadSecretaryPrompt(): Promise<string> {
    try {
        const { data } = await supabase
            .from('ai_prompts')
            .select('system_prompt, is_active')
            .eq('key', SECRETARY_PROMPT_KEY)
            .maybeSingle();
        if (data?.is_active && data.system_prompt) return data.system_prompt as string;
    } catch {
        /* graceful fallback */
    }
    return DEFAULT_SYSTEM_PROMPT;
}

const VALID_ROUTES: ReadonlyArray<EmailRoute> = ['new_request', 'accounting', 'logistics', 'legal', 'procurement', 'not_request'];

/**
 * Определяет маршрут письма (один из пяти). При ошибке/недоступности AI возвращает failed=true —
 * воркер НЕ финализирует такое письмо (оставляет на повтор), чтобы транзиентный сбой не «съел» заявку.
 */
export async function classifyRoute(
    email: EmailForClassification,
    systemPrompt: string = DEFAULT_SYSTEM_PROMPT
): Promise<RouteVerdict> {
    if (!isOpenAIConfigured()) {
        return { route: 'not_request', confidence: 0, reasoning: 'OpenAI не настроен', failed: true };
    }
    const openai = getOpenAIClient();
    // Тело для анализа: plain-текст, а если его нет (HTML-only письмо) — вытаскиваем из HTML.
    const rawBody = (email.bodyText && email.bodyText.trim()) ? email.bodyText : stripHtml(email.bodyHtml);
    const body = cutForAi((rawBody || '').replace(/\s+\n/g, '\n'), 4000);
    const docs = documentAttachmentNames(email.attachments);
    const attachmentsLine = docs.length
        ? `\nВложения (документы): ${docs.join('; ')}`
        : '';
    const dossierBlock = email.crmDossier && email.crmDossier.trim()
        ? `\n\n${email.crmDossier.trim()}`
        : '';
    // Новый текст отправителя (без цитаты) — отдельным блоком: по нему судим, есть ли НОВЫЙ запрос.
    const freshText = cutForAi(stripQuotedReply(rawBody), 2000);
    const freshBlock = freshText && freshText !== body
        ? `\n\nНОВЫЙ ТЕКСТ ОТПРАВИТЕЛЯ (без цитаты старой переписки) — только по нему суди, есть ли новый запрос:\n${freshText}`
        : '';
    const userContent = `От кого: ${email.fromName || ''} <${email.fromEmail || ''}>
Тема: ${email.subject || '(без темы)'}${attachmentsLine}

Тело письма:
${body || '(пусто — суть письма может быть во вложении и/или в теме)'}${freshBlock}${dossierBlock}`;

    try {
        const completion = await openai.chat.completions.create({
            model: MODELS.fast,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent },
            ],
            response_format: { type: 'json_object' },
            temperature: 0,
        });
        await recordAiUsage({ agentId: AiAgent.KATERINA, model: completion.model, usage: completion.usage, purpose: 'email_classify' });
        void recordOpenAiOk(); // вызов прошёл → снимаем алерт «исчерпан баланс OpenAI», если висел
        const raw = completion.choices[0].message.content;
        if (!raw) throw new Error('Empty response');
        const parsed = JSON.parse(raw);
        const modelRoute: EmailRoute = VALID_ROUTES.includes(parsed.route) ? parsed.route : 'not_request';
        const conf = Number(parsed.confidence);
        // Электронные торги моделью не решаются: она видит «приглашение к участию» и заводит заявку
        // (так завёлся зря заказ 54207, Портал закупок «Аквилон»). Гейт понижает маршрут только в
        // одну сторону — заявка → не заявка, и только когда участие идёт ЧЕРЕЗ ПЛОЩАДКУ. Внутренние
        // тендеры с подачей КП по почте гейт не трогает: их терять нельзя (заказы 54164, 54046).
        const electronicTender = modelRoute === 'new_request' && isElectronicTenderInvite({
            subject: email.subject,
            body: `${body}\n${docs.join(' ')}`,
            fromEmail: email.fromEmail,
            fromName: email.fromName,
        });
        const route: EmailRoute = electronicTender ? 'not_request' : modelRoute;
        return {
            route,
            confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
            reasoning: electronicTender
                ? `Электронные торги — участие через площадку, компания в них не участвует. Разбор модели: ${parsed.reasoning ?? ''}`
                : (parsed.reasoning ?? ''),
            orderNumber: parsed.order_number ? String(parsed.order_number).trim() : null,
            // Признак засчитываем, только если он подтверждён и моделью, и текстом письма без цитаты.
            newInquiry: !electronicTender && parsed.new_inquiry === true && looksLikeNewInquiry(freshText),
            corporateDetails: parsed.corporate_details ? {
                isCorporate: Boolean(parsed.corporate_details.is_corporate),
                companyName: parsed.corporate_details.company_name || null,
                inn: parsed.corporate_details.inn || null,
                kpp: parsed.corporate_details.kpp || null,
                address: parsed.corporate_details.address || null,
                contactName: parsed.corporate_details.contact_name || null,
                contactPhone: parsed.corporate_details.contact_phone || null,
                bank: parsed.corporate_details.bank || null,
                bik: parsed.corporate_details.bik || null,
                bankAccount: parsed.corporate_details.bank_account || null,
                corrAccount: parsed.corporate_details.corr_account || null,
            } : null,
        };
    } catch (e: any) {
        console.error('[classifyRoute] error:', e?.message || e);
        void recordOpenAiQuotaError(e); // если это исчерпанный баланс — поднимаем алерт для плашки
        return { route: 'not_request', confidence: 0, reasoning: 'Ошибка анализа', failed: true };
    }
}
