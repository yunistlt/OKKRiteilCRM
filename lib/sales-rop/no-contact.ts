/**
 * Клиент не выходит на связь (решение владельца 10.12.2026).
 *
 * Недозвон закрывает заказ только на день, и назавтра клиент приходит снова —
 * без конца. Правило: не дозвонились в ТРЁХ РАЗНЫХ днях, и ответа с тех пор
 * не было — решает ИИ-РОП. Он вечером получает таких клиентов вместе с
 * разбором дня и машинной строкой говорит, что делать: перенести контакт на N
 * дней или снять клиента с ритма. Менеджер этого не решает.
 *
 * Код находит и применяет; решает модель. Её молчание ничего не ломает:
 * заказ просто остаётся как был.
 */
import { supabase } from '@/utils/supabase';
import { appendOrderNote, editOrder } from '@/lib/own-crm/edit-order';
import { clientKeysFor, plusDays } from '@/lib/sales-rop/refusal';

export const NO_CONTACT_MIN_DAYS = 3;
/** Сколько рабочих дней назад смотрим звонки. */
export const NO_CONTACT_WINDOW_WORKDAYS = 10;

export type NoContact = {
    orderId: number;
    orderNumber: string;
    client: string;
    statusCode: string;
    amount: number;
    /** Дни недозвона, по возрастанию. */
    days: string[];
    managerId: number;
};

export type NoContactDecision = {
    orderNumber: string;
    action: 'postpone' | 'mute';
    days: number;
    why: string;
};

function lastWorkdays(today: string, n: number): string[] {
    const out: string[] = [];
    const d = new Date(`${today}T12:00:00Z`);
    while (out.length < n) {
        if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
        d.setUTCDate(d.getUTCDate() - 1);
    }
    return out.reverse();
}

/**
 * Чистое правило: по звонкам одного заказа — не выходит ли клиент на связь.
 * Исходящие без ответа в ≥3 разных днях, и после третьего с конца такого дня
 * не было ни одного состоявшегося разговора.
 */
export function isNoContact(calls: Array<{ day: string; answered: boolean; outgoing: boolean }>, minDays = NO_CONTACT_MIN_DAYS): string[] | null {
    const missed = Array.from(new Set(calls.filter((c) => c.outgoing && !c.answered).map((c) => c.day))).sort();
    if (missed.length < minDays) return null;
    const since = missed[missed.length - minDays];
    if (calls.some((c) => c.answered && c.day >= since)) return null;
    return missed.slice(-minDays);
}

/** Клиенты, не выходящие на связь, по менеджерам. Один проход на весь отдел. */
export async function findNoContact(today: string, managerIds: number[]): Promise<Map<number, NoContact[]>> {
    const byOrder = new Map<number, Array<{ day: string; answered: boolean; outgoing: boolean }>>();
    for (const day of lastWorkdays(today, NO_CONTACT_WINDOW_WORKDAYS)) {
        const { data } = await supabase.rpc('call_order_links_for_day', { p_date: day });
        for (const c of ((data ?? []) as any[])) {
            const id = Number(c.order_id);
            if (!id) continue;
            const list = byOrder.get(id) ?? [];
            list.push({ day, answered: Boolean(c.answered), outgoing: String(c.direction ?? '') === 'outgoing' });
            byOrder.set(id, list);
        }
    }

    const hits = new Map<number, string[]>();
    for (const [id, calls] of Array.from(byOrder.entries())) {
        const days = isNoContact(calls);
        if (days) hits.set(id, days);
    }
    const out = new Map<number, NoContact[]>();
    if (!hits.size) return out;

    const { data: orders } = await supabase
        .from('orders')
        .select('order_id, number, status, totalsumm, manager_id, data_kontakta, legal:raw_payload->contragent->>legalName, nick:raw_payload->customer->>nickName')
        .in('order_id', Array.from(hits.keys()))
        .in('manager_id', managerIds)
        .is('crm_deleted_at', null);
    for (const o of ((orders ?? []) as any[])) {
        // Дата уже назначена в будущее — договорённость есть, решать нечего.
        if (o.data_kontakta && String(o.data_kontakta) > today) continue;
        const mid = Number(o.manager_id);
        const list = out.get(mid) ?? [];
        list.push({
            orderId: Number(o.order_id),
            orderNumber: String(o.number),
            client: String(o.legal || o.nick || ''),
            statusCode: String(o.status ?? ''),
            amount: Number(o.totalsumm ?? 0),
            days: hits.get(Number(o.order_id)) ?? [],
            managerId: mid,
        });
        out.set(mid, list);
    }
    return out;
}

