'use client';

/**
 * «Мой день» — рабочий стол менеджера.
 *
 * Экран отвечает не на вопрос «как у меня дела», а на вопрос «что сделать
 * сейчас»: одно главное действие крупно, под ним очередь следующих, справа —
 * план, воронка, показатели и подсказка дня (требование владельца 01.10.2026,
 * вид по присланному образцу).
 *
 * Очередь считает система: приоритет зависит от суммы сделки, срочности,
 * обещания клиенту и времени без контакта, а не от того, когда задачу завели.
 *
 * День разделён на два блока (решение владельца 28.10.2026): сначала текущие
 * активные заявки — то, что уже в работе, и за ними поступившие сегодня, —
 * потом развитие клиента. Порядок задаёт сервер (`lib/analytics/my-day.ts`),
 * экран его только показывает: второй сортировки здесь нет.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { GradeRaceCard } from '@/components/salary/GradeBoard';
import { openTaskNote } from '@/lib/sales-rop/touch-rules';
import Link from 'next/link';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import CallRecordingButton from '@/components/calls/CallRecordingButton';
import { taskHref } from '@/components/sales-rop/TaskTargetLink';
import { Phone, Mail, ArrowRight, Flame, Clock, Lightbulb } from 'lucide-react';
import { formatRub } from '@/lib/format';
import BulkEmailModal from '@/components/orders/BulkEmailModal';
import { dayTasksFromNow } from '@/lib/analytics/my-day-from-now';
import type { NowDay } from '@/lib/sales-rop/now';

/**
 * Тендер дня из «Работы по Моему дню». Экран дня сам тендеров не собирает:
 * их отбирает «Мой день» (рабочие тендерные статусы, дата сегодня или
 * просрочена) и передаёт сюда готовым списком.
 */
export type DayTender = { orderNumber: string; client: string; amount: number; statusName: string };

type Action = {
    /** Ключ строки: один заказ бывает в дне дважды — письмо и сам заказ. */
    key?: string;
    orderId: number;
    orderNumber: string;
    client: string;
    /** Карточка клиента: куда ведёт задача развития клиента. */
    clientCardId?: number | null;
    amount: number;
    statusName: string;
    action: string;
    reason: string;
    kind: 'lead' | 'promise' | 'plan' | 'stale' | 'development';
    block: 'active' | 'development';
    advice: { action: string; why: string | null; offer: string | null } | null;
    weight: number;
    slaLeftMinutes: number | null;
    done: boolean;
    /** Чем задача закрыта сегодня: звонок, письмо, смена статуса… */
    doneBy?: string | null;
    /** Похожие заказы у новой заявки — проверить на дубль. */
    duplicates?: Array<{ orderNumber: string; matchedText: string; statusName: string; manager: string | null }>;
};

/**
 * «Возможный дубль»: похожие заказы новой заявки (просьба владельца
 * 11.12.2026). Номер — ссылка в карточку, рядом — что совпало. Дубль это или
 * нет, решает человек; подробнее спросить можно у Семёна.
 */
function DuplicatesNote({ action, compact = false }: { action: Action; compact?: boolean }) {
    const list = action.duplicates ?? [];
    if (list.length === 0) return null;
    const shown = compact ? list.slice(0, 2) : list;

    return (
        <div className={`mt-1 text-xs leading-snug text-amber-900 ${compact ? '' : 'border-l-2 border-amber-400 bg-amber-50 px-2 py-1'}`}>
            <span className="font-bold">Возможный дубль: </span>
            {shown.map((d, i) => (
                <span key={d.orderNumber}>
                    {i > 0 && '; '}
                    №<OrderNumberLink number={d.orderNumber} from="my-day" className="font-semibold text-blue-700 hover:underline" />
                    {' '}— {d.matchedText}{compact ? '' : `, ${d.statusName}${d.manager ? `, ${d.manager}` : ''}`}
                </span>
            ))}
            {list.length > shown.length && <span> и ещё {list.length - shown.length}</span>}
        </div>
    );
}

/**
 * Куда ведёт задача: развитие клиента — в карточку клиента, остальное — в
 * заказ (решение владельца 08.12.2026). Карточки у клиента нет — в заказ,
 * чтобы кнопка не была пустой.
 */
function hrefOf(action: Action): string {
    // Пропущенный звонок с незнакомого номера: заказа ещё нет, работа — на экране дня.
    return taskHref(action) ?? (action.orderId ? `/orders?order=${action.orderId}&from=my-day` : '/analytics');
}

