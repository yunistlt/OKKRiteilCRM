'use client';

/**
 * План дня в интерфейсе.
 *
 * Утром бот-РОП присылает план в Telegram, и дальше менеджер держит его в
 * другом окне. Теперь тот же план открывается прямо в CRM при первом входе за
 * день: заказы, по которым сегодня нужно поработать, причина и отметка
 * «отработано» (требование владельца 01.10.2026).
 *
 * Состав плана берём из того же `sales_rop_task`, что и письмо бота: два
 * источника правды разошлись бы в первый же день.
 *
 * Список идёт двумя блоками (решение владельца 28.10.2026): сначала текущие
 * активные заявки, потом развитие клиента. Порядок задаёт API, панель его не
 * пересортировывает.
 */
import { useCallback, useEffect, useState } from 'react';
import { formatRub } from '@/lib/format';
import DayReviewButton from '@/components/sales-rop/DayReviewButton';
import TaskTargetLink from '@/components/sales-rop/TaskTargetLink';
import { useNowLock } from '@/lib/sales-rop/now-lock';
import { useNowDay } from '@/lib/sales-rop/now-day-store';
import { planFromNowDay } from '@/lib/sales-rop/now-plan';

export type PlanTask = {
    /** Блок дня: деньги в работе или работа вдолгую. */
    block: 'active' | 'development';
    orderId: number;
    orderNumber: string;
    client: string;
    /** Карточка клиента: куда ведёт строка развития клиента. */
    clientCardId?: number | null;
    amount: number;
    reason: string;
    statusName: string;
    done: boolean;
    doneBy: string | null;
    /** Чей заказ — показываем только в плане отдела. */
    managerName?: string;
    /** «Мой день»: почему заказа сейчас нет на экране — «вернётся в 15:30». */
    note?: string | null;
    /** «Мой день»: этот заказ сейчас на экране. */
    current?: boolean;
};

type Plan = {
    scope: 'own' | 'department';
    date: string;
    tasks?: PlanTask[];
    managers?: Array<{ managerId: number; name: string; tasks: PlanTask[]; total: number; done: number }>;
    total: number;
    done: number;
    rule: string;
    note?: string;
};

/** Шапки блоков — те же слова, что в письме бота и на экране «Мой день». */
const BLOCKS: Array<{ key: PlanTask['block']; title: string }> = [
    { key: 'active', title: 'Текущие активные заявки' },
    { key: 'development', title: 'Развитие клиента' },
];

