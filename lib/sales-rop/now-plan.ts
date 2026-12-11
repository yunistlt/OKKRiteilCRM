/**
 * Панель «План на день» для «Работы по Моему дню» — тот же список, что у
 * экрана «Мой день»: всё, что входит в день, а не только задачи ИИ-РОПа
 * (владелец 11.12.2026: в панели должны быть все недоделанные задачи, в том
 * числе отложенные «Перезвонить позже», с временем возврата).
 *
 * Только типы и чистое преобразование — модуль читают и сервер, и браузер.
 */
import type { NowCard, NowDay } from '@/lib/sales-rop/now';

export type NowPlanTask = {
    block: 'active' | 'development';
    orderId: number;
    orderNumber: string;
    client: string;
    clientCardId: number | null;
    amount: number;
    reason: string;
    statusName: string;
    done: boolean;
    doneBy: string | null;
    /** Почему заказ сейчас не на экране: «вернётся в 15:30», «у клиента ночь». */
    note: string | null;
    /** Заказ сейчас на экране «Мой день». */
    current: boolean;
};

function toTask(c: NowCard, currentKey: string | null): NowPlanTask {
    return {
        block: c.block === 'development' ? 'development' : 'active',
        orderId: c.orderId,
        orderNumber: c.orderNumber,
        client: c.client,
        clientCardId: c.clientCardId,
        amount: c.amount,
        reason: c.reason,
        statusName: c.statusName,
        done: c.done,
        doneBy: c.doneBy,
        note: c.done ? null : c.why,
        current: currentKey !== null && c.key === currentKey,
    };
}

/** Недоделанное — в порядке очереди, сделанное — в конце. Сверх плана не считаем в «из N». */
export function planFromNowDay(day: Pick<NowDay, 'current' | 'queue' | 'done'>): {
    tasks: NowPlanTask[];
    total: number;
    done: number;
} {
    const currentKey = day.current?.key ?? null;
    const tasks = [...day.queue, ...day.done].map((c) => toTask(c, currentKey));
    const inPlan = [...day.queue, ...day.done].filter((c) => !c.extra);
    return { tasks, total: inPlan.length, done: day.done.filter((c) => !c.extra).length };
}
