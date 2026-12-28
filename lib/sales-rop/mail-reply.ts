/**
 * Готовый ответ клиенту в задаче «письмо без ответа» (решение владельца 13.12.2026).
 *
 * Клиент отвечает на наше «актуально?» словами «ещё в работе», а план требует
 * ответить письмом (решение 11.12.2026 по заказу 53121: комментарий ответом не
 * считается). Писать каждый раз «спасибо, вернёмся 23 декабря» — трата времени
 * менеджера, поэтому текст готовит ОКК.
 *
 * ОКК письмо НЕ отправляет: показывает письмо клиента, пояснение и черновик,
 * отправляет менеджер кнопкой (закон помощника: письмо наружу не отменить, а
 * модель ошибается). Если клиент о чём-то спрашивает, черновика нет — отвечать
 * по существу должен человек.
 *
 * Модель зовётся один раз на письмо клиента, результат лежит в sales_mail_reply.
 */
import { htmlToPlainText } from '@/lib/email/html-text';
import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { stripOrderThreadTag } from '@/lib/email-subject';
import { isNoReplySender } from '@/lib/email/classify';
import { senderSignature, withSignature } from '@/lib/templates/signature';
import { MODELS } from '@/lib/ai/models';

export type MailReply = {
    letter: {
        id: string;
        from: string;
        fromName: string | null;
        subject: string;
        receivedAt: string;
        /** Текст клиента без процитированной переписки. */
        text: string;
    };
    to: string;
    /** Тема без тега заказа: тег ставит сервер при отправке. */
    subjectText: string;
    /** Нужен ответ по существу — черновика нет, отвечает менеджер. */
    needsAnswer: boolean;
    why: string | null;
    /** Черновик с подписью того, кто пишет. Пусто, если ответ по существу. */
    body: string;
    contactDate: string | null;
};

/**
 * Где в письме кончается текст клиента и начинается цитата нашего письма.
 * Почтовые программы пишут её по-разному; берём самое раннее совпадение.
 */
const QUOTE_MARKERS = [
    /^\s*From:\s/im,
    /^\s*От:\s/im,
    /^\s*-{2,}\s*Original Message/im,
    /^\s*-{2,}\s*Исходное сообщение/im,
    /^\s*>/m,
    /^.{0,80}(wrote|написал[а]?)\s*:\s*$/im,
];

export function clientPart(body: string): string {
    const text = String(body || '').replace(/\r/g, '');
    let cut = text.length;
    for (const re of QUOTE_MARKERS) {
        const m = re.exec(text);
        if (m && m.index < cut) cut = m.index;
    }
    return text.slice(0, cut).replace(/\n{3,}/g, '\n\n').trim();
}

function ruDate(iso: string): string {
    const [y, m, d] = iso.split('-');
    return `${d}.${m}.${y}`;
}

type Letter = {
    id: string;
    from_email: string | null;
    from_name: string | null;
    subject: string | null;
    received_at: string;
    body_text: string | null;
    body_html: string | null;
};

/** Текст письма. Каждое пятое приходит одной вёрсткой, без текстовой части. */
const letterText = (l: Letter): string => String(l.body_text ?? '').trim() || htmlToPlainText(l.body_html);

/** Последнее письмо живого клиента по заказу. */
async function lastClientLetter(orderNumber: string): Promise<Letter | null> {
    const { data } = await supabase
        .from('incoming_emails')
        .select('id, from_email, from_name, subject, received_at, body_text, body_html')
        .eq('created_crm_order_number', orderNumber)
        .order('received_at', { ascending: false })
        .limit(10);
    return ((data ?? []) as Letter[]).find((l) => !isNoReplySender(l.from_email)) ?? null;
}

