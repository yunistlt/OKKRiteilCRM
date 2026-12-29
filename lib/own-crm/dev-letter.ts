/**
 * Письмо клиенту развития — отправляет ИИ ОКК по заявке менеджера
 * (владелец 13.12.2026, 15.12.2026).
 *
 * Менеджер по развитию клиентов писем не отправляет: он только звонит. Клиент
 * просит «пришлите на почту» — менеджер пишет в карточке клиента заявку, что
 * прислать, и ИИ ОКК:
 *   1. берёт последний разговор менеджера с этим клиентом (звонок из карточки
 *      клиента — `client_call_bindings`, или из его заказа —
 *      `call_order_matches`) и его расшифровку;
 *   2. по заявке (разговор — подсказка) понимает, что прислать;
 *   3. находит эти товары на сайте zmktlt.ru и отправляет письмо со ссылками и
 *      ценами сайта — или, если просили сайт или каталог целиком, ссылку на
 *      сайт — на почту, вписанную в заявку, иначе на почту из карточки
 *      клиента, сразу, без согласования.
 *
 * Чего бот не шлёт (решения владельца 13.12.2026):
 *   - расчёт нестандартного изделия, чертёж, счёт, КП — это уже заявка,
 *     менеджер заводит новый заказ из карточки клиента;
 *   - на адрес, которого нет ни в заявке, ни в карточке клиента (адрес из
 *     расшифровки разговора бот сам не берёт).
 *
 * Адрес в тексте заявки — прямое указание менеджера, куда слать: письмо уходит
 * на него, а не на почту из карточки (владелец 21.12.2026, клиент 33649 —
 * просили sale@, ушло на личную почту из карточки).
 *
 * Своих расчётов и цен бот не придумывает: товары, ссылки и цены — только из
 * выдачи каталога сайта, модель лишь выбирает из найденного и пишет вступление.
 * Одно письмо на разговор: ключ отправки — номер звонка.
 *
 * Новой таблицы нет: письмо ложится в `client_email_sends`, как письмо из
 * карточки, и засчитывается в «Моём дне».
 */
import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { catalogSearch } from '@/lib/shtab/lvz';
import { enrichWithLivePrice } from '@/lib/webasyst';
import { managerSignature, withSignature } from '@/lib/templates/signature';
import { clientContacts } from './client-activity';
import { ClientLetterProblem, sendClientLetter } from '@/lib/client-contact';
import { writeClientHistory } from '@/lib/own-crm/client-history';
import { enqueueSystemJob } from '@/lib/system-jobs';
import { MODELS } from '@/lib/ai/models';

/** За сколько дней ищем разговор: письмо обещают в разговоре, шлют в тот же день. */
const TALK_DAYS = 3;
/** Столько после набора ждём сам звонок из Телфина: он приходит подкачкой, раз в две минуты. */
const CALL_WAIT_MINUTES = 15;
const MODEL = MODELS.fast;
const SITE_URL = 'https://zmktlt.ru/';
export const DEV_LETTER_REQUEST_MAX = 500;

export type DevLetterResult =
    | { ok: true; to: string; subject: string; items: number; duplicate: boolean }
    /** need_email — спросить почту в этом же окне; wait — разговор ещё не пришёл из Телфина. */
    | { ok: false; reason: string; code?: 'need_email' | 'wait'; callKey?: string };

export type DevLetterJob = {
    clientId: number;
    managerId: number;
    sentBy: string | null;
    request: string;
    callKey: string;
};

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/;

/**
 * Почта из окна заявки: сначала в карточку клиента, потом письмо. Правило «на
 * чужие адреса бот не пишет» остаётся — пишет он только на адрес из карточки.
 */
export async function saveClientEmail(clientId: number, email: string, actor: { name: string | null; role?: string | null }): Promise<string | null> {
    const value = email.trim();
    if (!EMAIL.test(value)) return 'Проверьте почту: нужен один адрес вида name@company.ru.';
    const { data: before, error: readError } = await supabase.from('clients').select('email').eq('id', clientId).maybeSingle();
    if (readError || !before) return 'Почта не сохранилась — попробуйте ещё раз.';
    const old = String((before as any).email ?? '').trim();
    if (old) return null; // Адрес уже есть — чужой работой не перетираем.
    const { error } = await supabase.from('clients')
        .update({ email: value, updated_at: new Date().toISOString() }).eq('id', clientId);
    if (error) return 'Почта не сохранилась — попробуйте ещё раз.';
    await writeClientHistory(clientId, [{ field: 'Почта', oldValue: null, newValue: value }], actor);
    return null;
}