type MyDay = {
    date: string;
    managerId: number | null;
    now: Action | null;
    next: Action[];
    all: Action[];
    counts: { urgent: number; next: number; planned: number; development: number; total: number; done: number };
    plan: {
        target: number;
        fact: number;
        forecast: number;
        factPct: number;
        forecastPct: number;
        workdaysLeft: number;
        perDay: number;
        computedAt: string | null;
        soldOrders: number;
    };
    funnel: Array<{ name: string; color: string | null; count: number; amount: number; current: boolean }>;
    metrics: {
        callsToday: number;
        talksToday: number;
        ordersMonth: number;
        revenueMonth: number;
        /** Разговоры, из которых сложилось «Звонков сегодня». */
        calls: Array<{
            at: string;
            direction: string;
            durationSec: number;
            phone: string | null;
            orderNumber: string | null;
            /** Номер заказа угадан по телефону клиента, привязки нет. */
            orderGuessed: boolean;
            answered: boolean;
            recordingUrl: string | null;
        }>;
    };
};

const KIND_LABEL: Record<Action['kind'], string> = {
    lead: 'Новый лид',
    promise: 'Обещание клиенту',
    plan: 'План дня',
    stale: 'Нет движения',
    development: 'Развитие клиента',
};

const KIND_STYLE: Record<Action['kind'], string> = {
    lead: 'bg-red-50 text-red-700',
    promise: 'bg-amber-50 text-amber-800',
    plan: 'bg-blue-50 text-blue-700',
    stale: 'bg-gray-100 text-gray-600',
    development: 'bg-green-50 text-green-800',
};

/** Шапки блоков дня — те же слова, что в утреннем письме бота. */
const BLOCKS: Array<{ key: Action['block']; title: string; hint: string }> = [
    { key: 'active', title: 'Текущие активные заявки', hint: 'заявки в работе, затем поступившие сегодня' },
    { key: 'development', title: 'Развитие клиента', hint: 'берём, когда по активным заявкам сделано' },
];

/** Вкладки списка — срезы той же очереди, как в образце. */
const TABS = [
    { key: 'all', label: 'Мои задачи' },
    { key: 'lead', label: 'Новые лиды' },
    { key: 'promise', label: 'Обещания клиенту' },
    { key: 'stale', label: 'Без движения' },
] as const;

/**
 * «Тендеры» — вкладка в «Моих задачах», а не отдельный блок над экраном:
 * там собраны все задачи и заказы дня (владелец 14.12.2026). Появляется,
 * когда тендеры передал «Мой день».
 */
type TabKey = typeof TABS[number]['key'] | 'tender';

export default function MyDayClient({ tenders, tendersReadOnly = false, onTenderSent, nowDay }: {
    tenders?: DayTender[];
    tendersReadOnly?: boolean;
    onTenderSent?: () => void;
    /**
     * «Работа по Моему дню»: задачи и счётчики — из этого плана, а не из
     * списка старого формата. Иначе план отработан, а показатель — «3 из 15»
     * (Матвеева 24.12.2026).
     */
    nowDay?: Pick<NowDay, 'current' | 'queue' | 'done'>;
} = {}) {
    const [loaded, setDay] = useState<MyDay | null>(null);
    const day = useMemo<MyDay | null>(
        () => (loaded && nowDay ? { ...loaded, ...dayTasksFromNow(nowDay, loaded.all) } : loaded),
        [loaded, nowDay],
    );
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [tab, setTab] = useState<TabKey>('all');
    const [showAll, setShowAll] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await fetch('/api/analytics/my-day');
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'День не собрался');
            setDay(data);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'День не собрался');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { load(); }, [load]);

    /**
     * Выполненное из списка уходит.
     *
     * Ирина Гордеева 12.10.2026: «задачи не уходят, даже если выполнены, так и
     * висят списком на день». Показываем их отдельно — по кнопке, чтобы можно
     * было проверить, что день закрыт.
     */
    const [showDone, setShowDone] = useState(false);

    const rows = useMemo(() => {
        if (!day) return [];
        const byTab = tab === 'all' ? day.all : day.all.filter((a) => a.kind === tab);
        const filtered = showDone ? byTab.filter((a) => a.done) : byTab.filter((a) => !a.done);
        if (showAll) return filtered;
        // Короткий вид режет только активный блок: если резать список целиком,
        // развитие при восьми активных заявках не видно вовсе, а оно второй
        // блок дня, а не продолжение первого.
        const active = filtered.filter((a) => a.block === 'active').slice(0, 8);
        return [...active, ...filtered.filter((a) => a.block === 'development')];
    }, [day, tab, showAll, showDone]);

    if (loading) return <p className="px-6 py-8 text-sm text-gray-500">Собираем ваш день…</p>;
    if (error) return <p className="px-6 py-8 text-sm text-amber-800">{error}</p>;

    if (!day?.managerId) {
        return (
            <div className="px-6 py-8">
                <p className="text-sm text-gray-600">
                    К вашей учётной записи не привязан менеджер RetailCRM, поэтому личной очереди нет.
                    Работа отдела — в разделах «Заказы» и «Контроль качества».
                </p>
            </div>
        );
    }

    return (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-4">
                {/* По «Моему дню» брать сейчас нечего — красной карточки нет, об этом сказано строкой выше. */}
                {(day.now || !nowDay) && <NowCard action={day.now} />}
                <NextQueue actions={day.next} startAt={day.now ? 2 : 1} />
                <TaskTable
                    rows={rows}
                    counts={day.counts}
                    day={day}
                    tab={tab}
                    onTab={(key) => { setTab(key); setShowAll(false); }}
                    showAll={showAll}
                    showDone={showDone}
                    onToggleDone={() => setShowDone((v) => !v)}
                    onToggle={() => setShowAll((v) => !v)}
                    tenders={tenders ?? []}
                    tendersReadOnly={tendersReadOnly}
                    onTenderSent={onTenderSent}
                />
            </div>

            <div className="space-y-4">
                <PlanCard plan={day.plan} />
                <GradeRaceCard />
                <FunnelCard funnel={day.funnel} />
                <MetricsCard metrics={day.metrics} plan={day.plan} counts={day.counts} />
                <UpcomingCard actions={day.all} />
                <AssistantCard day={day} />
            </div>
        </div>
    );
}

