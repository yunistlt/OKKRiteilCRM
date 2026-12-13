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

/** Сколько разговоров показываем: самые свежие, остальное — только счётом. */
const MAX_CALLS = 12;
/** Свежие разговоры целиком, старые — началом. */
const FRESH_CALL_CHARS = 6000;
const OLD_CALL_CHARS = 1500;
const MAX_COMMENT_ENTRIES = 25;
const MAX_EVENTS = 20;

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

const DONE_STEPS: Array<{ name: string; pattern: RegExp }> = [
    { name: 'КП отправлено', pattern: /кп\s+(?:еще раз\s+|ещё раз\s+)?отправ|отправ[а-я]*\s+(?:[а-я]+\s+)?кп/i },
    { name: 'счёт выставлен', pattern: /сч[её]т\s+(?:выставл|отправл)|выставил[аи]?\s+сч[её]т/i },
    { name: 'договор отправлен', pattern: /договор\s+отправл|отправил[аи]?\s+договор/i },
];

/** Сделанные шаги с датами записей, где они упомянуты (свежие первыми). */
export function alreadyDone(entries: Array<{ at: string | null; text: string }>): string | null {
    const parts: string[] = [];
    for (const step of DONE_STEPS) {
        const dates = entries
            .filter((e) => step.pattern.test(e.text))
            .map((e) => (e.at ? commentDate(e.at).slice(0, 10) : 'без даты'));
        if (dates.length) parts.push(`${step.name} (${Array.from(new Set(dates)).slice(0, 3).join(', ')})`);
    }
    return parts.length ? parts.join('; ') : null;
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
                'prichina_otmeny_text', '"managerComment"', '"statusComment"', '"customerComment"',
            ].join(', '),
        )
        .eq('order_id', orderId)
        .maybeSingle();

    if (!order) return null;
    const o = order as any;

    const [statusNames, managersRes, callsRaw, events, requisites, ordersCountRes] = await Promise.all([
        loadStatusNames(),
        supabase.from('managers').select('id, first_name, last_name'),
        callsOfOrder(orderId),
        fetchOrderEvents(orderId, { desc: true, limit: 200 }),
        o.customer_id ? loadClientRequisites(o.customer_id).catch(() => null) : Promise.resolve(null),
        o.customer_id
            ? supabase.from('orders').select('order_id', { count: 'exact', head: true }).eq('customer_id', o.customer_id)
            : Promise.resolve({ count: null } as any),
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
        line('Следующий контакт назначен на', nextContact(o.data_kontakta)),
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
    const doneSteps = alreadyDone(comments);
    if (doneSteps) facts.push(`- Уже сделано (по комментарию менеджера): ${doneSteps}`);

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
        `## РАЗГОВОРЫ С КЛИЕНТОМ (свежие сверху; привязано звонков ${calls.length}, живых разговоров ${live.length}${skippedOld > 0 ? `, ещё ${skippedOld} старых не показаны` : ''})`,
        'Метки «Менеджер:» и «Клиент:» ставит распознавание речи и часто путает — кто говорит, определяй по смыслу.',
        callText,
    ].join('\n');

    return {
        orderId,
        status: String(o.status ?? ''),
        userPrompt,
        staffNames,
        customerOrdersCount: (ordersCountRes as any)?.count ?? null,
        callStats: { total: calls.length, live: live.length, shown: shown.length },
        lastLiveCallAt: live[0]?.call.startedAt ?? null,
    };
}
