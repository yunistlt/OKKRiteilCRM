/**
 * «Детальный отчёт» экрана «Эффективность»: разговоры, минуты, письма и заказы
 * менеджера за 30 дней (решение владельца 24.12.2026).
 *
 * Правила те же, что у «Дня отдела»: состав отдела, разговор = дозвонились
 * (`own_calls_for_period`), письмо = отправил сам менеджер, автописьма не в счёт.
 *
 * Прежний отчёт складывал время, пока заказы стоят в статусах: за месяц у одного
 * человека выходило 15 902 часа «работы».
 */
import { supabase } from '@/utils/supabase';
import { todayMsk } from '@/lib/client-contact';
import { whereCallIds } from '@/lib/call-order-link';
import { listLetters, loadRoster, loadSenderManagers } from '@/lib/analytics/team-day';

export const REPORT_DAYS = 30;
/** Кусок периода: связка ног звонка в базе дорожает квадратично от его длины. */
const CHUNK_DAYS = 5;
const PAGE = 1000;
const IDS = 300;
const DAY_MS = 86_400_000;

export type ReportTalk = { callId: string; managerId: number; seconds: number };

/** Любой звонок менеджера, включая недозвоны. */
export type ReportCall = ReportTalk & { answered: boolean; startedAt: string };

export type CallOrder = {
    order_id: number;
    number: string;
    status: string | null;
    totalsumm: number | null;
    manager_id: number | null;
};

export type ContactsRow = {
    managerId: number;
    name: string;
    talks: number;
    minutes: number;
    letters: number;
    orders: number;
};

/** Сводка по менеджерам. Заказ, где был и разговор, и письмо, считается один раз. */
export function buildContactsReport(input: {
    roster: Array<{ id: number; name: string }>;
    talks: ReportTalk[];
    /** Номер заказа по ключу звонка (заглавными буквами). */
    orderOfCall: Map<string, string>;
    letters: Map<number, Array<{ orderNumber: string | null }>>;
}): ContactsRow[] {
    return input.roster
        .map((m) => {
            const talks = input.talks.filter((t) => t.managerId === m.id);
            const letters = input.letters.get(m.id) ?? [];
            const orders = new Set<string>();
            for (const t of talks) {
                const number = input.orderOfCall.get(t.callId.toUpperCase());
                if (number) orders.add(number);
            }
            for (const l of letters) if (l.orderNumber) orders.add(l.orderNumber);
            return {
                managerId: m.id,
                name: m.name,
                talks: talks.length,
                minutes: Math.round(talks.reduce((s, t) => s + t.seconds, 0) / 60),
                letters: letters.length,
                orders: orders.size,
            };
        })
        .sort((a, b) => b.talks - a.talks);
}

async function callsOf(from: string, to: string, managerIds: number[]): Promise<ReportCall[]> {
    const out: ReportCall[] = [];
    for (let i = 0; ; i += PAGE) {
        const { data, error } = await supabase
            .rpc('own_calls_for_period', { p_from: from, p_to: to })
            .select('telphin_call_id, manager_id, duration_sec, answered, started_at')
            .in('manager_id', managerIds)
            .order('telphin_call_id')
            .range(i, i + PAGE - 1);
        if (error) throw new Error(error.message);
        const rows = (data ?? []) as any[];
        out.push(...rows.map((r) => ({
            callId: String(r.telphin_call_id),
            managerId: Number(r.manager_id),
            seconds: Number(r.duration_sec ?? 0),
            answered: r.answered === true,
            startedAt: String(r.started_at),
        })));
        if (rows.length < PAGE) return out;
    }
}

/** Заказы звонков по ключу звонка: только установленная привязка, без догадки по телефону. */
async function ordersOfCalls(callIds: string[]): Promise<Map<string, CallOrder>> {
    const chunks: string[][] = [];
    for (let i = 0; i < callIds.length; i += IDS) chunks.push(callIds.slice(i, i + IDS));
    const links = (await Promise.all(chunks.map(async (ids) => {
        const { data, error } = await whereCallIds(supabase.from('call_order_link').select('call_key, order_id'), ids);
        if (error) throw new Error(error.message);
        return (data ?? []) as Array<{ call_key: string; order_id: number }>;
    }))).flat();

    const orderIds = Array.from(new Set(links.map((l) => Number(l.order_id))));
    const orderOf = new Map<number, CallOrder>();
    for (let i = 0; i < orderIds.length; i += IDS) {
        const { data, error } = await supabase
            .from('orders').select('order_id, number, status, totalsumm, manager_id')
            .in('order_id', orderIds.slice(i, i + IDS));
        if (error) throw new Error(error.message);
        for (const o of (data ?? []) as any[]) orderOf.set(Number(o.order_id), { ...o, number: String(o.number) });
    }
    const out = new Map<string, CallOrder>();
    for (const l of links) {
        const order = orderOf.get(Number(l.order_id));
        if (order) out.set(String(l.call_key), order);
    }
    return out;
}

/** `only` — отчёт по одному человеку (профиль менеджера); без него — весь отдел. */
export async function loadContactsReport(only?: { id: number; name: string }, now = new Date()) {
    const today = new Date(`${todayMsk(now)}T00:00:00+03:00`).getTime();
    const start = today - (REPORT_DAYS - 1) * DAY_MS;
    const end = today + DAY_MS;

    const [roster, senders] = await Promise.all([only ? [only] : loadRoster(), loadSenderManagers()]);
    const ids = roster.map((m) => m.id);

    const periods: Array<[string, string]> = [];
    for (let t = start; t < end; t += CHUNK_DAYS * DAY_MS) {
        periods.push([new Date(t).toISOString(), new Date(Math.min(t + CHUNK_DAYS * DAY_MS, end)).toISOString()]);
    }
    const [calls, letters] = await Promise.all([
        Promise.all(periods.map(([from, to]) => callsOf(from, to, ids))).then((x) => x.flat()),
        listLetters(new Date(start).toISOString(), new Date(end).toISOString(), senders),
    ]);
    const callOrders = await ordersOfCalls(calls.map((c) => c.callId));
    const orderOfCall = new Map(Array.from(callOrders, ([key, o]) => [key, o.number] as const));

    return {
        from: todayMsk(new Date(start)),
        to: todayMsk(now),
        rows: buildContactsReport({ roster, talks: calls.filter((c) => c.answered), orderOfCall, letters }),
        calls,
        callOrders,
    };
}