function NowCard({ action }: { action: Action | null }) {
    if (!action) {
        return (
            <section className="border border-green-200 bg-green-50 p-5">
                <p className="text-[11px] font-black uppercase tracking-widest text-green-700">Сейчас</p>
                <h2 className="mt-1 text-xl font-bold text-gray-900">Срочного нет — очередь разобрана</h2>
                <p className="mt-1 text-sm text-gray-700">
                    Можно взять холодную базу или разобрать архив: в разделе «Заказы» отфильтруйте нужный этап.
                </p>
            </section>
        );
    }

    return (
        <section className="border border-red-200 bg-red-50 p-5">
            <div className="flex flex-wrap items-center gap-2">
                <span className="bg-red-600 px-3 py-1 text-[11px] font-black uppercase tracking-widest text-white">Сейчас</span>
                <span className="flex items-center gap-1 bg-white px-3 py-1 text-[11px] font-bold text-red-700">
                    <Flame size={12} /> Приоритет №1
                </span>
                {action.slaLeftMinutes !== null && (
                    <span className="flex items-center gap-1 bg-white px-3 py-1 text-[11px] font-bold text-red-700">
                        <Clock size={12} />
                        {action.slaLeftMinutes > 0 ? `Осталось ${action.slaLeftMinutes} мин` : 'Срок ответа вышел'}
                    </span>
                )}
            </div>

            <h2 className="mt-3 text-2xl font-bold text-gray-900">{action.action} клиенту</h2>

            <div className="mt-3 grid gap-4 md:grid-cols-[minmax(0,1fr)_190px_210px]">
                <div className="min-w-0">
                    <p className="truncate text-lg font-bold text-gray-900" title={action.client}>{action.client}</p>
                    <p className="mt-0.5 text-sm text-gray-700">{action.reason}</p>
                    <DuplicatesNote action={action} />
                    {/* Почему задача ещё здесь, хотя с заказом сегодня работали. */}
                    {!action.done && openTaskNote(action.doneBy) && (
                        <p className="mt-1 text-sm font-semibold text-red-700">{openTaskNote(action.doneBy)}</p>
                    )}
                    {action.statusName && (
                        <span className="mt-2 inline-block bg-white px-2 py-0.5 text-[11px] font-semibold text-gray-700">
                            {action.statusName}
                        </span>
                    )}
                    {action.advice && (
                        <div className="mt-2 border-l-2 border-red-300 pl-3">
                            <p className="text-sm font-semibold text-gray-900">{action.advice.action}</p>
                            {action.advice.why && <p className="mt-0.5 text-xs text-gray-600">Почему: {action.advice.why}</p>}
                            {action.advice.offer && <p className="text-xs text-gray-600">Узнать: {action.advice.offer}</p>}
                        </div>
                    )}
                </div>

                <div>
                    <p className="text-[11px] uppercase tracking-wide text-gray-500">
                        {action.block === 'development' ? 'Клиент купил на' : 'Сделка'}
                    </p>
                    <p className="text-2xl font-bold tabular-nums text-gray-900">{formatRub(action.amount)}</p>
                    {/* Развитие клиента — разговор с клиентом, а не по заказу:
                        номер заказа не показываем, ведём в карточку клиента. */}
                    {action.block === 'development' ? (
                        action.clientCardId ? (
                            <p className="mt-1 text-xs text-gray-600">
                                <Link href={hrefOf(action)} className="font-semibold text-blue-700 hover:underline">
                                    Карточка клиента
                                </Link>
                            </p>
                        ) : null
                    ) : action.orderNumber && (
                        <p className="mt-1 text-xs text-gray-600">
                            Заказ №<OrderNumberLink number={action.orderNumber} from="my-day" />
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <Link
                        href={hrefOf(action)}
                        className="flex items-center justify-center gap-2 bg-red-600 px-4 py-2 text-sm font-bold text-white hover:bg-red-700"
                    >
                        <Phone size={14} /> Позвонить
                    </Link>
                    <Link
                        href={hrefOf(action)}
                        className="flex items-center justify-center gap-2 border border-gray-300 bg-white px-4 py-2 text-sm font-bold text-gray-800 hover:bg-gray-900 hover:text-white"
                    >
                        <Mail size={14} /> Написать
                    </Link>
                    <Link
                        href={hrefOf(action)}
                        className="flex items-center justify-center gap-2 border border-gray-300 bg-white px-4 py-2 text-sm font-bold text-gray-800 hover:bg-gray-900 hover:text-white"
                    >
                        {action.block === 'development' ? 'Открыть клиента' : 'Открыть сделку'} <ArrowRight size={14} />
                    </Link>
                </div>
            </div>
        </section>
    );
}

function NextQueue({ actions, startAt }: { actions: Action[]; startAt: number }) {
    if (actions.length === 0) return null;

    return (
        <section className="border border-gray-200 bg-white p-4">
            <div className="mb-3 flex items-baseline gap-3">
                <h3 className="text-lg font-bold text-gray-900">Далее</h3>
                <p className="text-xs text-gray-500">Система выбрала следующие действия по приоритету</p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-4">
                {actions.map((action, index) => (
                    <article key={action.key ?? action.orderNumber} className="flex flex-col border border-gray-200 p-3">
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                            <span className="flex h-5 w-5 items-center justify-center bg-gray-900 text-[11px] font-bold text-white">
                                {index + startAt}
                            </span>
                            <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${KIND_STYLE[action.kind]}`}>
                                {KIND_LABEL[action.kind]}
                            </span>
                            {action.slaLeftMinutes !== null && action.slaLeftMinutes > 0 && (
                                <span className="flex items-center gap-1 text-[10px] font-bold text-red-600">
                                    <Clock size={10} /> {action.slaLeftMinutes} мин
                                </span>
                            )}
                        </div>

                        <p className="truncate text-sm font-bold text-gray-900" title={action.client}>{action.client}</p>
                        <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-gray-600">{action.reason}</p>
                        <DuplicatesNote action={action} compact />
                        {action.advice && (
                            <p className="mt-1 line-clamp-2 text-[11px] font-semibold leading-snug text-gray-900">
                                {action.advice.action}
                            </p>
                        )}
                        <p className="mt-auto whitespace-nowrap pt-2 text-base font-bold tabular-nums text-gray-900">
                            {formatRub(action.amount)}
                        </p>

                        <Link
                            href={hrefOf(action)}
                            className="mt-2 border border-gray-300 px-2 py-1.5 text-center text-xs font-bold text-gray-800 hover:bg-gray-900 hover:text-white"
                        >
                            {action.action}
                        </Link>
                    </article>
                ))}
            </div>
        </section>
    );
}

function TaskTable({
    rows,
    counts,
    day,
    tab,
    onTab,
    showAll,
    showDone,
    onToggleDone,
    onToggle,
    tenders,
    tendersReadOnly,
    onTenderSent,
}: {
    rows: Action[];
    counts: MyDay['counts'];
    day: MyDay;
    tab: TabKey;
    onTab: (key: TabKey) => void;
    showAll: boolean;
    showDone: boolean;
    onToggleDone: () => void;
    onToggle: () => void;
    tenders: DayTender[];
    tendersReadOnly: boolean;
    onTenderSent?: () => void;
}) {
    // В счётчике вкладки — то, что осталось сделать, а не весь день.
    const countOf = (key: TabKey) => key === 'tender'
        ? tenders.length
        : day.all.filter((a) => !a.done && (key === 'all' || a.kind === key)).length;

    // Оба блока в списке — значит их надо разделить шапками.
    const splitBlocks = new Set(rows.map((action) => action.block)).size > 1;

    return (
        <section className="border border-gray-200 bg-white">
            <div className="flex flex-wrap items-center gap-1 border-b border-gray-200 px-3 pt-2">
                {[...TABS, ...(tenders.length ? [{ key: 'tender' as const, label: 'Тендеры' }] : [])].map((item) => (
                    <button
                        key={item.key}
                        type="button"
                        onClick={() => onTab(item.key)}
                        className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 pb-2 text-sm font-bold ${
                            tab === item.key ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800'
                        }`}
                    >
                        {item.label}
                        <span className={`px-1.5 text-[11px] ${tab === item.key ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                            {countOf(item.key)}
                        </span>
                    </button>
                ))}
            </div>

            {tab === 'tender' ? (
                <TenderTab tenders={tenders} readOnly={tendersReadOnly} onSent={onTenderSent} />
            ) : (<>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                    <span className="font-bold text-gray-900">Сегодня</span>
                    <span className="text-red-700">🔴 {counts.urgent} приоритетных</span>
                    <span className="text-amber-700">🟡 {counts.next} следующих</span>
                    <span className="text-gray-600">⚪ {counts.planned} плановых</span>
                    {counts.development > 0 && (
                        <span className="text-green-800">🟢 {counts.development} на развитие</span>
                    )}
                    {counts.done > 0 && (
                        <button
                            type="button"
                            onClick={onToggleDone}
                            className={`font-bold ${showDone ? 'text-gray-900 underline' : 'text-green-700 hover:underline'}`}
                        >
                            ✓ {counts.done} отработано{showDone ? ' — скрыть' : ''}
                        </button>
                    )}
                </div>
                <button
                    type="button"
                    onClick={onToggle}
                    className="border border-gray-300 px-3 py-1 text-xs font-bold text-gray-800 hover:bg-gray-900 hover:text-white"
                >
                    {showAll ? 'Показать главное' : `Показать все ${counts.total}`}
                </button>
            </div>

            {rows.length === 0 ? (
                <p className="px-3 py-4 text-sm text-gray-600">
                    {showDone ? 'Отработанных задач в этом срезе нет.' : 'Всё сделано — в этом срезе задач не осталось.'}
                </p>
            ) : (
                <table className="w-full text-left text-[13px]">
                    <thead>
                        <tr className="border-b-2 border-gray-300 bg-gray-100 text-[11px] font-bold uppercase tracking-wide text-gray-600">
                            <th className="px-3 py-2">Приоритет</th>
                            <th className="px-3 py-2">Клиент / сделка</th>
                            <th className="px-3 py-2">Сумма</th>
                            <th className="px-3 py-2">Следующий шаг</th>
                            <th className="px-3 py-2">Почему сейчас</th>
                            <th className="px-3 py-2">Действие</th>
                        </tr>
                    </thead>
                    {BLOCKS.map((block) => {
                        const blockRows = rows.filter((action) => action.block === block.key);
                        if (blockRows.length === 0) return null;

                        return (
                            <tbody key={block.key}>
                                {/* Шапку блока рисуем только когда в списке оба:
                                    разделять один блок нечем, и строка станет шумом. */}
                                {splitBlocks && (
                                    <tr className="border-b border-gray-300 bg-gray-50">
                                        <td colSpan={6} className="px-3 py-1.5">
                                            <span className="text-[11px] font-black uppercase tracking-widest text-gray-900">
                                                {block.title}
                                            </span>
                                            <span className="ml-2 text-[11px] text-gray-500">
                                                {blockRows.length} · {block.hint}
                                            </span>
                                        </td>
                                    </tr>
                                )}
                                {blockRows.map((action) => (
                                    <tr key={action.key ?? action.orderNumber} className={`border-b border-gray-100 ${action.done ? 'bg-green-50/50' : ''}`}>
                                        <td className="px-3 py-2">
                                            <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${KIND_STYLE[action.kind]}`}>
                                                {KIND_LABEL[action.kind]}
                                            </span>
                                        </td>
                                        <td className="px-3 py-2 text-gray-900">
                                            {action.block === 'development' && action.clientCardId ? (
                                                <Link href={hrefOf(action)} className="font-semibold text-blue-700 hover:underline">
                                                    {action.client}
                                                </Link>
                                            ) : (
                                                action.client
                                            )}
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-2 tabular-nums text-gray-900">{formatRub(action.amount)}</td>
                                        <td className="px-3 py-2 font-semibold text-gray-900">{action.action}</td>
                                        <td className="px-3 py-2 text-gray-600">
                                            {action.done && action.doneBy ? (
                                                <span className="text-green-700">сделано сегодня: {action.doneBy}</span>
                                            ) : openTaskNote(action.doneBy) ? (
                                                <span className="text-red-700">{openTaskNote(action.doneBy)}</span>
                                            ) : (
                                                action.reason
                                            )}
                                            <DuplicatesNote action={action} compact />
                                        </td>
                                        <td className="px-3 py-2 text-right">
                                            {/* Номер заказа — только там, где работа по заказу. */}
                                            {action.block !== 'development' && action.orderNumber && (
                                                <Link
                                                    href={hrefOf(action)}
                                                    className="text-xs font-bold text-blue-700 hover:underline"
                                                >
                                                    №{action.orderNumber}
                                                </Link>
                                            )}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        );
                    })}
                </table>
            )}
            </>)}
        </section>
    );
}

