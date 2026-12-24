/**
 * Задачи сводного экрана — из плана «Моего дня».
 *
 * Матвеева 24.12.2026: план отработан, 15 из 15, а в «Моих показателях» —
 * «3 из 15». Сводный экран собирал свой список по старым правилам: в нём
 * были задачи развития, выключенные в «Моём дне», и не было писем клиентов.
 * Теперь в «Работе по Моему дню» задачи и счётчики берутся из того же дня,
 * что полоса над экраном и панель плана.
 *
 * Из старого списка остаётся только то, чего в плане нет: вид задачи (вкладки
 * «Обещания клиенту», «Без движения»), похожие заказы и срок ответа по заявке.
 *
 * Только типы и чистое преобразование — модуль читает браузер.
 */
import type { MyDay, NextAction } from '@/lib/analytics/my-day';
import type { NowCard, NowDay } from '@/lib/sales-rop/now';

export type DayAction = NextAction & {
    /** Один заказ бывает в дне дважды: ответить на письмо и отработать сам заказ. */
    key?: string;
};

type DayTasks = {
    now: DayAction | null;
    next: DayAction[];
    all: DayAction[];
    counts: MyDay['counts'];
};

function toAction(card: NowCard, known: NextAction | undefined): DayAction {
    const development = card.block === 'development';
    const kind = development ? 'development'
        : card.block === 'new' ? 'lead'
            : known && known.kind !== 'development' && known.kind !== 'lead' ? known.kind : 'plan';
    return {
        key: card.key,
        orderId: card.orderId,
        // Пропущенный звонок без заказа приходит с прочерком — ссылки на заказ у него нет.
        orderNumber: card.orderId ? card.orderNumber : '',
        client: card.client,
        clientCardId: card.clientCardId,
        amount: card.amount,
        statusName: card.statusName,
        action: card.byMail ? 'Ответить на письмо' : kind === 'lead' ? 'Взять в работу' : kind === 'promise' ? 'Позвонить' : 'Связаться',
        reason: card.why ?? card.reason,
        advice: card.advice,
        kind,
        block: development ? 'development' : 'active',
        weight: known?.weight ?? 0,
        slaLeftMinutes: kind === 'lead' ? known?.slaLeftMinutes ?? null : null,
        done: card.done,
        doneBy: card.doneBy,
        duplicates: known?.duplicates,
    };
}

export function dayTasksFromNow(
    day: Pick<NowDay, 'current' | 'queue' | 'done'>,
    known: NextAction[],
): DayTasks {
    const byOrder = new Map(known.map((a) => [a.orderId, a]));
    const currentKey = day.current?.key ?? null;
    // Заказ на экране — первым, дальше очередь в порядке плана.
    const queue = [
        ...day.queue.filter((c) => c.key === currentKey),
        ...day.queue.filter((c) => c.key !== currentKey),
    ];
    const open = queue.map((c) => toAction(c, byOrder.get(c.orderId)));
    const done = day.done.map((c) => toAction(c, byOrder.get(c.orderId)));
    const now = currentKey !== null ? open.find((a) => a.key === currentKey) ?? null : null;

    return {
        now,
        next: open.filter((a) => a !== now).slice(0, 4),
        all: [...open, ...done],
        counts: {
            urgent: open.filter((a) => a.kind === 'lead' || a.kind === 'promise').length,
            next: open.filter((a) => a.kind === 'plan').length,
            planned: open.filter((a) => a.kind === 'stale').length,
            development: open.filter((a) => a.block === 'development').length,
            total: open.length + done.length,
            done: done.length,
        },
    };
}
