'use client';

/**
 * «Мой день» руководителя — день каждого менеджера отдела на одном экране.
 *
 * Владелец 08.12.2026: «я должен видеть задачи и прогресс по дню каждого
 * менеджера, план/факт на текущий момент по звонкам, письмам, обработанным
 * заявкам, и заказы, которые держать в фокусе».
 *
 * Все цифры собирает сервер (`lib/analytics/team-day.ts`) из тех же
 * источников, что «Мой день» менеджера и вечерний отчёт бота-РОПа. Экран
 * только показывает. Фонового опроса нет — обновление кнопкой: руководителей
 * двое, а сборка дня — это десятки запросов к базе.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import { formatRub } from '@/lib/format';

type PlanFact = { fact: number; dayPlan: number | null; planNow: number | null; normSource?: 'setting' | 'average' | null };

type Task = {
    orderId: number;
    orderNumber: string;
    client: string;
    amount: number;
    statusName: string;
    reason: string;
    kind: 'lead' | 'promise' | 'plan' | 'stale' | 'development';
    done: boolean;
    doneBy?: string | null;
};

type Focus = {
    orderId: number;
    orderNumber: string;
    client: string;
    amount: number;
    statusName: string;
    why: string;
    daysSilent: number | null;
    contactDate: string | null;
    touchedToday: string | null;
};

type ManagerDay = {
    managerId: number;
    name: string;
    tasks: PlanFact & { total: number; open: Task[]; done: Task[] };
    calls: PlanFact & { total: number; minutes: number };
    letters: PlanFact;
    leads: PlanFact & { waiting: Array<{ orderId: number; orderNumber: string; minutes: number }> };
    month: { target: number; fact: number; factPct: number; forecastPct: number; soldOrders: number };
    focus: Focus[];
};

type TeamDay = {
    date: string;
    dayShare: number;
    workday: { start: number; end: number };
    norms: { talks: number | null; letters: number | null; tasks: number | null; bigDeal: number };
    managers: ManagerDay[];
};

const KIND_LABEL: Record<Task['kind'], string> = {
    lead: 'Новая заявка',
    promise: 'Обещание клиенту',
    plan: 'План дня',
    stale: 'Нет движения',
    development: 'Развитие клиента',
};

const num = (n: number) => n.toLocaleString('ru-RU');

/** Цвет по отставанию от плана на сейчас: зелёный — идёт в графике. */
function tone(pf: PlanFact): string {
    if (pf.planNow === null || pf.planNow === 0) return 'text-gray-900';
    const ratio = pf.fact / pf.planNow;
    if (ratio >= 1) return 'text-green-700';
    if (ratio >= 0.7) return 'text-amber-700';
    return 'text-red-700';
}

function bar(pf: PlanFact): string {
    if (pf.planNow === null || pf.planNow === 0) return 'bg-gray-400';
    const ratio = pf.fact / pf.planNow;
    if (ratio >= 1) return 'bg-green-600';
    if (ratio >= 0.7) return 'bg-amber-500';
    return 'bg-red-600';
}

/** Ячейка план/факт: «факт / план на сейчас», ниже — норма на весь день. */
function PlanFactCell({ pf, unit, emptyNorm, extra }: { pf: PlanFact; unit: string; emptyNorm?: string; extra?: string }) {
    const width = pf.dayPlan ? Math.min(100, Math.round((pf.fact / Math.max(1, pf.dayPlan)) * 100)) : 0;
    const mark = pf.dayPlan && pf.planNow !== null ? Math.min(100, Math.round((pf.planNow / pf.dayPlan) * 100)) : null;

    return (
        <td className="border-b border-gray-200 px-3 py-2 align-top">
            <div className="flex items-baseline gap-1 tabular-nums">
                <span className={`text-lg font-black ${tone(pf)}`}>{num(pf.fact)}</span>
                {pf.planNow !== null && <span className="text-xs text-gray-500">/ {num(pf.planNow)} на сейчас</span>}
            </div>
            {pf.dayPlan !== null ? (
                <>
                    <div className="relative mt-1 h-1.5 w-full bg-gray-100">
                        <div className={`h-1.5 ${bar(pf)}`} style={{ width: `${width}%` }} />
                        {mark !== null && <div className="absolute top-[-2px] h-[10px] w-[2px] bg-gray-900" style={{ left: `${mark}%` }} />}
                    </div>
                    <p className="mt-0.5 text-[11px] text-gray-500">
                        за день {num(pf.dayPlan)} {unit}
                        {pf.normSource === 'average' && ' (среднее за 14 раб. дней)'}
                    </p>
                </>
            ) : (
                <p className="mt-0.5 text-[11px] text-gray-500">{emptyNorm ?? 'норма не задана'}</p>
            )}
            {extra && <p className="text-[11px] text-gray-500">{extra}</p>}
        </td>
    );
}