/**
 * Вкладка «Тендеры»: отметить и отправить одно письмо всем отмеченным
 * (владелец 14.12.2026). Окно письма — то же, что в списке заказов: свой
 * текст или шаблон, дата следующего контакта, просмотр перед отправкой.
 * Тендер с письмом «Мой день» считает отработанным.
 */
function TenderTab({ tenders, readOnly, onSent }: { tenders: DayTender[]; readOnly: boolean; onSent?: () => void }) {
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [open, setOpen] = useState(false);
    const all = tenders.length > 0 && tenders.every((t) => picked.has(t.orderNumber));

    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-3 py-2 text-xs">
                <span className="text-gray-700">Отметьте тендеры и отправьте им одно письмо.</span>
                <button
                    type="button"
                    disabled={!picked.size || readOnly}
                    title={readOnly ? 'В режиме проверки письма не отправляются' : undefined}
                    onClick={() => setOpen(true)}
                    className="bg-blue-600 px-3 py-1 text-xs font-bold text-white hover:bg-blue-700 disabled:bg-gray-300"
                >
                    Одно письмо выбранным{picked.size ? ` (${picked.size})` : ''}
                </button>
            </div>
            <table className="w-full text-left text-[13px]">
                <thead>
                    <tr className="border-b-2 border-gray-300 bg-gray-100 text-[11px] font-bold uppercase tracking-wide text-gray-600">
                        <th className="w-8 px-3 py-2">
                            <input
                                type="checkbox"
                                checked={all}
                                onChange={(e) => setPicked(e.target.checked ? new Set(tenders.map((t) => t.orderNumber)) : new Set())}
                                className="h-4 w-4"
                                title="Отметить все тендеры"
                            />
                        </th>
                        <th className="px-3 py-2">Клиент / сделка</th>
                        <th className="px-3 py-2">Сумма</th>
                        <th className="px-3 py-2">Статус</th>
                        <th className="px-3 py-2 text-right">Заказ</th>
                    </tr>
                </thead>
                <tbody>
                    {tenders.map((t) => (
                        <tr key={t.orderNumber} className="border-b border-gray-100">
                            <td className="px-3 py-2">
                                <input
                                    type="checkbox"
                                    checked={picked.has(t.orderNumber)}
                                    onChange={(e) => setPicked((prev) => {
                                        const next = new Set(prev);
                                        if (e.target.checked) next.add(t.orderNumber); else next.delete(t.orderNumber);
                                        return next;
                                    })}
                                    className="h-4 w-4"
                                />
                            </td>
                            <td className="px-3 py-2 text-gray-900">{t.client}</td>
                            <td className="whitespace-nowrap px-3 py-2 tabular-nums text-gray-900">{formatRub(t.amount)}</td>
                            <td className="px-3 py-2 text-gray-600">{t.statusName}</td>
                            <td className="px-3 py-2 text-right text-xs font-bold text-gray-900">№{t.orderNumber}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            {open && (
                <BulkEmailModal
                    numbers={Array.from(picked)}
                    onClose={() => setOpen(false)}
                    onDone={() => { setPicked(new Set()); onSent?.(); }}
                />
            )}
        </>
    );
}

function PlanCard({ plan }: { plan: MyDay['plan'] }) {
    const monthName = new Date().toLocaleDateString('ru-RU', { month: 'long' });

    if (!plan.target) {
        return (
            <section className="border border-gray-200 bg-white p-3">
                <h3 className="text-sm font-bold text-gray-900">Мой план на {monthName}</h3>
                <p className="mt-1 text-xs text-gray-600">
                    План на этот месяц не заведён — его ставят в «Настройках мотивации».
                </p>
            </section>
        );
    }

    return (
        <section className="border border-gray-200 bg-white p-3">
            <h3 className="mb-2 text-sm font-bold text-gray-900">Мой план на {monthName}</h3>

            <div className="grid grid-cols-3 gap-2">
                <div>
                    <p className="text-sm font-bold tabular-nums text-gray-900">{formatRub(plan.target)}</p>
                    <p className="text-[10px] uppercase tracking-wide text-gray-500">План</p>
                </div>
                <div>
                    <p className="text-sm font-bold tabular-nums text-green-700">{formatRub(plan.fact)}</p>
                    <p className="text-[10px] uppercase tracking-wide text-gray-500">Факт · {plan.factPct}%</p>
                </div>
                <div>
                    <p className="text-sm font-bold tabular-nums text-blue-700">{formatRub(plan.forecast)}</p>
                    <p className="text-[10px] uppercase tracking-wide text-gray-500">Прогноз · {plan.forecastPct}%</p>
                </div>
            </div>

            <div className="mt-2 h-2 w-full bg-gray-100">
                <div
                    className={`h-2 ${plan.factPct >= 100 ? 'bg-green-600' : plan.factPct >= 70 ? 'bg-green-500' : 'bg-amber-500'}`}
                    style={{ width: `${Math.min(100, plan.factPct)}%` }}
                />
            </div>

            <p className="mt-2 text-xs text-gray-600">
                До конца месяца: <b className="text-gray-900">{plan.workdaysLeft}</b> рабочих дн. · нужно в день{' '}
                <b className="text-gray-900">{formatRub(plan.perDay)}</b>
            </p>

            {/* Факт — снимок ведомости зарплаты, а не живой пересчёт: человек
                должен видеть, на какой момент цифра и из скольких заказов. */}
            <p className="mt-1 text-[11px] text-gray-500">
                {plan.computedAt
                    ? `Факт из ведомости зарплаты: ${plan.soldOrders} заказ(ов), данные на ${new Date(plan.computedAt).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}`
                    : 'Зарплата за этот месяц ещё не считалась — факт появится после ближайшего расчёта'}
            </p>
        </section>
    );
}

function FunnelCard({ funnel }: { funnel: MyDay['funnel'] }) {
    if (funnel.length === 0) return null;

    const max = Math.max(...funnel.map((f) => f.count), 1);
    // Два разных счёта в одной карточке подписываем: «сейчас» и «за месяц».
    const parts = [
        { title: 'В работе сейчас', stages: funnel.filter((f) => f.current) },
        { title: 'Поступили в этом месяце и ушли из работы', stages: funnel.filter((f) => !f.current) },
    ].filter((part) => part.stages.length > 0);

    return (
        <section className="border border-gray-200 bg-white p-3">
            <h3 className="mb-2 text-sm font-bold text-gray-900">Моя воронка</h3>
            {parts.map((part) => (
                <div key={part.title} className="mt-3 first-of-type:mt-0">
                    <p className="mb-1 text-[11px] text-gray-500">{part.title}</p>
                    <ul className="space-y-1.5">
                        {part.stages.map((stage) => (
                            <li key={stage.name}>
                                <div className="flex items-baseline justify-between gap-2 text-xs">
                                    <span className="truncate text-gray-800" title={stage.name}>{stage.name}</span>
                                    <span className="shrink-0 tabular-nums text-gray-500">
                                        {stage.count} · {formatRub(stage.amount)}
                                    </span>
                                </div>
                                <div className="mt-0.5 h-1.5 w-full bg-gray-100">
                                    <div
                                        className="h-1.5"
                                        style={{ width: `${Math.max(4, (stage.count / max) * 100)}%`, backgroundColor: stage.color || '#94a3b8' }}
                                    />
                                </div>
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
        </section>
    );
}

function MetricsCard({
    metrics,
    plan,
    counts,
}: {
    metrics: MyDay['metrics'];
    plan: MyDay['plan'];
    counts: MyDay['counts'];
}) {
    const talkShare = metrics.callsToday > 0 ? Math.round((metrics.talksToday / metrics.callsToday) * 100) : 0;
    const doneShare = counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0;

    return (
        <section className="border border-gray-200 bg-white p-3">
            <h3 className="mb-2 text-sm font-bold text-gray-900">Мои показатели</h3>
            <div className="grid grid-cols-2 gap-2">
                <Metric label="Звонки сегодня" value={String(metrics.callsToday)} note={`разговоров ${metrics.talksToday}`} pct={talkShare} />
                <Metric label="Заявки за месяц" value={String(metrics.ordersMonth)} note="новых в работе" pct={null} />
                <Metric label="Отработано задач" value={`${counts.done} из ${counts.total}`} note="за сегодня" pct={doneShare} />
                <Metric label="Выручка за месяц" value={formatRub(metrics.revenueMonth)} note={`план ${plan.factPct}%`} pct={plan.factPct} />
            </div>
            <CallsBreakdown calls={metrics.calls} />
            <p className="mt-2 text-[11px] leading-snug text-gray-500">
                Разговором считается звонок, на котором дозвонились: гудки и автоответчик работой не считаются. Один
                разговор — одна строка, даже если очередь звонила нескольким сразу.
            </p>
        </section>
    );
}

/**
 * Из чего сложилось «Звонков сегодня».
 *
 * Закон проекта: любое названное человеку число раскладывается до исходных
 * данных по первому вопросу. Поэтому счётчик и этот список берутся из одного и
 * того же запроса — разойтись они не могут.
 */
function CallsBreakdown({ calls }: { calls: MyDay['metrics']['calls'] }) {
    const [open, setOpen] = useState(false);

    if (calls.length === 0) return null;

    const hhmm = (at: string) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

    return (
        <div className="mt-2 border-t border-gray-100 pt-2">
            <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                className="text-[11px] font-medium text-blue-700 hover:underline"
            >
                {open ? 'Скрыть разговоры' : `Из чего сложилось: ${calls.length} разговоров`}
            </button>

            {open && (
                <table className="mt-2 w-full border-collapse text-[11px]">
                    <tbody>
                        {calls.map((call, i) => (
                            <tr key={`${call.at}-${i}`} className="border-t border-gray-100 align-baseline">
                                <td className="py-1 pr-2 tabular-nums text-gray-900">{hhmm(call.at)}</td>
                                <td className="py-1 pr-2 text-gray-500">{call.direction}</td>
                                <td className="py-1 pr-2 tabular-nums text-gray-500">
                                    {call.answered ? `${call.durationSec} сек` : 'не дозвонились'}
                                </td>
                                <td className="py-1 pr-2 tabular-nums text-gray-500">{call.phone ?? '—'}</td>
                                <td className="py-1 text-gray-900">
                                    {call.orderNumber ? (
                                        <>
                                            №<OrderNumberLink number={call.orderNumber} from="my-day" />
                                            {/* Номер, найденный по телефону клиента, — догадка, и она
                                                помечена: иначе человек примет её за установленную привязку. */}
                                            {call.orderGuessed && (
                                                <span className="ml-1 text-gray-400" title="Заказ найден по номеру телефона клиента: привязки разговора к заказу нет">
                                                    по номеру
                                                </span>
                                            )}
                                        </>
                                    ) : (
                                        <span className="text-gray-400">заказ не определён</span>
                                    )}
                                </td>
                                <td className="py-1 pl-2 whitespace-nowrap">
                                    {call.answered ? <CallRecordingButton url={call.recordingUrl} /> : null}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

function Metric({ label, value, note, pct }: { label: string; value: string; note: string; pct: number | null }) {
    return (
        <div className="border border-gray-100 bg-gray-50 px-2 py-1.5">
            <p className="text-[10px] uppercase tracking-wide text-gray-500">{label}</p>
            <p className="text-lg font-bold tabular-nums text-gray-900">{value}</p>
            <p className="text-[10px] text-gray-500">{note}</p>
            {pct !== null && (
                <div className="mt-1 h-1 w-full bg-gray-200">
                    <div
                        className={`h-1 ${pct >= 80 ? 'bg-green-600' : pct >= 50 ? 'bg-amber-500' : 'bg-red-500'}`}
                        style={{ width: `${Math.min(100, pct)}%` }}
                    />
                </div>
            )}
        </div>
    );
}

/** Что ещё ждёт сегодня: следующие по приоритету, которых нет в «Далее». */
function UpcomingCard({ actions }: { actions: Action[] }) {
    const rest = actions.filter((a) => !a.done).slice(5, 9);
    if (rest.length === 0) return null;

    return (
        <section className="border border-gray-200 bg-white p-3">
            <h3 className="mb-2 text-sm font-bold text-gray-900">Дальше по очереди</h3>
            <ul className="space-y-2">
                {rest.map((action) => (
                    <li key={action.key ?? action.orderNumber} className="flex items-baseline justify-between gap-2">
                        <div className="min-w-0">
                            <Link
                                href={hrefOf(action)}
                                className="block truncate text-xs font-semibold text-gray-900 hover:text-blue-700"
                            >
                                {action.client}
                            </Link>
                            <p className="truncate text-[11px] text-gray-500">{action.action} · {action.reason}</p>
                        </div>
                        <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-gray-600">{formatRub(action.amount)}</span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

/** Подсказка дня: считается по той же очереди, ничего не выдумываем. */
function AssistantCard({ day }: { day: MyDay }) {
    const open = day.all.filter((a) => !a.done);
    if (open.length === 0) return null;

    const topThree = open.slice(0, 3);
    const topSum = topThree.reduce((sum, a) => sum + a.amount, 0);
    const openSum = open.reduce((sum, a) => sum + a.amount, 0);

    return (
        <section className="border border-blue-200 bg-blue-50 p-3">
            <h3 className="mb-1 flex items-center gap-1.5 text-sm font-bold text-blue-900">
                <Lightbulb size={14} /> Подсказка дня
            </h3>
            <p className="text-xs leading-snug text-blue-900">
                В очереди {open.length} действий на {formatRub(openSum)}. Первые три дают {formatRub(topSum)} —
                это {openSum > 0 ? Math.round((topSum / openSum) * 100) : 0}% суммы дня, с них и начните.
            </p>
            {day.plan.target > 0 && day.plan.perDay > 0 && (
                <p className="mt-1 text-xs text-blue-900">
                    Чтобы выйти на план, сегодня нужно закрыть {formatRub(day.plan.perDay)}.
                </p>
            )}
        </section>
    );
}
