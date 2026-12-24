/**
 * «Почему это в плане» — к каждой задаче «Моего дня» (владелец 15.12.2026:
 * «надо писать в каждую поставленную задачу, почему она была поставлена,
 * чтобы девочки понимали»).
 *
 * «Дата следующего контакта — сегодня» не отвечает, кто её поставил и о чём
 * тогда договорились. Ответ уже лежит в заказе: кто назначил дату, кто передал
 * заявку, последняя запись менеджера, совет ИИ-РОПа. Здесь их только собирают —
 * ничего не придумывается: нет данных — нет строки.
 */
import { supabase } from '@/utils/supabase';
import { annaLine, loadAnnaSummaries, type AnnaSummary } from '@/lib/sales-rop/anna';

const dmy = (day: string) => day.slice(0, 10).split('-').reverse().join('.');
const dm = (day: string) => dmy(day).slice(0, 5);
const mskDay = (iso: string) => new Date(new Date(iso).getTime() + 3 * 3600e3).toISOString().slice(0, 10);

/** Строка плана у заказа, который встал по дате контакта или задаче в карточке. */
export function datedReason(p: {
    block: string;
    createdDate: string | null;
    contactDate: string | null;
    date: string;
    dueTasks: string[];
}): string {
    const contact = p.contactDate ?? '';
    const isDated = contact === p.date;
    const overdue = Boolean(contact) && contact < p.date;
    return [
        p.block === 'new' && p.createdDate ? `Новая заявка от ${dmy(p.createdDate)}` : null,
        isDated ? 'Дата следующего контакта — сегодня' : null,
        overdue ? `Дата следующего контакта прошла: ${dmy(contact)}` : null,
        p.dueTasks.length ? `Задача в карточке: ${p.dueTasks.join('; ')}` : null,
        !isDated && !overdue && !p.dueTasks.length ? 'Заказ взят в работу — доведите до конца' : null,
    ].filter(Boolean).join('. ');
}

/** Верхняя запись комментария менеджера: «10.12.2026 18:11 Парфенова Елена: письмо». */
export function lastNote(comment: string | null | undefined, max = 220): string | null {
    const text = String(comment ?? '').trim();
    if (!text) return null;
    const first = text.split(/\n\s*\n(?=\d{2}\.\d{2}\.\d{4} \d{2}:\d{2} )/)[0].replace(/\s+/g, ' ').trim();
    const m = /^(\d{2}\.\d{2})\.\d{4} \d{2}:\d{2} ([^:]{2,60}): (.+)$/.exec(first);
    const body = m ? m[3] : first;
    const cut = body.length > max ? `${body.slice(0, max).trimEnd()}…` : body;
    return m ? `Последняя запись ${m[1]}, ${m[2]}: «${cut}»` : `Последняя запись: «${cut}»`;
}

export type ReasonEdit = { field: string; at: string; newValue: unknown; oldValue: unknown; userId: number | null };

const idOf = (v: unknown): number | null => {
    const raw = v && typeof v === 'object' ? (v as any).id : v;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
};

const HANDOVER_DAYS = 14;

/** Откуда взялась задача: кто назначил дату, кто передал, что записали, что советует ИИ-РОП. */
export function originLines(p: {
    managerId: number;
    date: string;
    contactDate: string | null;
    edits: ReasonEdit[];
    names: Map<number, string>;
    comment: string | null;
    advice: { action: string; why: string | null } | null;
}): string[] {
    const out: string[] = [];
    const byTime = [...p.edits].sort((a, b) => a.at.localeCompare(b.at));
    const lastMove = byTime.filter((e) => e.field === 'manager').pop();
    const from = lastMove ? idOf(lastMove.oldValue) : null;
    // Старая передача уже ничего не объясняет — только за последние две недели.
    const fresh = lastMove ? new Date(`${p.date}T23:59:59+03:00`).getTime() - new Date(lastMove.at).getTime() <= HANDOVER_DAYS * 864e5 : false;
    if (lastMove && fresh && from && from !== p.managerId && idOf(lastMove.newValue) === p.managerId) {
        out.push(`Заявку передали вам ${dm(mskDay(lastMove.at))}${p.names.get(from) ? `, до вас — ${p.names.get(from)}` : ''}`);
    }
    const contact = p.contactDate;
    if (contact && contact <= p.date) {
        const set = byTime.filter((e) => e.field === 'custom_data_kontakta' && String(e.newValue ?? '').slice(0, 10) === contact).pop();
        if (set) {
            const who = set.userId ? p.names.get(set.userId) : null;
            out.push(`Дату ${dm(contact)} назначили ${dm(mskDay(set.at))}${who ? ` — ${who}` : ''}`);
        }
    }
    const note = lastNote(p.comment);
    if (note) out.push(note);
    if (p.advice?.action) out.push(p.advice.why ? `ИИ-РОП: ${p.advice.action.trim().replace(/[.]?$/, '.')} Почему: ${p.advice.why}` : p.advice.action);
    return out;
}