export default function TeamDayClient() {
    const [day, setDay] = useState<TeamDay | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [open, setOpen] = useState<Set<number>>(new Set());

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await fetch('/api/analytics/team-day');
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'День отдела не собрался');
            setDay(data);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'День отдела не собрался');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { load(); }, [load]);

    const toggle = (id: number) =>
        setOpen((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    if (loading && !day) return <p className="px-2 py-8 text-sm text-gray-500">Собираем день отдела…</p>;
    if (error && !day) return <p className="px-2 py-8 text-sm text-amber-800">{error}</p>;
    if (!day) return null;

    const pct = Math.round(day.dayShare * 100);
    const focusAll = day.managers
        .flatMap((m) => m.focus.map((f) => ({ ...f, manager: m.name })))
        .sort((a, b) => b.amount - a.amount);

    return (
        <div className="space-y-4">
            <section className="flex flex-wrap items-center gap-x-6 gap-y-2 border border-gray-200 bg-white px-4 py-3">
                <div>
                    <p className="text-[11px] font-black uppercase tracking-widest text-gray-500">День отдела</p>
                    <p className="text-sm text-gray-800">
                        Прошло <b>{pct}%</b> рабочего дня ({day.workday.start}:00–{day.workday.end}:00) — «на сейчас» это {pct}% дневной нормы.
                    </p>
                </div>
                <div className="ml-auto flex items-center gap-3">
                    <Link href="/settings/sales-rop" className="text-xs font-semibold text-blue-700 hover:underline">
                        Нормы дня
                    </Link>
                    <button
                        type="button"
                        onClick={load}
                        disabled={loading}
                        className="flex items-center gap-2 border border-gray-300 bg-white px-3 py-1.5 text-xs font-bold text-gray-800 hover:bg-gray-900 hover:text-white disabled:opacity-50"
                    >
                        <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Обновить
                    </button>
                </div>
            </section>

            {day.managers.length === 0 ? (
                <p className="border border-gray-200 bg-white px-4 py-6 text-sm text-gray-600">
                    В отделе нет участников. Состав отдела задаётся в «Настройки → Менеджеры».
                </p>
            ) : (
                <section className="overflow-x-auto border border-gray-200 bg-white">
                    <table className="w-full min-w-[980px] border-collapse text-sm">
                        <thead>
                            <tr className="bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
                                <th className="border-b border-gray-200 px-3 py-2">Менеджер</th>
                                <th className="border-b border-gray-200 px-3 py-2">Задачи дня — сделано</th>
                                <th className="border-b border-gray-200 px-3 py-2">Разговоры</th>
                                <th className="border-b border-gray-200 px-3 py-2">Письма клиентам</th>
                                <th className="border-b border-gray-200 px-3 py-2">Заявки дня — обработано</th>
                                <th className="border-b border-gray-200 px-3 py-2">План месяца</th>
                            </tr>
                        </thead>
                        <tbody>
                            {day.managers.map((m) => {
                                const isOpen = open.has(m.managerId);
                                return (
                                    <Fragment key={m.managerId}>
                                        <tr className="hover:bg-gray-50">
                                            <td className="border-b border-gray-200 px-3 py-2 align-top">
                                                <button
                                                    type="button"
                                                    onClick={() => toggle(m.managerId)}
                                                    className="flex items-center gap-1 text-left font-bold text-gray-900 hover:text-blue-700"
                                                >
                                                    {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                                    {m.name}
                                                </button>
                                                <p className="ml-5 text-[11px] text-gray-500">
                                                    открыто {num(m.tasks.open.length)} · в фокусе {num(m.focus.length)}
                                                </p>
                                            </td>
                                            <PlanFactCell pf={m.tasks} unit="задач" emptyNorm="плана на сегодня нет" />
                                            <PlanFactCell
                                                pf={m.calls}
                                                unit="разговоров"
                                                extra={`всего звонков ${num(m.calls.total)} · ${num(m.calls.minutes)} мин`}
                                            />
                                            <PlanFactCell pf={m.letters} unit="писем" />
                                            <td className="border-b border-gray-200 px-3 py-2 align-top">
                                                <div className="flex items-baseline gap-1 tabular-nums">
                                                    <span className={`text-lg font-black ${m.leads.waiting.length ? 'text-red-700' : 'text-green-700'}`}>
                                                        {num(m.leads.fact)}
                                                    </span>
                                                    <span className="text-xs text-gray-500">из {num(m.leads.dayPlan ?? 0)} пришедших</span>
                                                </div>
                                                {m.leads.waiting.length > 0 && (
                                                    <p className="mt-0.5 text-[11px] font-semibold text-red-700">
                                                        ждут ответа: {m.leads.waiting.slice(0, 4).map((l, i) => (
                                                            <span key={l.orderId}>
                                                                {i > 0 && ', '}№<OrderNumberLink number={l.orderNumber} from="my-day" /> ({num(l.minutes)} мин)
                                                            </span>
                                                        ))}
                                                        {m.leads.waiting.length > 4 && ` и ещё ${m.leads.waiting.length - 4}`}
                                                    </p>
                                                )}
                                            </td>
                                            <td className="border-b border-gray-200 px-3 py-2 align-top tabular-nums">
                                                {m.month.target > 0 ? (
                                                    <>
                                                        <p className="text-lg font-black text-gray-900">{m.month.factPct}%</p>
                                                        <p className="text-[11px] text-gray-500">
                                                            {formatRub(m.month.fact)} из {formatRub(m.month.target)}
                                                        </p>
                                                        <p className="text-[11px] text-gray-500">прогноз {m.month.forecastPct}%</p>
                                                    </>
                                                ) : (
                                                    <>
                                                        <p className="text-sm font-bold text-gray-900">{formatRub(m.month.fact)}</p>
                                                        <p className="text-[11px] text-gray-500">план не заведён</p>
                                                    </>
                                                )}
                                            </td>
                                        </tr>
                                        {isOpen && (
                                            <tr>
                                                <td colSpan={6} className="border-b border-gray-300 bg-gray-50 px-3 py-3">
                                                    <ManagerDetails m={m} />
                                                </td>
                                            </tr>
                                        )}
                                    </Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                </section>
            )}

            <section className="border border-gray-200 bg-white">
                <div className="flex flex-wrap items-baseline gap-3 border-b border-gray-200 px-4 py-3">
                    <h3 className="text-lg font-bold text-gray-900">Заказы в фокусе</h3>
                    <p className="text-xs text-gray-500">
                        крупные сделки от {formatRub(day.norms.bigDeal)} и выставленные счета — по {num(focusAll.length)} заказам
                    </p>
                </div>
                {focusAll.length === 0 ? (
                    <p className="px-4 py-4 text-sm text-gray-600">Крупных сделок и выставленных счетов в работе нет.</p>
                ) : (
                    <FocusTable rows={focusAll} />
                )}
            </section>
        </div>
    );
}

function ManagerDetails({ m }: { m: ManagerDay }) {
    return (
        <div className="space-y-4">
            <div>
                <p className="mb-1 text-[11px] font-black uppercase tracking-widest text-gray-500">
                    Открытые задачи — {num(m.tasks.open.length)}
                </p>
                {m.tasks.open.length === 0 ? (
                    <p className="text-sm text-gray-600">Всё сделано.</p>
                ) : (
                    <table className="w-full border-collapse bg-white text-xs">
                        <tbody>
                            {m.tasks.open.map((t) => (
                                <tr key={`${t.orderId}-${t.kind}`} className="border-b border-gray-100">
                                    <td className="px-2 py-1 whitespace-nowrap">№<OrderNumberLink number={t.orderNumber} from="my-day" /></td>
                                    <td className="px-2 py-1 whitespace-nowrap text-gray-500">{KIND_LABEL[t.kind]}</td>
                                    <td className="max-w-[220px] truncate px-2 py-1 font-semibold" title={t.client}>{t.client}</td>
                                    <td className="px-2 py-1 text-gray-600"><span className="line-clamp-2" title={t.reason}>{t.reason}</span></td>
                                    <td className="px-2 py-1 text-right whitespace-nowrap tabular-nums">{formatRub(t.amount)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
                {m.tasks.done.length > 0 && (
                    <p className="mt-2 text-[11px] text-gray-500">
                        Сделано: {m.tasks.done.map((t, i) => (
                            <span key={`${t.orderId}-${t.kind}`}>
                                {i > 0 && ', '}№<OrderNumberLink number={t.orderNumber} from="my-day" />{t.doneBy ? ` (${t.doneBy})` : ''}
                            </span>
                        ))}
                    </p>
                )}
            </div>
            <div>
                <p className="mb-1 text-[11px] font-black uppercase tracking-widest text-gray-500">
                    В фокусе — {num(m.focus.length)}
                </p>
                {m.focus.length === 0 ? (
                    <p className="text-sm text-gray-600">Крупных сделок и счетов нет.</p>
                ) : (
                    <FocusTable rows={m.focus} />
                )}
            </div>
        </div>
    );
}

function FocusTable({ rows }: { rows: Array<Focus & { manager?: string }> }) {
    const showManager = rows.some((r) => r.manager);
    return (
        <div className="overflow-x-auto">
            <table className="w-full border-collapse bg-white text-xs">
                <thead>
                    <tr className="bg-gray-50 text-left text-[10px] uppercase tracking-wide text-gray-500">
                        <th className="px-2 py-1.5">Заказ</th>
                        {showManager && <th className="px-2 py-1.5">Менеджер</th>}
                        <th className="px-2 py-1.5">Клиент</th>
                        <th className="px-2 py-1.5 text-right">Сумма</th>
                        <th className="px-2 py-1.5">Статус</th>
                        <th className="px-2 py-1.5">Почему</th>
                        <th className="px-2 py-1.5">Без касания</th>
                        <th className="px-2 py-1.5">Контакт</th>
                        <th className="px-2 py-1.5">Сегодня</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((f) => (
                        <tr key={f.orderId} className="border-b border-gray-100 hover:bg-gray-50">
                            <td className="px-2 py-1 whitespace-nowrap">№<OrderNumberLink number={f.orderNumber} from="my-day" /></td>
                            {showManager && <td className="px-2 py-1 whitespace-nowrap">{f.manager}</td>}
                            <td className="max-w-[240px] truncate px-2 py-1 font-semibold" title={f.client}>{f.client}</td>
                            <td className="px-2 py-1 text-right whitespace-nowrap font-bold tabular-nums">{formatRub(f.amount)}</td>
                            <td className="px-2 py-1 whitespace-nowrap">{f.statusName}</td>
                            <td className="px-2 py-1 whitespace-nowrap text-gray-600">{f.why}</td>
                            <td className={`px-2 py-1 whitespace-nowrap tabular-nums ${f.daysSilent !== null && f.daysSilent >= 5 ? 'font-bold text-red-700' : ''}`}>
                                {f.daysSilent === null ? 'не было' : f.daysSilent === 0 ? 'сегодня' : `${num(f.daysSilent)} дн.`}
                            </td>
                            <td className="px-2 py-1 whitespace-nowrap tabular-nums">
                                {f.contactDate ? f.contactDate.split('-').reverse().join('.') : <span className="text-red-700">не стоит</span>}
                            </td>
                            <td className="px-2 py-1 whitespace-nowrap">
                                {f.touchedToday ?? <span className="text-gray-400">—</span>}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