/** Блок для вечернего разбора: список и как ответить машинной строкой. */
export function renderNoContactBlock(list: NoContact[]): string {
    if (!list.length) return '';
    const rows = list.map((c) => `— заказ ${c.orderNumber}, ${c.client || 'клиент'}, ${Math.round(c.amount).toLocaleString('ru-RU')} ₽, не дозвонились: ${c.days.join(', ')}`);
    return [
        '',
        'НЕ ВЫХОДЯТ НА СВЯЗЬ (не дозвонились в трёх разных днях, ответа не было). Решаешь ты, а не менеджер.',
        ...rows,
        'По каждому реши: перенести контакт на N дней (7–180) или снять клиента с ритма (не звонить вовсе).',
        'Добавь В САМОМ КОНЦЕ ответа отдельную строку:',
        'НЕ НА СВЯЗИ: [{"заказ":"номер","решение":"перенос|снять","дней":N,"почему":"коротко"}]',
        'В тексте для менеджера про это не пиши.',
    ].join('\n');
}

/** Вырезать машинную строку решений из ответа модели. */
export function parseNoContact(answer: string): { text: string; decisions: NoContactDecision[] } {
    const lines = answer.split('\n');
    const at = lines.findIndex((l) => /^\s*НЕ НА СВЯЗИ\s*:/i.test(l));
    if (at < 0) return { text: answer, decisions: [] };
    const raw = lines[at].replace(/^\s*НЕ НА СВЯЗИ\s*:/i, '').trim();
    const rest = [...lines.slice(0, at), ...lines.slice(at + 1)].join('\n').trim();
    try {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return { text: rest, decisions: [] };
        const decisions = arr
            .map((d: any): NoContactDecision | null => {
                const orderNumber = String(d?.['заказ'] ?? '').replace(/\D/g, '');
                const mute = /снять/i.test(String(d?.['решение'] ?? ''));
                const days = Math.min(180, Math.max(7, Math.round(Number(d?.['дней']) || 30)));
                return orderNumber ? { orderNumber, action: mute ? 'mute' : 'postpone', days, why: String(d?.['почему'] ?? '').slice(0, 300) } : null;
            })
            .filter((x): x is NoContactDecision => Boolean(x));
        return { text: rest, decisions };
    } catch {
        return { text: rest, decisions: [] };
    }
}

/**
 * Применить решения. Живая заявка — новая дата контакта в заказе и запись в
 * комментарий; заказа в работе нет (развитие по старому заказу) — дата или
 * снятие с ритма в отношениях с клиентом, как у отказов.
 */
export async function applyNoContact(params: {
    decisions: NoContactDecision[];
    list: NoContact[];
    today: string;
    workingStatuses: Set<string>;
    dryRun?: boolean;
}): Promise<string[]> {
    const lines: string[] = [];
    const byNumber = new Map(params.list.map((c) => [c.orderNumber, c]));
    const keys = await clientKeysFor(params.decisions.map((d) => d.orderNumber));
    for (const d of params.decisions) {
        const c = byNumber.get(d.orderNumber);
        if (!c) continue; // решение не по нашему списку — не применяем
        const next = plusDays(params.today, d.days);
        const ru = next.split('-').reverse().join('.');
        const live = params.workingStatuses.has(c.statusCode);
        const note = `Клиент не выходит на связь (недозвон ${c.days.join(', ')}). ${d.action === 'mute' && !live ? 'Снят с ритма' : `Следующий контакт ${ru}`}: ${d.why}`;
        if (!params.dryRun) {
            if (live) {
                await editOrder(c.orderId, { customFields: { data_kontakta: next }, actorBot: 'sales-rop' }).catch(() => null);
                await appendOrderNote(c.orderId, note, 'РОП').catch(() => null);
            } else {
                const key = keys.get(d.orderNumber);
                if (key) {
                    const patch: Record<string, unknown> = d.action === 'mute'
                        ? { muted: true, muted_reason: `не выходит на связь: ${d.why} (${params.today})` }
                        : { next_contact_at: next };
                    await supabase.from('sales_client_relation').update(patch).eq('client_key', key);
                }
            }
        }
        lines.push(`• №${c.orderNumber} ${c.client}: ${d.action === 'mute' && !live ? 'снят с ритма' : `перенос на ${ru}`} — ${d.why}`);
    }
    return lines;
}
