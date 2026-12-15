// ОТВЕТСТВЕННЫЙ: АННА (Бизнес-аналитик) — что Анна видит, когда пишет сводку по заказу.
//
// Проверка 13.12.2026 (10 случайных сводок против первоисточника) показала, что
// ошибки шли от входа, а не от модели:
//  - заказ брался из старой выгрузки RetailCRM (`order_metrics.full_order_context`),
//    а там пусто — модель не видела ни суммы, ни товаров и выдумывала бюджет
//    (заказ на 2 672 460 ₽ получил «бюджет 16 765»), а заказов, заведённых в
//    ОКК, у неё не было совсем;
//  - не видела комментарий менеджера — ленту последних событий по заказу;
//  - не знала наших сотрудников — в ЛПР попадали наши же менеджеры;
//  - звонки шли от старых к новым, до 78 штук, вместе с автоответчиками и
//    ложным текстом распознавания на тишине — свежий разговор терялся.
// Здесь всё это собрано из нашей базы (ОКК — система учёта с 09.10.2026).
import { supabase } from '@/utils/supabase';
import { callsOfOrder, collapseCalls } from '@/lib/calls-of-order';
import { fetchOrderEvents, formatEventValue } from '@/lib/order-events';
import { parseComment } from '@/lib/own-crm/comment-entries';
import { loadStatusNames } from '@/lib/own-crm/status-code';
import { loadClientRequisites } from '@/lib/own-crm/client-requisites';
import { formatIntRu } from '@/lib/format';
import { loadOrderThreads } from '@/lib/order-mail/load';
import { visibleBody, type MailMessage } from '@/lib/order-mail/thread';
import { isNoReplyAddress } from '@/lib/order-mail/recipients';

/** Сколько разговоров показываем: самые свежие, остальное — только счётом. */
const MAX_CALLS = 12;
/** Свежие разговоры целиком, старые — началом. */
const FRESH_CALL_CHARS = 6000;
const OLD_CALL_CHARS = 1500;
const MAX_COMMENT_ENTRIES = 25;
const MAX_EVENTS = 20;
/** Писем показываем столько же, сколько разговоров: свежие длиннее, старые — началом. */
const MAX_LETTERS = 12;
const FRESH_LETTER_CHARS = 2000;
const OLD_LETTER_CHARS = 600;
const MAX_DATE_MOVES = 10;

/**
 * Ложный текст распознавания: модель речи на тишине и музыке выдаёт строки из
 * субтитров, на которых её учили. В разговоре их не было.
 */
const STT_HALLUCINATIONS = [
    /Субтитры (?:сделал|создавал|подготовил|делал)[^.!?\n]*/gi,
    /Редактор субтитров[^.!?\n]*/gi,
    /DimaTorzok/gi,
    /Продолжение следует\.*/gi,
    /Спасибо за просмотр[^.!?\n]*/gi,
];

/** Фразы автоответчиков, голосовых меню и операторов связи. */
const IVR_PHRASE = new RegExp(
    [
        'наберите',
        'добавочн',
        'внутренний номер',
        'оставаясь на линии',
        'дождитесь ответа',
        'разговоры записываются',
        'разговор записывается',
        'переключаю на оператора',
        'перевод на оператор',
        'перевод вызова',
        'абонент',
        'номер занят',
        'автоответчик',
        'офисы сейчас закрыты',
        'перезвонить позднее',
        'перезвоните позднее',
        'нажмите',
        'не молчите',
        'вы позвонили',
        'добро пожаловать',
        'приветствует',
        'тоновом режиме',
        'тональном режиме',
        'ответа оператора',
        'прослушать меню',
        'соединения с',
        'ждите на линии',
        'смс-сообщени',
    ].join('|'),
    'i',
);

/** Убрать из расшифровки то, чего в разговоре не было. */
export function cleanTranscript(text: string | null | undefined): string {
    let out = String(text ?? '');
    for (const pattern of STT_HALLUCINATIONS) out = out.replace(pattern, ' ');
    return out.replace(/\s+/g, ' ').trim();
}

/**
 * Был ли в расшифровке живой разговор. Убираем фразы автоответчика и метки
 * говорящих — если осталось меньше пары реплик, это недозвон.
 */
export function isLiveConversation(cleaned: string): boolean {
    const sentences = cleaned
        .split(/(?<=[.!?…])\s+/)
        .map((s) => s.replace(/^(?:Менеджер|Клиент)\s*:\s*/i, '').trim())
        .filter((s) => s.length > 0 && !IVR_PHRASE.test(s));
    const meaningful = sentences.join(' ').replace(/(?:Менеджер|Клиент)\s*:/gi, ' ').replace(/\s+/g, ' ').trim();
    return meaningful.length >= 80;
}