async function decide(params: {
    orderNumber: string;
    letter: Letter;
    statusName: string | null;
    contactDate: string | null;
}): Promise<{ needsAnswer: boolean; why: string | null; reply: string } | null> {
    const { data: cached } = await supabase
        .from('sales_mail_reply')
        .select('needs_answer, why, reply')
        .eq('letter_id', params.letter.id)
        .maybeSingle();
    if (cached) {
        return { needsAnswer: Boolean(cached.needs_answer), why: cached.why ?? null, reply: cached.reply ?? '' };
    }

    if (!isOpenAIConfigured()) return null;
    const { data: prompt } = await supabase
        .from('ai_prompts')
        .select('system_prompt, model, temperature, max_tokens')
        .eq('key', 'sales_mail_reply')
        .eq('is_active', true)
        .maybeSingle();
    if (!prompt) return null;

    // Что мы писали до этого — чтобы модель видела, на что клиент отвечает.
    const { data: sent } = await supabase
        .from('order_email_sends')
        .select('subject, created_at')
        .eq('order_number', params.orderNumber)
        .lt('created_at', params.letter.received_at)
        .order('created_at', { ascending: false })
        .limit(3);

    const brief = [
        `Заказ №${params.orderNumber}, статус: ${params.statusName ?? 'неизвестен'}.`,
        params.contactDate
            ? `Дата следующего контакта, которую поставил менеджер: ${ruDate(params.contactDate)}.`
            : 'Дата следующего контакта не назначена.',
        (sent ?? []).length
            ? `Наши письма до этого: ${(sent as any[]).map((s) => `${String(s.created_at).slice(0, 10)} «${stripOrderThreadTag(s.subject ?? '')}»`).join('; ')}.`
            : 'Наших писем до этого не было.',
        `Письмо клиента (${params.letter.from_name || params.letter.from_email}, ${params.letter.received_at.slice(0, 10)}), тема «${stripOrderThreadTag(params.letter.subject ?? '')}»:`,
        clientPart(letterText(params.letter)).slice(0, 3000) || '(текст пустой)',
    ].join('\n');

    try {
        const completion = await getOpenAIClient().chat.completions.create({
            model: prompt.model || MODELS.fast,
            temperature: Number(prompt.temperature ?? 0.2),
            max_tokens: Number(prompt.max_tokens ?? 500),
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: prompt.system_prompt },
                { role: 'user', content: brief },
            ],
        });
        await recordAiUsage({
            agentId: AiAgent.SALES_ANALYST,
            model: completion.model,
            usage: completion.usage,
            purpose: 'sales_mail_reply',
        }).catch(() => null);

        const parsed = JSON.parse(completion.choices[0]?.message?.content || '{}');
        const reply = String(parsed.reply ?? '').trim();
        // Ответа по существу или пустого текста — черновика нет.
        const needsAnswer = parsed.needs_answer === true || !reply;
        const result = { needsAnswer, why: String(parsed.why ?? '').trim() || null, reply: needsAnswer ? '' : reply };

        await supabase.from('sales_mail_reply').upsert({
            letter_id: params.letter.id,
            order_number: params.orderNumber,
            needs_answer: result.needsAnswer,
            why: result.why,
            reply: result.reply,
            model: completion.model,
        });
        return result;
    } catch {
        return null;
    }
}

export async function buildMailReply(
    orderNumber: string,
    sessionManagerId: number | null,
): Promise<MailReply | null> {
    const letter = await lastClientLetter(orderNumber);
    if (!letter?.from_email) return null;

    const { data: order } = await supabase
        .from('orders')
        .select('status, manager_id, raw_payload')
        .eq('number', orderNumber)
        .maybeSingle();
    const raw = ((order as any)?.raw_payload ?? {}) as any;
    const contactRaw = String(raw?.customFields?.data_kontakta ?? '').slice(0, 10);
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
    // Дата в прошлом клиенту ничего не говорит — не обещаем вернуться «вчера».
    const contactDate = /^\d{4}-\d{2}-\d{2}$/.test(contactRaw) && contactRaw > today ? contactRaw : null;

    let statusName: string | null = null;
    if ((order as any)?.status) {
        const { data: st } = await supabase
            .from('crm_statuses')
            .select('name')
            .or(`code.eq.${(order as any).status},external_code.eq.${(order as any).status}`)
            .limit(1)
            .maybeSingle();
        statusName = (st as any)?.name ?? null;
    }

    const decided = await decide({ orderNumber, letter, statusName, contactDate });
    const signature = await senderSignature(sessionManagerId, (order as any)?.manager_id ?? null);
    const human = stripOrderThreadTag(letter.subject ?? '');

    return {
        letter: {
            id: letter.id,
            from: letter.from_email,
            fromName: letter.from_name,
            subject: letter.subject ?? '',
            receivedAt: letter.received_at,
            text: clientPart(letterText(letter)),
        },
        to: letter.from_email,
        subjectText: human ? `Re: ${human}` : `По заказу №${orderNumber}`,
        needsAnswer: decided ? decided.needsAnswer : true,
        why: decided ? decided.why : 'ОКК не смогло подготовить ответ — напишите клиенту сами.',
        body: decided && !decided.needsAnswer ? withSignature(decided.reply, signature, false) : '',
        contactDate,
    };
}