export default function DayPlanPanel({
    onClose,
    collapsed = false,
    onExpand,
}: {
    onClose?: () => void;
    /** Идёт разговор с Семёном: план ужимается в плашку, чтобы чат занял колонку. */
    collapsed?: boolean;
    onExpand?: () => void;
}) {
    const [fetched, setPlan] = useState<Plan | null>(null);
    // Открыт экран «Мой день» — план тот же, что у него, и свежий, без своего запроса.
    const nowDay = useNowDay();
    const plan: Plan | null = nowDay
        ? { scope: 'own', date: nowDay.date, ...planFromNowDay(nowDay), rule: nowDay.rule }
        : fetched;
    // Экран «Что делать сейчас»: пока текущий заказ не отработан, в другие не перейти.
    const lockedTo = useNowLock();
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            // Проверка дня менеджера руководителем: план — того менеджера.
            const as = (window.location.pathname === '/analytics' || window.location.pathname.startsWith('/analytics/now'))
                ? new URLSearchParams(window.location.search).get('as')
                : null;
            const response = await fetch(`/api/sales-rop/my-plan${as ? `?as=${encodeURIComponent(as)}` : ''}`);
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'План не загрузился');
            setPlan(data);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'План не загрузился');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { load(); }, [load]);

    const left = plan ? plan.total - plan.done : 0;

    // План отдела показываем тем же списком, что и свой, — добавляется только
    // подпись, чей это заказ (решение владельца 01.10.2026).
    const tasks: PlanTask[] = plan?.scope === 'department'
        ? (plan.managers ?? []).flatMap((m) => m.tasks.map((t) => ({ ...t, managerName: m.name })))
        : (plan?.tasks ?? []);

    // Оба блока в плане — значит их надо разделить шапками.
    const splitBlocks = new Set(tasks.map((task) => task.block ?? 'active')).size > 1;

    // Разговор с Семёном: план сворачивается в одну строку, чат забирает
    // освободившуюся высоту (просьба ОП 02.11.2026 — «окно диалога неудобное»).
    // Цифры дня при этом остаются перед глазами, план возвращается одним щелчком.
    if (collapsed) {
        return (
            <section
                data-ui-audit-zone="day-plan"
                className="shrink-0 border-b border-slate-700 bg-gray-900"
            >
                <button
                    type="button"
                    onClick={onExpand}
                    title="Развернуть план"
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-gray-800"
                >
                    <span className="min-w-0 truncate text-[10px] font-black uppercase tracking-widest text-gray-400">
                        {plan?.scope === 'department' ? 'План отдела на день' : 'План на день'}
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-xs text-gray-300">
                        {plan && tasks.length > 0 && (
                            <span>
                                Осталось <b className="text-white">{left}</b> из {plan.total}
                            </span>
                        )}
                        <span className="font-bold text-gray-400">▾</span>
                    </span>
                </button>
            </section>
        );
    }

    return (
        <section
            data-ui-audit-zone="day-plan"
            className="flex min-h-0 flex-[2] flex-col border-b border-slate-700 bg-white"
        >
            <header className="flex shrink-0 items-center justify-between border-b border-gray-200 bg-gray-900 px-3 py-2">
                <div className="min-w-0">
                    <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">
                        {plan?.scope === 'department' ? 'План отдела на день' : 'План на день'}
                    </p>
                    <p className="truncate text-sm font-bold text-white">
                        {plan ? new Date(plan.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : '—'}
                    </p>
                    {/* Разбор личный: у плана отдела его нет. */}
                    {plan?.scope === 'own' && <DayReviewButton />}
                </div>
                <div className="flex items-center gap-3">
                    {plan && tasks.length > 0 && (
                        <span className="text-xs text-gray-300">
                            Осталось <b className="text-white">{left}</b> из {plan.total}
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={load}
                        title="Обновить план"
                        className="text-xs font-bold text-gray-300 hover:text-white"
                    >
                        ↻
                    </button>
                    {/* Закрывать план нельзя: он должен быть перед глазами весь день
                        (требование владельца 01.10.2026). Кнопка есть только на
                        телефоне, где панель открывается поверх экрана. */}
                    {onClose && (
                        <button
                            type="button"
                            onClick={onClose}
                            className="text-xs font-bold text-gray-300 hover:text-white md:hidden"
                        >
                            Закрыть
                        </button>
                    )}
                </div>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto">
                {loading ? (
                    <p className="px-3 py-4 text-sm text-gray-500">Поднимаем план…</p>
                ) : error ? (
                    <p className="px-3 py-4 text-sm text-amber-800">{error}</p>
                ) : !plan || tasks.length === 0 ? (
                    <p className="px-3 py-4 text-sm text-gray-600">
                        {plan?.note || 'На сегодня задач в плане нет.'}
                    </p>
                ) : (
                    <ul className="divide-y divide-gray-100">
                        {BLOCKS.map((block) => {
                            const blockTasks = tasks.filter((task) => (task.block ?? 'active') === block.key);
                            if (blockTasks.length === 0) return null;

                            return (
                                <li key={block.key}>
                                    {/* Шапку показываем только когда блоков два:
                                        делить один блок нечем. */}
                                    {splitBlocks && (
                                        <p className="border-y border-gray-200 bg-gray-50 px-3 py-1 text-[10px] font-black uppercase tracking-widest text-gray-700">
                                            {block.title} · {blockTasks.length}
                                        </p>
                                    )}
                                    <ul className="divide-y divide-gray-100">
                                        {blockTasks.map((task) => (
                                            <li
                                                key={`${task.managerName ?? ''}-${task.orderNumber}-${task.reason}`}
                                                className={`px-3 py-2 ${task.done ? 'bg-green-50/60' : ''}`}
                                            >
                                                <div className="flex items-baseline justify-between gap-2">
                                                    {/* Номер заказа — ссылка в карточку, одним общим
                                                        способом (закон владельца 02.10.2026). Раньше
                                                        адрес собирался из `orderId`, а у своих заказов
                                                        это не номер (900000260 против 900260), и ссылка
                                                        никуда не вела. У касания по клиенту номера может
                                                        не быть вовсе: последний заказ ведёт другой
                                                        менеджер, и чужой номер мы не называем. */}
                                                    {/* Развитие клиента — название клиента ссылкой на
                                                        карточку клиента, без номера заказа (решение
                                                        владельца 08.12.2026). */}
                                                    {lockedTo && task.orderNumber !== lockedTo ? (
                                                        <span className={`text-sm font-bold ${task.done ? 'text-gray-400 line-through' : 'text-gray-500'}`}>
                                                            {task.block === 'development' ? task.client : `№${task.orderNumber}`}
                                                        </span>
                                                    ) : (
                                                        <TaskTargetLink
                                                            task={task}
                                                            className={`text-sm font-bold ${task.done ? 'text-gray-400 line-through' : 'text-blue-700 hover:underline'}`}
                                                        />
                                                    )}
                                                    <span className="shrink-0 text-xs tabular-nums text-gray-600">{formatRub(task.amount)}</span>
                                                </div>
                                                {task.block !== 'development' && (
                                                    <p className={`truncate text-xs ${task.done ? 'text-gray-400' : 'text-gray-800'}`} title={task.client}>
                                                        {task.client}
                                                    </p>
                                                )}
                                                {task.managerName && (
                                                    <p className="text-[11px] font-semibold text-gray-500">{task.managerName}</p>
                                                )}
                                                {task.reason && (
                                                    <p className="mt-0.5 text-[11px] leading-snug text-gray-500">{task.reason}</p>
                                                )}
                                                {task.current && !task.done && (
                                                    <p className="mt-0.5 text-[11px] font-semibold text-blue-700">Сейчас на экране</p>
                                                )}
                                                {!task.current && !task.done && task.note && (
                                                    <p className="mt-0.5 text-[11px] font-semibold text-amber-800">{task.note}</p>
                                                )}
                                                {/* Перенос даты задачу не закрывает: менеджер её отложил,
                                                    а не сделал (закон владельца 28.10.2026). Показываем,
                                                    что с заказом делали, но зелёным не красим. */}
                                                {task.done ? (
                                                    <p className="mt-0.5 text-[11px] font-semibold text-green-700">
                                                        Отработан{task.doneBy ? `: ${task.doneBy}` : ''}
                                                    </p>
                                                ) : task.doneBy === 'перенос даты без причины' ? (
                                                    <p className="mt-0.5 text-[11px] font-semibold text-red-700">
                                                        Нарушение: дату перенесли без причины
                                                    </p>
                                                ) : task.doneBy ? (
                                                    <p className="mt-0.5 text-[11px] font-semibold text-amber-800">
                                                        Дату перенесли — звонка нет, задача остаётся
                                                    </p>
                                                ) : null}
                                            </li>
                                        ))}
                                    </ul>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>

            {plan && tasks.length > 0 && (
                <p className="shrink-0 border-t border-gray-200 px-3 py-1.5 text-[11px] leading-snug text-gray-500">
                    {plan.rule}
                </p>
            )}
        </section>
    );
}