function moscow(iso: string | null | undefined): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

/**
 * Только сделанное: «отправлено», «отправила», «отправляю». Неопределённая форма
 * («отправить КП») — это план, а не факт: по ней Анна писала «КП отправлено»,
 * хотя клиент его не получал (заказ 900749, разбор 15.12.2026).
 */
const SENT = '(?:отправлен[аоы]?|отправил[аи]?|отправляю|выслан[аоы]?|выслал[аи]?|высылаю)(?![а-яё])';
const INVOICED = '(?:выставлен[аоы]?|выставил[аи]?|выставляю)(?![а-яё])';
const GAP = '\\s+(?:[а-яё]+\\s+){0,2}?';
const DONE_STEPS: Array<{ name: string; pattern: RegExp }> = [
    { name: 'КП отправлено', pattern: new RegExp(`кп${GAP}${SENT}|${SENT}${GAP}кп(?![а-яё])`, 'i') },
    { name: 'счёт выставлен', pattern: new RegExp(`сч[её]т${GAP}(?:${INVOICED}|${SENT})|${INVOICED}${GAP}сч[её]т`, 'i') },
    { name: 'договор отправлен', pattern: new RegExp(`договор${GAP}${SENT}|${SENT}${GAP}договор`, 'i') },
];

/** Документ узнаём по имени приложенного файла: «КП №900455.pdf», «kp_muffle_….docx». */
const DOC_FILES: Array<{ name: string; pattern: RegExp }> = [
    { name: 'КП отправлено', pattern: /(?:^|[^а-яё])т?кп(?![а-яё])|(?:^|[^a-z])kp(?![a-z])|коммерческ/i },
    { name: 'счёт выставлен', pattern: /(?:^|[^а-яё])сч[её]т(?![а-яё])/i },
    { name: 'договор отправлен', pattern: /договор/i },
];

/** С этого дня ОКК читает папку «Отправленные»; раньше наших писем в базе почти нет. */
const SENT_MAIL_SINCE = '2026-10-05';

/** Настоящий документ, а не картинка подписи. */
const DOCUMENT_FILE = /\.(?:pdf|docx?|xlsx?|rtf)$/i;

/** Письмо несёт документ: он назван в имени файла или в тексте письма с вложенным файлом. */
function carries(m: MailMessage, pattern: RegExp): boolean {
    if (m.direction !== 'out' || !m.at) return false;
    if (m.attachments.some((a) => pattern.test(a.name))) return true;
    return (
        m.attachments.some((a) => DOCUMENT_FILE.test(a.name)) &&
        visibleBody(m).text.split('\n').some((row) => pattern.test(row) && /влож|прикреп|прилаг|высыла|направля|отправля/i.test(row))
    );
}

/**
 * Что отправлено клиенту. Факт — только наше письмо с самим файлом (владелец
 * 15.12.2026: «КП отправлено — значит, должно быть письмо с отправленным КП»).
 * Запись менеджера без такого письма — не факт, так и пишем.
 */
export function sentDocuments(
    entries: Array<{ at: string | null; text: string }>,
    messages: MailMessage[],
    orderCreatedAt?: string | null,
): string[] {
    const out: string[] = [];
    DOC_FILES.forEach((doc, i) => {
        const days = messages
            .filter((m) => carries(m, doc.pattern))
            .sort((a, b) => new Date(b.at as string).getTime() - new Date(a.at as string).getTime())
            .map((m) => moscow(m.at).slice(0, 10));
        if (days.length) {
            out.push(`${doc.name}: да, письмом с файлом ${Array.from(new Set(days)).slice(0, 3).join(', ')}`);
            return;
        }
        const noted = entries
            .filter((e) => DONE_STEPS[i].pattern.test(e.text))
            .map((e) => e.at?.slice(0, 10) ?? '');
        const ru = (days: string[]) => Array.from(new Set(days)).slice(0, 3).map((d) => d.split('-').reverse().join('.')).join(', ');
        const checkable = noted.filter((d) => d >= SENT_MAIL_SINCE);
        if (noted.length && !checkable.length) {
            out.push(`${doc.name}: по записи менеджера ${ru(noted.filter(Boolean)) || 'без даты'}; проверить письмом нельзя — отправленные письма хранятся с ${ru([SENT_MAIL_SINCE])}`);
        } else if (checkable.length) {
            out.push(`${doc.name}: НЕ подтверждено — менеджер записал это ${ru(checkable)}, но письма клиенту с файлом нет`);
        } else if (i === 0 && orderCreatedAt && String(orderCreatedAt).slice(0, 10) < SENT_MAIL_SINCE) {
            out.push(`${doc.name}: неизвестно — заказ старый, отправленные письма хранятся с ${ru([SENT_MAIL_SINCE])}; недоработкой это не считай`);
        } else if (i === 0) {
            out.push(`${doc.name}: нет ни письма клиенту с файлом КП, ни записи об отправке`);
        }
    });
    return out;
}