export type PlanBrief = { from: string; what: string | null; why: string | null };

/**
 * Резюме заказа в утреннем списке: что сделать и почему (владелец 23.12.2026:
 * «чтобы девочки понимали, передавать, не передавать»). Сначала совет
 * ИИ-РОПа на сегодня, нет его — готовая сводка Анны с датой. Нет ничего — нет строки.
 */
export function planBrief(advice: { action: string; why: string | null } | null, anna: AnnaSummary | undefined): PlanBrief | null {
    if (advice?.action) return { from: 'ИИ-РОП', what: advice.action.trim(), why: advice.why?.trim() || null };
    const why = annaLine(anna);
    if (!anna || !why) return null;
    return {
        from: anna.computedAt ? `Анна, ${dm(mskDay(anna.computedAt))}` : 'Анна',
        what: anna.insights.recommendations?.[0]?.trim() || null,
        why,
    };
}

/** Резюме всем заказам списка: один запрос за сводками, только пока план читают. */
export async function attachBriefs(cards: Array<Target & { brief?: PlanBrief | null }>): Promise<void> {
    const need = cards.filter((c) => !c.advice?.action && c.orderId && c.block !== 'development').map((c) => c.orderId);
    const anna = need.length ? await loadAnnaSummaries(need) : new Map<number, AnnaSummary>();
    for (const c of cards) c.brief = planBrief(c.advice, c.block === 'development' ? undefined : anna.get(c.orderId));
}

type Target = {
    orderId: number;
    block: string;
    contactDate: string | null;
    advice: { action: string; why: string | null } | null;
    origin?: string[];
};

/**
 * Дописать «почему» карточкам. Нагрузка: два запроса по номерам заказов —
 * весь план только пока его читают утром, дальше одна карточка на экране.
 */
export async function attachOrigins(cards: Target[], managerId: number, date: string): Promise<void> {
    const ids = Array.from(new Set(cards.filter((c) => c.orderId && c.block !== 'development').map((c) => c.orderId)));
    const [{ data: edits, error }, { data: orders }] = ids.length
        ? await Promise.all([
            supabase
                .from('order_history_log')
                .select('retailcrm_order_id, field, occurred_at, new_value, old_value, user_id:user_data->>id')
                .in('retailcrm_order_id', ids)
                .in('field', ['custom_data_kontakta', 'manager'])
                .order('occurred_at', { ascending: false })
                .limit(1000),
            supabase.from('orders').select('order_id, comment:raw_payload->>managerComment').in('order_id', ids),
        ])
        : [{ data: [] as any[], error: null }, { data: [] as any[] }];
    // Причина — подсказка: не прочиталась — день всё равно открывается.
    if (error) console.warn('[now-reasons] история не прочиталась:', error.message);
    const byOrder = new Map<number, ReasonEdit[]>();
    const people = new Set<number>();
    for (const h of (edits ?? []) as any[]) {
        const e: ReasonEdit = { field: String(h.field), at: String(h.occurred_at), newValue: parse(h.new_value), oldValue: parse(h.old_value), userId: idOf(h.user_id) };
        const key = Number(h.retailcrm_order_id);
        byOrder.set(key, [...(byOrder.get(key) ?? []), e]);
        for (const id of [e.userId, e.field === 'manager' ? idOf(e.oldValue) : null]) if (id) people.add(id);
    }
    const { data: managers } = people.size
        ? await supabase.from('managers').select('id, first_name, last_name').in('id', Array.from(people))
        : { data: [] as any[] };
    const names = new Map(((managers ?? []) as any[]).map((m) => [Number(m.id), [m.last_name, m.first_name].filter(Boolean).join(' ')]));
    const comments = new Map(((orders ?? []) as any[]).map((o) => [Number(o.order_id), o.comment ? String(o.comment) : null]));
    for (const c of cards) {
        const order = c.block !== 'development';
        c.origin = originLines({
            managerId,
            date,
            contactDate: order ? c.contactDate : null,
            edits: order ? byOrder.get(c.orderId) ?? [] : [],
            names,
            comment: order ? comments.get(c.orderId) ?? null : null,
            advice: c.advice,
        });
    }
}

/** В журнале значение лежит и объектом, и строкой JSON. */
function parse(v: unknown): unknown {
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { return v; }
}
