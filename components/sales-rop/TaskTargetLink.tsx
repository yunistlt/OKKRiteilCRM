'use client';

/**
 * Куда ведёт строка плана дня.
 *
 * Развитие клиента — разговор с клиентом, а не работа по заказу: кликается
 * название клиента и открывает его карточку, номер заказа не показываем.
 * Заказ показываем и делаем ссылкой, только когда действие нужно совершить по
 * заказу (решение владельца 08.12.2026). Одно правило на письмо, панель плана
 * и «Мой день» — чтобы экраны не разъехались.
 */
import OrderNumberLink from '@/components/ui/OrderNumberLink';

export type TaskTarget = {
    block: 'active' | 'development';
    orderNumber: string;
    client: string;
    clientCardId?: number | null;
};

/** Адрес, куда ведёт задача: карточка клиента или заказ. */
export function taskHref(task: TaskTarget & { orderId?: number }, from = 'my-day'): string | null {
    if (task.block === 'development') return task.clientCardId ? `/clients/${task.clientCardId}` : null;
    if (task.orderNumber) return `/orders?order=${encodeURIComponent(task.orderNumber)}&from=${from}`;
    return null;
}

/**
 * Заголовок задачи: у развития — клиент ссылкой на карточку, у остальных —
 * номер заказа ссылкой. Нет ни того ни другого — текст без ссылки.
 */
export default function TaskTargetLink({
    task,
    className = 'text-sm font-bold text-blue-700 hover:underline',
    from = 'my-day',
}: {
    task: TaskTarget;
    className?: string;
    from?: string;
}) {
    if (task.block === 'development') {
        return task.clientCardId ? (
            <a href={`/clients/${task.clientCardId}`} className={className} title="Открыть карточку клиента">
                {task.client}
            </a>
        ) : (
            <span className="text-sm font-bold text-gray-700">{task.client}</span>
        );
    }
    if (task.orderNumber) return <OrderNumberLink number={task.orderNumber} from={from} className={className} />;
    return <span className="text-sm font-bold text-gray-700">По клиенту</span>;
}
