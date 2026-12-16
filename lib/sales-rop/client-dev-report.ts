/**
 * Вечерний отчёт владельцу и РОПу: строка по менеджерам развития клиентов
 * (ТЗ 13.12.2026, п. 6). Сколько обзвонено, сколько ответили, сколько новых
 * сделок и на какую сумму. Деньги — главное: блок вводится ради выручки.
 *
 * Звонки — тот же срез дня, что у остальных строк отчёта (sales_rop_call_day).
 * Сделки — переданные заявки (история заказа, поле dev_handoff): переданы сегодня, приняты
 * менеджером ОП за месяц и сумма этих заказов.
 */
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds } from '@/lib/client-dev-managers';
import { handoffOrderIdsBetween, loadHandoffs } from '@/lib/own-crm/dev-handoff';
import { dayAverage, isPlanGated, loadAdmissions, scoreDay } from '@/lib/training/talk';
import type { ClientDevReportRow } from '@/lib/sales-rop/format';

export type { ClientDevReportRow };

export async function loadClientDevReport(
    today: string,
    callsById: Map<string, any>,
    nameOf: (id: number) => string | undefined,
    /** Оценить сегодняшние разговоры (платный вызов модели). false — взять готовые оценки. */
    opts: { score: boolean } = { score: false },
): Promise<ClientDevReportRow[]> {
    const ids = Array.from(await getClientDevManagerIds());
    if (ids.length === 0) return [];
    const monthStart = `${today.slice(0, 7)}-01`;

    // Передачи месяца — из истории заказов (поле dev_handoff), отдельной таблицы нет.
    const from = new Date(`${monthStart}T00:00:00+03:00`).toISOString();
    const to = new Date(Date.now() + 864e5).toISOString();
    const handoffs = await loadHandoffs(await handoffOrderIdsBetween(from, to));
    const rows = Array.from(handoffs.values())
        .filter((h) => ids.includes(h.wokenBy) && h.createdAt >= from)
        .map((h) => ({ order_id: h.orderId, woken_by: h.wokenBy, state: h.state, created_at: h.createdAt }));

    const accepted = rows.filter((h) => h.state === 'accepted');
    const orderIds = Array.from(new Set(accepted.map((h) => Number(h.order_id)).filter(Boolean)));
    const sumByOrder = new Map<number, number>();
    if (orderIds.length > 0) {
        const { data: ord } = await supabase.from('orders').select('order_id, totalsumm').in('order_id', orderIds);
        for (const o of (ord ?? []) as any[]) sumByOrder.set(Number(o.order_id), Number(o.totalsumm ?? 0) || 0);
    }

    // Дата по Москве: «сегодня» отчёта — московский день.
    const mskDay = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() + 3 * 3600_000).toISOString().slice(0, 10) : '');

    const { data: postponed } = await supabase.from('client_contact_notes').select('manager_id')
        .in('manager_id', ids).eq('without_call', true)
        .gte('created_at', new Date(`${today}T00:00:00+03:00`).toISOString())
        .lte('created_at', new Date(`${today}T23:59:59+03:00`).toISOString());
    const postponedBy = (id: number) => ((postponed ?? []) as any[]).filter((n) => Number(n.manager_id) === id).length;

    // Оценка разговоров и допуск. Их сбой строку о звонках и деньгах не роняет.
    const extra = new Map(await Promise.all(ids.map(async (id) => {
        const [scored, admission, gated] = await Promise.all([
            scoreDay(id, today, opts).catch((e) => { console.error('[отчёт развития] оценка разговоров:', e?.message); return { calls: [] }; }),
            loadAdmissions([id]).then((x) => x[0]).catch(() => null),
            isPlanGated(id).catch(() => false),
        ]);
        const avg = dayAverage(scored.calls);
        const admittedToday = mskDay(admission?.passedAt ?? null) === today;
        return [id, {
            talkScore: avg === null ? null : { avg, total: scored.calls[0].score.total, calls: scored.calls.length },
            training: admission && (gated || admittedToday)
                ? { attempts: admission.attempts, best: admission.best, total: admission.total, admittedToday }
                : null,
        }] as const;
    })));

    return ids.map((id) => {
        const call = callsById.get(String(id));
        const mine = rows.filter((h) => Number(h.woken_by) === id);
        const acc = mine.filter((h) => h.state === 'accepted');
        return {
            managerName: nameOf(id) || String(call?.manager_name ?? `менеджер ${id}`),
            calls: Number(call?.calls_total ?? 0),
            talks: Number(call?.talks ?? 0),
            handedToday: mine.filter((h) => mskDay(h.created_at) === today).length,
            postponedToday: postponedBy(id),
            acceptedMonth: acc.length,
            amountMonth: acc.reduce((s, h) => s + (sumByOrder.get(Number(h.order_id)) ?? 0), 0),
            ...extra.get(id),
        };
    });
}