/** Дата записи комментария; у ручных записей без времени — только день. */
function commentDate(at: string | null): string {
    if (!at) return 'без даты';
    const full = moscow(`${at}+03:00`);
    return at.endsWith('T00:00:00') ? full.slice(0, 10) : full;
}

/** Дата следующего контакта; прошедшая — с пометкой, что контакт просрочен. */
function nextContact(value: unknown): string | null {
    if (!value) return null;
    const day = String(value).slice(0, 10);
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
    return day < today ? `${day} — дата уже прошла, контакт просрочен` : day;
}

/**
 * Переписка для Анны: свежие сверху, без цитат и писем роботов.
 *
 * До 15.12.2026 Анна писем не видела вовсе и писала «клиент не выходит на
 * связь», когда его ответ лежал в почте (разбор фокуса, заказы 54589, 900638).
 */
export function renderLetters(messages: MailMessage[]): { text: string; shown: number; total: number } {
    const letters = messages
        .filter((m) => m.at && !(m.direction === 'in' && isNoReplyAddress(m.from ?? '')))
        .sort((a, b) => new Date(b.at as string).getTime() - new Date(a.at as string).getTime());
    const shown = letters.slice(0, MAX_LETTERS);
    const text = shown
        .map((m, i) => {
            const who = m.direction === 'in' ? `ОТ КЛИЕНТА (${m.fromName || m.from || 'адрес неизвестен'})` : 'ОТ НАС клиенту';
            const body = visibleBody(m).text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
            const files = m.attachments.map((a) => a.name).filter(Boolean).slice(0, 6);
            return [
                `### ${i === 0 ? 'ПОСЛЕДНЕЕ ПИСЬМО' : `Письмо ${i + 1}`} — ${moscow(m.at)}, ${who}`,
                `Тема: ${m.subject || 'без темы'}`,
                files.length ? `Вложения: ${files.join(', ')}` : null,
                body ? clip(body, i < 3 ? FRESH_LETTER_CHARS : OLD_LETTER_CHARS) : '(текста в письме нет)',
            ]
                .filter(Boolean)
                .join('\n');
        })
        .join('\n\n');
    return { text: text || 'Писем по заказу нет.', shown: shown.length, total: letters.length };
}

/** Последним написал клиент, и после его письма ни ответа, ни разговора — день письма. */
export function unansweredLetter(messages: MailMessage[], lastTalkAt: string | null): string | null {
    const time = (iso: string) => new Date(iso).getTime();
    const last = messages
        .filter((m) => m.at && !(m.direction === 'in' && isNoReplyAddress(m.from ?? '')))
        .sort((a, b) => time(b.at as string) - time(a.at as string))[0];
    if (!last || last.direction !== 'in') return null;
    if (lastTalkAt && time(lastTalkAt) > time(last.at as string)) return null;
    return new Date(last.at as string).toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
}

function line(label: string, value: unknown): string | null {
    const text = value === null || value === undefined ? '' : String(value).trim();
    return text ? `- ${label}: ${text}` : null;
}