/** Заявка принята, письмо уйдёт само, когда разговор придёт из Телфина. */
export async function queueDevLetter(job: DevLetterJob): Promise<void> {
    await enqueueSystemJob({
        jobType: 'dev_letter',
        payload: job,
        priority: 30,
        idempotencyKey: `dev_letter:${job.callKey}`,
        availableAt: new Date(Date.now() + 2 * 60_000).toISOString(),
        maxAttempts: 10,
    });
}

type Product = { name: string; url: string; price: number; priceSource: 'live' | 'cache' | 'none' };

const tail10 = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Звонки менеджера по заказам клиента: набрал из карточки заказа, а письмо
 * просит из карточки клиента. Такой звонок привязан к заказу, не к клиенту, —
 * без этого бот отвечал «сначала позвоните» (Ярослав, заказ 40615, 15.12.2026).
 */
async function orderTalks(clientId: number, managerId: number, since: string) {
    const [{ data: manager }, { data: orders }] = await Promise.all([
        supabase.from('managers').select('telphin_extension').eq('id', managerId).maybeSingle(),
        supabase.from('orders').select('order_id').eq('customer->>id', String(clientId)).is('crm_deleted_at', null).limit(500),
    ]);
    const extension = String((manager as any)?.telphin_extension ?? '').trim();
    const orderIds = ((orders ?? []) as any[]).map((o) => Number(o.order_id));
    if (!extension || !orderIds.length) return [];

    const { data: matches } = await supabase
        .from('call_order_matches')
        .select('telphin_call_id')
        .in('retailcrm_order_id', orderIds)
        .neq('match_type', 'ai_suggested')
        .gte('matched_at', since)
        .order('matched_at', { ascending: false })
        .limit(30);
    const ids = ((matches ?? []) as any[]).map((m) => String(m.telphin_call_id));
    if (!ids.length) return [];

    // Только свои разговоры: письмо уходит от имени этого менеджера.
    const { data: calls } = await supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, started_at, direction, from_number, to_number')
        .in('telphin_call_id', ids)
        .eq('manager_extension', extension)
        .gte('started_at', since);
    return ((calls ?? []) as any[]).map((c) => ({
        call_key: String(c.telphin_call_id).toUpperCase(),
        phone: String((c.direction === 'incoming' ? c.from_number : c.to_number) ?? '') || null,
        bound_at: String(c.started_at),
    }));
}

/** Последний разговор менеджера с клиентом — из карточки клиента или его заказа, с расшифровкой. */
export async function lastTalk(clientId: number, managerId: number) {
    const since = new Date(Date.now() - TALK_DAYS * 864e5).toISOString();
    const [{ data: bindings }, fromOrders] = await Promise.all([
        supabase
            .from('client_call_bindings')
            .select('call_key, phone, bound_at')
            .eq('client_id', clientId)
            .eq('manager_id', managerId)
            .gte('bound_at', since)
            .order('bound_at', { ascending: false })
            .limit(10),
        orderTalks(clientId, managerId, since),
    ]);
    const list = [
        ...((bindings ?? []) as Array<{ call_key: string; phone: string | null; bound_at: string }>),
        ...fromOrders,
    ].sort((a, b) => Date.parse(b.bound_at) - Date.parse(a.bound_at));
    if (!list.length) return { problem: 'Разговора с клиентом ОКК не видит. Говорили по другому номеру — добавьте его в «Позвонить», иначе сначала позвоните.' } as const;

    const { data: calls } = await supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, started_at, recording_url, transcript, cdr:raw_payload->cdr')
        .in('telphin_call_id', list.flatMap((b) => [b.call_key, b.call_key.toLowerCase()]));
    const byKey = new Map(((calls ?? []) as any[]).map((c) => [String(c.telphin_call_id).toUpperCase(), c]));

    // Самый свежий звонок, где был разговор.
    for (const b of list) {
        const call = byKey.get(b.call_key);
        if (!call) continue;
        const transcript = String(call.transcript ?? '').trim();
        if (transcript.length >= 40) return { callKey: b.call_key, phone: b.phone, transcript } as const;
        // Запись есть, расшифровки ещё нет: что прислать, сказано в заявке.
        if (call.recording_url) return { callKey: b.call_key, phone: b.phone, transcript: '' } as const;
    }

    // Только что говорили, а Телфин звонок или запись ещё не отдал — ждём, а не отказываем.
    const fresh = list[0];
    const cdr = byKey.get(fresh.call_key)?.cdr;
    const noResult = !Array.isArray(cdr) || cdr.some((leg: any) => Number(leg?.duration ?? 0) > 0);
    if (noResult && Date.now() - Date.parse(fresh.bound_at) < CALL_WAIT_MINUTES * 60_000) {
        return { problem: 'Разговор ещё не пришёл из телефонии.', waitFor: fresh.call_key } as const;
    }
    return { problem: 'За последние дни разговора с клиентом не было: дозвонитесь, потом оставляйте заявку на письмо.' } as const;
}

