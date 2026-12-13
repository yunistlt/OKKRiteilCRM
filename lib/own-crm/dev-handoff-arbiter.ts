/**
 * ИИ-РОП — арбитр спорных отклонений переданных заявок (решение владельца
 * 13.12.2026: «спорные отклонения разбирает ИИ-РОП, итог виден владельцу»).
 *
 * Вопрос один: назвал ли клиент конкретную потребность (товар или категорию)
 * и заполнен ли ею заказ. Основание — потребность, состав заказа, причина
 * отклонения, возражение и расшифровки разговоров с этим номером за неделю до
 * передачи. Нет OpenAI — заявка остаётся «на разборе», решит владелец/РОП
 * руками (decideHandoff c ролью admin/rop невозможен после отклонения, поэтому
 * есть settleDispute).
 */
import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { handoffForOrder, type Handoff } from './dev-handoff';

const SYSTEM = [
    'Ты — арбитр отдела продаж завода металлической мебели и оборудования.',
    'Менеджер по развитию клиентов разбудил старого клиента и передал заявку менеджеру отдела продаж.',
    'Заявка засчитывается, только если клиент назвал КОНКРЕТНУЮ потребность — товар или товарную категорию,',
    'и заказ заполнен этой продукцией. «Что-нибудь надо», «пришлите каталог», «подумаем» — не потребность.',
    'Менеджер ОП отклонил заявку как пустую, менеджер развития возразил. Реши по фактам, а не по тону.',
    'Ответь JSON: {"verdict": "accepted" | "rejected", "reason": "одно-два предложения по-русски, с опорой на факты"}.',
].join(' ');

function tail7(phone: unknown): string {
    return String(phone ?? '').replace(/\D/g, '').slice(-7);
}

async function brief(h: Handoff): Promise<string> {
    const { data: order } = await supabase
        .from('orders')
        .select('number, phone, items:raw_payload->items')
        .eq('order_id', h.orderId)
        .maybeSingle();
    const items = (((order as any)?.items ?? []) as any[])
        .map((i) => `${i.productName ?? i.offer?.name ?? 'позиция'} × ${i.quantity ?? 1}`)
        .join('; ');

    let talks = '';
    const t7 = tail7((order as any)?.phone);
    if (t7.length === 7) {
        const since = new Date(new Date(h.createdAt).getTime() - 7 * 864e5).toISOString();
        const { data: calls } = await supabase
            .from('raw_telphin_calls')
            .select('started_at, direction, transcript, from_number_normalized, to_number_normalized')
            .gte('started_at', since)
            .lte('started_at', h.createdAt)
            .or(`from_number_normalized.like.%${t7},to_number_normalized.like.%${t7}`)
            .not('transcript', 'is', null)
            .order('started_at', { ascending: false })
            .limit(3);
        talks = ((calls ?? []) as any[])
            .map((c) => `[${String(c.started_at).slice(0, 16)}] ${String(c.transcript).slice(0, 2500)}`)
            .join('\n\n');
    }

    return [
        `Потребность со слов менеджера развития: ${h.need ?? '—'}`,
        `Состав заказа №${h.orderNumber ?? h.orderId}: ${items || 'пусто'}`,
        `Причина отклонения менеджером ОП: ${h.rejectReason ?? '—'}`,
        `Возражение менеджера развития: ${h.disputeNote ?? '—'}`,
        talks ? `Расшифровки разговоров с клиентом:\n${talks}` : 'Расшифровок разговоров нет.',
    ].join('\n');
}

export async function arbitrateHandoff(orderId: number): Promise<Handoff | null> {
    const h = await handoffForOrder(orderId);
    if (!h || h.state !== 'disputed' || !isOpenAIConfigured()) return h;

    const openai = getOpenAIClient();
    const completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0,
        max_tokens: 300,
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: await brief(h) },
        ],
    });
    await recordAiUsage({
        agentId: AiAgent.SALES_ANALYST,
        model: completion.model,
        usage: completion.usage,
        purpose: 'client_dev_arbiter',
    }).catch(() => null);

    let verdict: 'accepted' | 'rejected' | null = null;
    let reason = '';
    try {
        const parsed = JSON.parse(completion.choices[0]?.message?.content ?? '{}');
        verdict = parsed.verdict === 'accepted' ? 'accepted' : parsed.verdict === 'rejected' ? 'rejected' : null;
        reason = String(parsed.reason ?? '').trim();
    } catch {
        verdict = null;
    }
    if (!verdict) return h;
    return settleDispute({ orderId, verdict, reason: reason || 'без пояснения', by: 'ИИ-РОП' });
}

/** Итог разбора: арбитр или владелец/РОП руками. */
export async function settleDispute(params: {
    orderId: number;
    verdict: 'accepted' | 'rejected';
    reason: string;
    by: string;
}): Promise<Handoff | null> {
    const h = await handoffForOrder(params.orderId);
    if (!h || h.state !== 'disputed') return h;
    await supabase
        .from('client_dev_handoffs')
        .update({
            state: params.verdict,
            arbiter_verdict: params.verdict,
            arbiter_reason: `${params.by}: ${params.reason}`,
            arbitrated_at: new Date().toISOString(),
        })
        .eq('id', h.id)
        .eq('state', 'disputed');
    return handoffForOrder(params.orderId);
}