function clip(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)} …[обрезано]` : text;
}

export interface InsightInput {
    orderId: number;
    status: string;
    /** Текст для модели: факты заказа, комментарии, история, звонки. */
    userPrompt: string;
    /** Имена наших сотрудников — их нельзя записывать в ЛПР. */
    staffNames: string[];
    customerOrdersCount: number | null;
    /** Звонки: всего привязано / живых разговоров / показано модели. */
    callStats: { total: number; live: number; shown: number };
    lastLiveCallAt: string | null;
    /** День последнего письма клиента, если после него мы не писали и не говорили. */
    unansweredLetter: string | null;
}

/** Всё, что нужно Анне по заказу. null — заказа в нашей базе нет. */
export async function buildInsightInput(orderId: number): Promise<InsightInput | null> {
    const { data: order } = await supabase
        .from('orders')
        .select(
            [
                'order_id', 'number', 'status', 'created_at', 'totalsumm', 'items_text', 'customer_id',
                'customer_name', 'contragent_name', 'manager_id', 'fio', 'dolzhnost', 'lpr',
                'gorod_dostavki_menedzheram_op',
                'kogda_vam_nuzhno_chtoby_oborudovanie_uzhe_stoyalo', 'data_kontakta',
                'prichina_otmeny_text', 'srok_izgot:raw_payload->customFields->>srok_izgot', '"managerComment"', '"statusComment"', '"customerComment"',
            ].join(', '),
        )
        .eq('order_id', orderId)
        .maybeSingle();

    if (!order) return null;
    const o = order as any;

    const [statusNames, managersRes, callsRaw, events, requisites, ordersCountRes, mail] = await Promise.all([
        loadStatusNames(),
        supabase.from('managers').select('id, first_name, last_name'),
        callsOfOrder(orderId),
        fetchOrderEvents(orderId, { desc: true, limit: 200 }),
        o.customer_id ? loadClientRequisites(o.customer_id).catch(() => null) : Promise.resolve(null),
        o.customer_id
            ? supabase.from('orders').select('order_id', { count: 'exact', head: true }).eq('customer_id', o.customer_id)
            : Promise.resolve({ count: null } as any),
        // Та же переписка, что в карточке заказа. Почта не загрузилась — это
        // ошибка: сводка «писем нет» хуже, чем прежняя сводка.
        loadOrderThreads({ orderNumber: String(o.number ?? ''), orderId: Number(o.order_id), viewer: 'anna', limit: 20, strict: true }),
    ]);

    const managers = ((managersRes as any).data ?? []) as Array<{ id: number; first_name: string | null; last_name: string | null }>;
    const staffNames = managers
        .map((m) => [m.last_name, m.first_name].filter(Boolean).join(' ').trim())
        .filter(Boolean);
    const orderManager = managers.find((m) => String(m.id) === String(o.manager_id));
    const statusName = statusNames.get(String(o.status)) || String(o.status ?? '');

    // ── Факты заказа ─────────────────────────────────────────────────────────
    const facts = [
        line('Номер', o.number),
        line('Статус', statusName),
        line('Заведён', moscow(o.created_at)),
        line('Сумма заказа', o.totalsumm ? `${formatIntRu(o.totalsumm)} ₽` : null),
        line('Товары', o.items_text),
        line('Покупатель', o.contragent_name || o.customer_name),
        line('ИНН покупателя', (requisites as any)?.inn),
        line('Контактное лицо', o.fio || o.lpr),
        line('Должность контактного лица', o.dolzhnost),
        line('Город / место доставки', o.gorod_dostavki_menedzheram_op),
        line('Когда клиенту нужно оборудование', o.kogda_vam_nuzhno_chtoby_oborudovanie_uzhe_stoyalo),
        line('Следующий контакт назначен на (дату поставил менеджер, это не договорённость с клиентом)', nextContact(o.data_kontakta)),
        line('Срок изготовления, дней', o.srok_izgot),
        line('Причина отмены', o.prichina_otmeny_text),
        line('Менеджер заказа (наш сотрудник)', orderManager ? [orderManager.last_name, orderManager.first_name].filter(Boolean).join(' ') : null),
        line('Заказов у этого покупателя всего', (ordersCountRes as any)?.count ?? null),
        // Письмо или заявка, с которых начался заказ, — это прошлое. Без пометки
        // Анна выдавала их за свежую просьбу («клиент запросил ТКП 05.02»),
        // пропуская декабрьский разговор.
        line(
            `Первоначальная заявка клиента (пришла при создании заказа ${moscow(o.created_at).slice(0, 10)}, это СТАРОЕ)`,
            o.customerComment ? clip(String(o.customerComment), 1500) : null,
        ),
        line('Комментарий к статусу', o.statusComment),
    ].filter(Boolean);

    // ── Комментарий менеджера: лента, свежие сверху ──────────────────────────
    const comments = parseComment(o.managerComment, new Date(), o.created_at).slice(0, MAX_COMMENT_ENTRIES);
    // Что уже сделано по заказу — отдельной строкой: иначе Анна советовала
    // «выставить счёт, как просил клиент» по заявке, на которую КП отправляли трижды.
    const allLetters = mail.threads.flatMap((t) => t.messages);
    facts.push(...sentDocuments(comments, allLetters, o.created_at).map((x) => `- ${x}`));

    const commentText = comments.length
        ? comments.map((c) => `- ${commentDate(c.at)}: ${c.text}`).join('\n')
        : 'нет';

    // ── История заказа: смены статуса, свежие сверху. Записи комментария уже
    //    есть лентой выше — второй раз их не показываем.
    const history = events
        .filter((e: any) => String(e.field) === 'status')
        .sort((a: any, b: any) => String(b.occurredAt).localeCompare(String(a.occurredAt)))
        .slice(0, MAX_EVENTS)
        .map((e: any) => {
            const from = statusNames.get(String(formatEventValue(e.oldValue))) || formatEventValue(e.oldValue);
            const to = statusNames.get(String(formatEventValue(e.newValue))) || formatEventValue(e.newValue);
            return `- ${moscow(e.occurredAt)}: статус «${from}» → «${to}»`;
        });

    // ── Переносы даты контакта: видно, на какой день стоял звонок и сделан ли он.
    const dateMoves = events
        .filter((e: any) => String(e.field) === 'custom_data_kontakta')
        .sort((a: any, b: any) => String(b.occurredAt).localeCompare(String(a.occurredAt)))
        .slice(0, MAX_DATE_MOVES)
        .map((e: any) => `- ${moscow(e.occurredAt)}: с «${formatEventValue(e.oldValue) || 'не стояла'}» на «${formatEventValue(e.newValue) || 'снята'}»`);

    const letters = renderLetters(allLetters);

    // ── Звонки: только живые разговоры, свежие сверху ────────────────────────
    const calls = collapseCalls(callsRaw);
    const ids = calls.map((c) => c.telphinCallId).filter(Boolean) as string[];
    const transcripts = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
        const { data } = await supabase
            .from('raw_telphin_calls')
            .select('telphin_call_id, transcript')
            .in('telphin_call_id', ids.slice(i, i + 100));
        for (const row of (data ?? []) as any[]) {
            if (row.transcript) transcripts.set(String(row.telphin_call_id), String(row.transcript));
        }
    }

    const live = calls
        .map((c) => ({ call: c, text: cleanTranscript(c.telphinCallId ? transcripts.get(c.telphinCallId) : '') }))
        .filter(({ text }) => text && isLiveConversation(text))
        .sort((a, b) => b.call.startedAt.localeCompare(a.call.startedAt));

    const shown = live.slice(0, MAX_CALLS);
    const callText = shown.length
        ? shown
              .map(({ call, text }, i) => {
                  const head = i === 0 ? 'ПОСЛЕДНИЙ РАЗГОВОР' : `Разговор ${i + 1}`;
                  const dir = call.direction === 'incoming' ? 'входящий' : 'исходящий';
                  const limit = i < 2 ? FRESH_CALL_CHARS : OLD_CALL_CHARS;
                  return `### ${head} — ${moscow(call.startedAt)}, ${dir}, ${call.durationSec} с\n${clip(text, limit)}`;
              })
              .join('\n\n')
        : 'Живых разговоров по заказу нет.';

    const skippedOld = live.length - shown.length;
    facts.push(`- Последний живой разговор с клиентом: ${live[0] ? moscow(live[0].call.startedAt) : 'не было ни одного'}`);
    if (live[0]) {
        const after = calls.filter((c) => c.startedAt > live[0].call.startedAt).length;
        facts.push(`- Звонков после последнего живого разговора (недозвоны и автоответчики): ${after}`);
    }

    const userPrompt = [
        `Сегодня: ${moscow(new Date().toISOString()).slice(0, 10)}`,
        '',
        '## ЗАКАЗ',
        facts.join('\n'),
        '',
        '## КОММЕНТАРИЙ МЕНЕДЖЕРА (лента, самые свежие записи сверху)',
        commentText,
        '',
        '## СМЕНЫ СТАТУСА (свежие сверху)',
        history.length ? history.join('\n') : 'нет',
        '',
        '## ПЕРЕНОСЫ ДАТЫ СЛЕДУЮЩЕГО КОНТАКТА (свежие сверху)',
        dateMoves.length ? dateMoves.join('\n') : 'нет',
        '',
        `## РАЗГОВОРЫ С КЛИЕНТОМ (свежие сверху; привязано звонков ${calls.length}, живых разговоров ${live.length}${skippedOld > 0 ? `, ещё ${skippedOld} старых не показаны` : ''})`,
        'Метки «Менеджер:» и «Клиент:» ставит распознавание речи и часто путает — кто говорит, определяй по смыслу.',
        callText,
        '',
        `## ПЕРЕПИСКА С КЛИЕНТОМ (свежие сверху; всего писем ${letters.total}, показано ${letters.shown})`,
        letters.text,
    ].join('\n');

    return {
        orderId,
        status: String(o.status ?? ''),
        userPrompt,
        staffNames,
        customerOrdersCount: (ordersCountRes as any)?.count ?? null,
        callStats: { total: calls.length, live: live.length, shown: shown.length },
        lastLiveCallAt: live[0]?.call.startedAt ?? null,
        unansweredLetter: unansweredLetter(allLetters, live[0]?.call.startedAt ?? null),
    };
}
