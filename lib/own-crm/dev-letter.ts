/**
 * Письмо клиенту развития — отправляет бот, а не менеджер (владелец 13.12.2026).
 *
 * Менеджер по развитию клиентов писем не пишет: он звонит. Клиент в разговоре
 * просит «пришлите на почту» — менеджер нажимает в карточке клиента
 * «Отправить письмо», и бот:
 *   1. берёт последний разговор менеджера с этим клиентом (звонок из карточки
 *      клиента — `client_call_bindings`, или из его заказа —
 *      `call_order_matches`) и его расшифровку;
 *   2. понимает, что клиент просил прислать;
 *   3. находит эти товары на сайте zmktlt.ru и отправляет письмо со ссылками и
 *      ценами сайта на почту из карточки клиента — сразу, без согласования.
 *
 * Чего бот не шлёт (решения владельца 13.12.2026):
 *   - расчёт нестандартного изделия, чертёж, счёт, КП — это уже заявка,
 *     менеджер передаёт её в работу менеджеру ОП;
 *   - на адрес, которого нет в карточке клиента (продиктованный в разговоре
 *     адрес менеджер сначала вносит в карточку).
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

/** За сколько дней ищем разговор: письмо обещают в разговоре, шлют в тот же день. */
const TALK_DAYS = 3;
const MODEL = 'gpt-4o-mini';

export type DevLetterResult =
    | { ok: true; to: string; subject: string; items: number; duplicate: boolean }
    | { ok: false; reason: string };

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
    if (!list.length) return { problem: 'Сначала позвоните клиенту из его карточки или заказа: письмо бот пишет по разговору.' } as const;

    const { data: calls } = await supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, started_at, recording_url, transcript')
        .in('telphin_call_id', list.flatMap((b) => [b.call_key, b.call_key.toLowerCase()]));
    const byKey = new Map(((calls ?? []) as any[]).map((c) => [String(c.telphin_call_id).toUpperCase(), c]));

    // Самый свежий звонок, где был разговор.
    for (const b of list) {
        const call = byKey.get(b.call_key);
        if (!call) continue;
        const transcript = String(call.transcript ?? '').trim();
        if (transcript.length >= 40) return { callKey: b.call_key, phone: b.phone, transcript } as const;
        if (call.recording_url) {
            return { problem: 'Разговор ещё расшифровывается — нажмите через пару минут.' } as const;
        }
    }
    return { problem: 'За последние дни разговора с клиентом не было: дозвонитесь, потом отправляйте письмо.' } as const;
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

const READ_TALK = [
    'Ты читаешь расшифровку телефонного разговора менеджера завода металлической мебели и оборудования (zmktlt.ru) с клиентом.',
    'Определи, что клиент попросил прислать ему на почту.',
    'kind: "catalog" — клиент просит прислать информацию, ссылки или цены на товары, которые можно найти в каталоге сайта;',
    '"request" — просит расчёт нестандартного изделия, чертёж, счёт, коммерческое предложение с расчётом или договор — это заявка для менеджера отдела продаж;',
    '"none" — ничего прислать не просил.',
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
}): Promise<DevLetterResult> {
    if (!isOpenAIConfigured()) return { ok: false, reason: 'Бот сейчас не работает — письмо не отправлено.' };

    const talk = await lastTalk(params.clientId, params.managerId);
    if ('problem' in talk) return { ok: false, reason: talk.problem ?? 'Разговора нет' };

    const to = await recipient(params.clientId, talk.phone);
    if (!to) return { ok: false, reason: 'В карточке клиента нет почты. Внесите адрес в карточку и нажмите снова.' };

    const read = await ask(READ_TALK, talk.transcript.slice(0, 12000), 300);
    const what = String(read.what ?? '').trim();
    if (read.kind === 'request') {
        return {
            ok: false,
            reason: `Клиент просит ${what || 'расчёт или документ'} — это заявка. Заведите заказ и передайте в работу менеджеру ОП.`,
        };
    }
    const queries = (Array.isArray(read.queries) ? read.queries : [])
        .map((q: unknown) => String(q ?? '').trim())
        .filter((q: string) => q.length >= 3)
        .slice(0, 3);
    if (read.kind !== 'catalog' || !queries.length) {
        return { ok: false, reason: 'В разговоре клиент не просил ничего прислать на почту — письмо не отправлено.' };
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
        return { ok: false, reason: `На сайте не нашлось то, что просил клиент (${what || queries.join(', ')}). Это заявка — передайте её менеджеру ОП.` };
    }

    const list = found.slice(0, 20).map((p, i) => `${i + 1}. ${p.name}`).join('\n');
    const letter = await ask(WRITE_LETTER, `Клиент просил: ${what}\n\nНайдено на сайте:\n${list}`, 500);
    const picked = (Array.isArray(letter.pick) ? letter.pick : [])
        .map((n: unknown) => found[Number(n) - 1])
        .filter(Boolean)
        .slice(0, 6) as Product[];
    if (!picked.length) {
        return { ok: false, reason: `На сайте нет подходящего под просьбу клиента (${what}). Это заявка — передайте её менеджеру ОП.` };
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
    const html = withSignature(body, await managerSignature(params.managerId), true);

    try {
        const sent = await sendClientLetter({
            clientId: params.clientId,
            to,
            subject,
            html,
            sentBy: params.sentBy ? `Бот по разговору ${params.sentBy}` : 'Бот по разговору',
            clientKey: `dev-letter-${talk.callKey}`,
        });
        return { ok: true, to, subject, items: picked.length, duplicate: sent.duplicate };
    } catch (e: any) {
        return { ok: false, reason: e instanceof ClientLetterProblem ? e.message : 'Письмо не ушло — попробуйте ещё раз.' };
    }
}