/** Адреса, вписанные менеджером в текст заявки: «пришлите на sale@company.ru». */
export function requestEmails(request: string): string[] {
    const found = request.match(/[^\s@,;:<>()"'«»]+@[^\s@,;:<>()"'«»]+\.[a-zа-яё]{2,}/gi) ?? [];
    const clean = found.map((e) => e.replace(/[.]+$/, '').toLowerCase()).filter((e) => EMAIL.test(e));
    return Array.from(new Set(clean)).slice(0, 5);
}

/** Куда слать: почта того, кому звонили, иначе почта компании. Только из карточки. */
async function recipient(clientId: number, phone: string | null): Promise<string | null> {
    const [{ data: client }, contacts] = await Promise.all([
        supabase.from('clients').select('email, contact_email').eq('id', clientId).maybeSingle(),
        clientContacts(clientId).catch(() => []),
    ]);
    const ok = (v: unknown) => (String(v ?? '').includes('@') ? String(v).trim() : null);
    const called = tail10(phone);
    if (called) {
        const person = (contacts as any[]).find((c) => (c.phones ?? []).some((p: string) => tail10(p) === called) && ok(c.email));
        if (person) return ok(person.email);
    }
    return ok((client as any)?.email)
        ?? ok((client as any)?.contact_email)
        ?? ((contacts as any[]).map((c) => ok(c.email)).find(Boolean) ?? null);
}

async function ask(system: string, user: string, maxTokens: number): Promise<any> {
    const completion = await getOpenAIClient().chat.completions.create({
        model: MODEL,
        temperature: 0,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    });
    await recordAiUsage({
        agentId: AiAgent.SALES_ANALYST,
        model: completion.model,
        usage: completion.usage,
        purpose: 'client_dev_letter',
    }).catch(() => null);
    try {
        return JSON.parse(completion.choices[0]?.message?.content ?? '{}');
    } catch {
        return {};
    }
}

const READ_REQUEST = [
    'Менеджер завода металлической мебели и оборудования (zmktlt.ru) поговорил с клиентом и оставил заявку: что прислать клиенту на почту.',
    'Определи, что прислать. Главное — заявка менеджера; расшифровка разговора, если она есть, только уточняет её.',
    'kind: "catalog" — клиент просит прислать информацию, ссылки или цены на конкретные товары, которые можно найти в каталоге сайта;',
    '"site" — нужна ссылка на сайт, общий каталог или информация о заводе, без конкретных товаров;',
    '"request" — просит расчёт нестандартного изделия, чертёж, счёт, коммерческое предложение с расчётом или договор — это заявка для менеджера отдела продаж;',
    '"none" — из заявки непонятно, что прислать.',
    'queries — до 3 коротких поисковых запросов по каталогу сайта (2–4 слова, например «шкаф для газовых баллонов»), только для kind="catalog".',
    'what — одной фразой по-русски, что просил клиент.',
    'Ответь JSON: {"kind": "...", "what": "...", "queries": ["..."]}.',
].join(' ');

const WRITE_LETTER = [
    'Ты пишешь письмо клиенту от имени менеджера завода после телефонного разговора.',
    'Тебе дают: что клиент просил и пронумерованный список найденных на сайте товаров.',
    'pick — номера товаров, которые подходят под просьбу клиента (не больше 6). Не подходит ничего — пустой список.',
    'subject — тема письма, коротко.',
    'text — 2–3 предложения вступления: спасибо за разговор, как договорились — направляем подборку. Без списка товаров, цен, ссылок и подписи — их добавят сами.',
    'Ничего не обещай: сроков, скидок, наличия, доставки.',
    'Ответь JSON: {"pick": [1, 2], "subject": "...", "text": "..."}.',
].join(' ');

export async function sendDevLetter(params: {
    clientId: number;
    managerId: number;
    sentBy: string | null;
    /** Заявка менеджера: что прислать клиенту. */
    request: string;
}): Promise<DevLetterResult> {
    const request = params.request.trim().slice(0, DEV_LETTER_REQUEST_MAX);
    if (request.length < 3) return { ok: false, reason: 'Напишите, что прислать клиенту.' };
    if (!isOpenAIConfigured()) return { ok: false, reason: 'ИИ ОКК сейчас не работает — письмо не отправлено.' };

    const talk = await lastTalk(params.clientId, params.managerId);
    if ('problem' in talk) {
        const waitFor = 'waitFor' in talk ? talk.waitFor : undefined;
        return { ok: false, reason: talk.problem ?? 'Разговора нет', ...(waitFor ? { code: 'wait' as const, callKey: waitFor } : {}) };
    }

    // Адрес из заявки важнее карточки: менеджер прямо сказал, куда слать.
    const asked = requestEmails(request);
    const to = asked.length ? asked.join(', ') : await recipient(params.clientId, talk.phone);
    if (!to) return { ok: false, code: 'need_email', reason: 'В карточке клиента нет почты. Впишите адрес здесь — он сохранится в карточке, и письмо уйдёт на него.' };

    const read = await ask(
        READ_REQUEST,
        `Заявка менеджера: ${request}\n\nРасшифровка разговора: ${talk.transcript.slice(0, 12000) || 'пока нет'}`,
        300,
    );
    const what = String(read.what ?? '').trim();
    if (read.kind === 'request') {
        return {
            ok: false,
            reason: `Клиент просит ${what || 'расчёт или документ'} — это делает менеджер клиента. Нажмите «+ Новый заказ» и напишите там потребность.`,
        };
    }

    const deliver = async (subject: string, body: string, items: number): Promise<DevLetterResult> => {
        try {
            const sent = await sendClientLetter({
                clientId: params.clientId,
                to,
                subject,
                html: withSignature(body, await managerSignature(params.managerId), true),
                sentBy: params.sentBy ? `ИИ ОКК по заявке: ${params.sentBy}` : 'ИИ ОКК по заявке',
                // Одно письмо на разговор; на другой адрес из заявки — ещё одно.
                clientKey: asked.length ? `dev-letter-${talk.callKey}-${asked.join(',')}` : `dev-letter-${talk.callKey}`,
            });
            return { ok: true, to, subject, items, duplicate: sent.duplicate };
        } catch (e: any) {
            return { ok: false, reason: e instanceof ClientLetterProblem ? e.message : 'Письмо не ушло — попробуйте ещё раз.' };
        }
    };

    if (read.kind === 'site') {
        return deliver(
            'Сайт завода — по нашему разговору',
            '<p>Здравствуйте! Спасибо за разговор. Как договорились, направляем ссылку на наш сайт — там каталог продукции с ценами:</p>'
                + `<p><a href="${SITE_URL}">zmktlt.ru</a></p>`
                + '<p>Если нужно подобрать изделие под вашу задачу — ответьте на это письмо.</p>',
            0,
        );
    }

    const queries = (Array.isArray(read.queries) ? read.queries : [])
        .map((q: unknown) => String(q ?? '').trim())
        .filter((q: string) => q.length >= 3)
        .slice(0, 3);
    if (read.kind !== 'catalog' || !queries.length) {
        return { ok: false, reason: 'Из заявки непонятно, что прислать. Напишите точнее: какие товары или ссылку на сайт.' };
    }

    // Товары — только из выдачи сайта.
    const seen = new Set<string>();
    const found: Product[] = [];
    for (const q of queries) {
        const res: any = await catalogSearch(q, 8).catch(() => null);
        if (!res || res.available === false || res.weakened) continue;
        const items = await enrichWithLivePrice(res.items || []).catch(() => []);
        for (const it of items as any[]) {
            const url = String(it.url ?? '');
            if (!url || seen.has(url) || it.active === false) continue;
            seen.add(url);
            found.push({ name: String(it.name ?? '').trim(), url, price: Number(it.price) || 0, priceSource: it.priceSource });
        }
    }
    if (!found.length) {
        return { ok: false, reason: `На сайте не нашлось то, что просил клиент (${what || queries.join(', ')}). Нажмите «+ Новый заказ» и напишите там потребность.` };
    }

    const list = found.slice(0, 20).map((p, i) => `${i + 1}. ${p.name}`).join('\n');
    const letter = await ask(WRITE_LETTER, `Клиент просил: ${what}\n\nНайдено на сайте:\n${list}`, 500);
    const picked = (Array.isArray(letter.pick) ? letter.pick : [])
        .map((n: unknown) => found[Number(n) - 1])
        .filter(Boolean)
        .slice(0, 6) as Product[];
    if (!picked.length) {
        return { ok: false, reason: `На сайте нет подходящего под просьбу клиента (${what}). Нажмите «+ Новый заказ» и напишите там потребность.` };
    }
    const subject = String(letter.subject ?? '').trim() || 'Подборка по нашему разговору';
    const intro = String(letter.text ?? '').trim() || 'Спасибо за разговор! Как договорились, направляем подборку.';

    const rows = picked.map((p) => {
        const price = p.priceSource !== 'none' && p.price > 0
            ? ` — ${p.price.toLocaleString('ru-RU')} ₽`
            : '';
        return `<li><a href="${escapeHtml(p.url)}">${escapeHtml(p.name)}</a>${price}</li>`;
    }).join('');
    const body = intro.split(/\n{2,}/).map((t) => `<p>${escapeHtml(t).replace(/\n/g, '<br>')}</p>`).join('')
        + `<ul>${rows}</ul><p>Цены — с сайта на сегодня. Если нужно другое исполнение или размер — ответьте на это письмо.</p>`;
    return deliver(subject, body, picked.length);
}
