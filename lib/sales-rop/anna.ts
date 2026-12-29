import { supabase } from '@/utils/supabase';
import type { BusinessInsights } from '@/lib/insight-agent';
import { isCurrentInsight, lprLabel } from '@/lib/insight-source';
import { agreedContact } from '@/lib/sales-rop/focus-rules';

/**
 * Сводка Анны для Романа.
 *
 * Решение владельца 13.12.2026: Роман не разбирает заказ заново, а берёт
 * готовый разбор Анны и по нему решает, что делать со сделкой или клиентом.
 * Анна читает всё: заказ, ленту комментария, смены статуса и живые разговоры
 * (`lib/insight-input.ts`) — Роману остаётся решение, а не чтение.
 *
 * До этого советник читал комментарии из журнала правок RetailCRM, который
 * больше не пополняется, и одну расшифровку — то есть по своим заказам видел
 * почти пустое место.
 */

export type AnnaSummary = {
    insights: BusinessInsights;
    /** Когда Анна собрала сводку. */
    computedAt: string | null;
};

/** Сводки Анны по заказам. Нет сводки — заказа в ответе нет. */
export async function loadAnnaSummaries(orderIds: number[]): Promise<Map<number, AnnaSummary>> {
    const ids = Array.from(new Set(orderIds.filter((id) => Number(id) > 0).map(Number)));
    const out = new Map<number, AnnaSummary>();
    // Пул менеджера — десятки заказов; IN-список режем, чтобы не упереться в длину URL.
    for (let i = 0; i < ids.length; i += 200) {
        const { data } = await supabase
            .from('order_metrics')
            .select('retailcrm_order_id, insights, computed_at')
            .in('retailcrm_order_id', ids.slice(i, i + 200));
        for (const row of (data ?? []) as any[]) {
            const insights = row.insights as BusinessInsights | null;
            // Старая сводка (до 13.12.2026) писалась по пустым данным — Роману она вредна.
            if (!insights || !isCurrentInsight(insights)) continue;
            out.set(Number(row.retailcrm_order_id), { insights, computedAt: row.computed_at ?? null });
        }
    }
    return out;
}

export async function loadAnnaSummary(orderId: number): Promise<AnnaSummary | null> {
    return (await loadAnnaSummaries([orderId])).get(Number(orderId)) ?? null;
}

const ru = (iso: string | null | undefined) => {
    const d = String(iso ?? '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d.split('-').reverse().join('.') : '';
};

const URGENCY: Record<string, string> = { hot: 'горит', normal: 'обычная', low: 'не горит' };

/** Полная сводка — для совета по одному заказу. */
export function renderAnnaForAdvisor(a: AnnaSummary): string {
    const i = a.insights;
    const lines = [`СВОДКА АННЫ (аналитик, разобрала заказ, комментарии и звонки${a.computedAt ? `, ${ru(a.computedAt)}` : ''}):`];
    lines.push(i.summary.trim());
    if (i.last_contact_date) lines.push(`Последний живой контакт: ${ru(i.last_contact_date) || i.last_contact_date}`);
    if (i.lpr?.name) lines.push(`${lprLabel(i.lpr)}: ${i.lpr.name}${i.lpr.role ? `, ${i.lpr.role}` : ''}`);
    if (i.timeline) {
        const t = [
            i.timeline.expected_delivery ? `нужно: ${i.timeline.expected_delivery}` : '',
            i.timeline.deadlines ? `сроки: ${i.timeline.deadlines}` : '',
            i.timeline.urgency ? `срочность: ${URGENCY[i.timeline.urgency] ?? i.timeline.urgency}` : '',
        ].filter(Boolean);
        if (t.length) lines.push(`Сроки — ${t.join('; ')}`);
    }
    if (i.budget?.constraints) lines.push(`Условия по деньгам: ${i.budget.constraints}`);
    if (i.pain_points?.length) lines.push('Что важно клиенту:', ...i.pain_points.slice(0, 4).map((p) => `— ${p}`));
    if (i.competitors?.length) lines.push('Конкуренты:', ...i.competitors.slice(0, 4).map((c) => `— ${c}`));
    const control = i.deal_control;
    if (control?.avoid_calls) lines.push(`Сначала письмо, а не звонок: ${control.avoid_calls}`);
    const agreed = agreedContact(control);
    if (agreed) lines.push(`Договорились связаться ${ru(agreed)}: «${control?.agreed_quote}» (${ru(control?.agreed_said_on)})`);
    if (control?.remarks?.length) lines.push('Недоработки по заказу:', ...control.remarks.slice(0, 4).map((r) => `— ${r}`));
    if (i.recommendations?.length) lines.push('Что Анна считает следующим шагом:', ...i.recommendations.slice(0, 3).map((r) => `— ${r}`));
    return lines.join('\n');
}

/** Одна строка — для пула дня, где заказов десятки. */
export function annaLine(a: AnnaSummary | undefined, max = 260): string {
    if (!a) return '';
    const text = a.insights.summary.replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
