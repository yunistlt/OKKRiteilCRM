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
 *
 * Сборка идёт 3–4 секунды, поэтому последний собранный день хранится во
 * вкладке (`sessionStorage`): при перезагрузке страницы показывается он, без
 * новой сборки. Свежие цифры — кнопкой «Обновить». Время сборки видно в шапке.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import CallRecordingButton from '@/components/calls/CallRecordingButton';
import { formatRub } from '@/lib/format';

type PlanFact = { fact: number; dayPlan: number | null; planNow: number | null; normSource?: 'setting' | 'average' | null };

/** Заказ дня — как у менеджера на экране «Мой день». */
type Task = {
    key: string;
    orderId: number;
    orderNumber: string;
    client: string;
    clientCardId: number | null;
    amount: number;
    statusName: string;
    block: string;
    reason: string;
    current: boolean;
    done: boolean;
    doneBy: string | null;
};

type Focus = {
    orderId: number;
    orderNumber: string;
    client: string;
    amount: number;
    statusName: string;
    why: string;
    remarks: string[];
    daysSilent: number | null;
    contactDate: string | null;
    touchedToday: string | null;
};

type DayCall = {
    at: string;
    direction: string;
    durationSec: number;
    phone: string | null;
    orderNumber: string | null;
    orderGuessed: boolean;
    answered: boolean;
    recordingUrl: string | null;
};
type DayLetter = { at: string; to: string; subject: string; orderNumber: string | null };
type DayLead = { orderId: number; orderNumber: string; at: string; doneBy: string | null; waitingMinutes: number | null };

type ManagerDay = {
    managerId: number;
    name: string;
    tasks: PlanFact & { total: number; open: Task[]; done: Task[] };
    calls: PlanFact & { total: number; minutes: number; list: DayCall[] };
    letters: PlanFact & { list: DayLetter[]; basis: { total: number; workdays: number } | null };
    leads: PlanFact & { waiting: Array<{ orderId: number; orderNumber: string; minutes: number }>; list: DayLead[] };
    month: { target: number; fact: number; factPct: number; forecastPct: number; soldOrders: number };
    focus: Focus[];
};

type TeamDay = {
    date: string;
    dayShare: number;
    workday: { start: number; end: number };
    norms: { talks: number | null; letters: number | null; tasks: number | null; bigDeal: number };
    managers: ManagerDay[];
    voicebot: VoicebotDay | null;
};

type VoicebotDay = {
    enabled: boolean;
    calls: number;
    transferred: number;
    notClient: number;
    noAnswer: number;
    gptRub: number | null;
    list: Array<{ at: string; phone: string; client: string | null; orderId: number | null; orderNumber: string | null; manager: string | null; result: string; summary: string | null; gpt: { seconds: number; rub: number | null } | null; recordingUrl: string | null }>;
};

/** Звонок стоит рубли с копейками: без копеек короткие звонки были бы «0 ₽». */
const rubKop = (n: number) => `${n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`;
const minSec = (s: number) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`;

const num = (n: number) => n.toLocaleString('ru-RU');

/** Что раскрыто под строкой менеджера: его день целиком или одна цифра. */
type Panel = 'details' | 'tasks' | 'calls' | 'letters' | 'leads';

/** Время по заводским часам — как его видит менеджер. */
const time = (iso: string) =>
    new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Samara' });

const duration = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)} мин ${sec % 60} с` : `${sec} с`);

/** Цифра-кнопка: по щелчку раскрывает, из чего она сложилась. */
function NumButton({ active, onClick, title, children }: { active: boolean; onClick: () => void; title: string; children: React.ReactNode }) {
    return (
        <button
            type="button"
            onClick={onClick}
            title={title}
            className={`border-b border-dashed text-left hover:border-blue-700 ${active ? 'border-blue-700' : 'border-gray-400'}`}
        >
            {children}
        </button>
    );
}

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
function PlanFactCell({
    pf,
    unit,
    emptyNorm,
    extra,
    active,
    onOpen,
}: {
    pf: PlanFact;
    unit: string;
    emptyNorm?: string;
    extra?: React.ReactNode;
    active: boolean;
    onOpen: () => void;
}) {
    const width = pf.dayPlan ? Math.min(100, Math.round((pf.fact / Math.max(1, pf.dayPlan)) * 100)) : 0;
    const mark = pf.dayPlan && pf.planNow !== null ? Math.min(100, Math.round((pf.planNow / pf.dayPlan) * 100)) : null;

    return (
        <td className="border-b border-gray-200 px-3 py-2 align-top">
            <div className="flex items-baseline gap-1 tabular-nums">
                <NumButton active={active} onClick={onOpen} title="Из чего сложилась цифра">
                    <span className={`text-lg font-black ${tone(pf)}`}>{num(pf.fact)}</span>
                </NumButton>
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
            {extra && <div className="text-[11px] text-gray-500">{extra}</div>}
        </td>
    );
}

/** Последний собранный день — живёт, пока открыта вкладка. */
const SNAPSHOT_KEY = 'okk:team-day';

function readSnapshot(): { day: TeamDay; at: string } | null {
    try {
        const raw = sessionStorage.getItem(SNAPSHOT_KEY);
        const saved = raw ? JSON.parse(raw) : null;
        // Вчерашний снимок не показываем: это уже другой день.
        if (!saved?.day?.managers || saved.day.date !== new Date().toISOString().slice(0, 10)) return null;
        return saved;
    } catch {
        return null;
    }
}

export default function TeamDayClient() {
    const [day, setDay] = useState<TeamDay | null>(null);
    const [builtAt, setBuiltAt] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [open, setOpen] = useState<Map<number, Panel>>(new Map());

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const response = await fetch('/api/analytics/team-day');
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'День отдела не собрался');
            const at = new Date().toISOString();
            setDay(data);
            setBuiltAt(at);
            try {
                sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ day: data, at }));
            } catch {
                // Хранилище вкладки переполнено или закрыто — работаем без снимка.
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : 'День отдела не собрался');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const saved = readSnapshot();
        // День уже собран в этой вкладке — показываем его как есть. Пересборка
        // только кнопкой «Обновить» (владелец 23.12.2026): перезагрузка
        // страницы не должна каждый раз запускать сборку заново.
        if (saved) {
            setDay(saved.day);
            setBuiltAt(saved.at);
            setLoading(false);
            return;
        }
        load();
    }, [load]);

    const toggle = (id: number, panel: Panel = 'details') =>
        setOpen((prev) => {
            const next = new Map(prev);
            if (next.get(id) === panel) next.delete(id);
            else next.set(id, panel);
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
                    {builtAt && (
                        <span className="text-xs text-gray-500">
                            Собрано в {time(builtAt)}
                        </span>
                    )}
                    <Link href="/settings/sales-rop" className="text-xs font-semibold text-blue-700 hover:underline">
                        Нормы дня
                    </Link>
                    <button
                        type="button"
                        onClick={load}
                        disabled={loading}
                        className="flex items-center gap-2 border border-gray-900 bg-gray-900 px-5 py-2.5 text-sm font-black uppercase tracking-wide text-white hover:bg-blue-700 hover:border-blue-700 disabled:opacity-50"
                    >
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} /> {loading ? 'Обновляем…' : 'Обновить'}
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
                                const panel = open.get(m.managerId) ?? null;
                                const isOpen = panel === 'details';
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
                                            <PlanFactCell
                                                pf={m.tasks}
                                                unit="задач"
                                                emptyNorm="плана на сегодня нет"
                                                active={panel === 'tasks'}
                                                onOpen={() => toggle(m.managerId, 'tasks')}
                                            />
                                            <PlanFactCell
                                                pf={m.calls}
                                                unit="разговоров"
                                                active={panel === 'calls'}
                                                onOpen={() => toggle(m.managerId, 'calls')}
                                                extra={
                                                    <NumButton active={panel === 'calls'} onClick={() => toggle(m.managerId, 'calls')} title="Все звонки дня">
                                                        всего звонков {num(m.calls.total)} · {num(m.calls.minutes)} мин
                                                    </NumButton>
                                                }
                                            />
                                            <PlanFactCell
                                                pf={m.letters}
                                                unit="писем"
                                                active={panel === 'letters'}
                                                onOpen={() => toggle(m.managerId, 'letters')}
                                            />
                                            <td className="border-b border-gray-200 px-3 py-2 align-top">
                                                <div className="flex items-baseline gap-1 tabular-nums">
                                                    <NumButton active={panel === 'leads'} onClick={() => toggle(m.managerId, 'leads')} title="Заявки дня">
                                                        <span className={`text-lg font-black ${m.leads.waiting.length ? 'text-red-700' : 'text-green-700'}`}>
                                                            {num(m.leads.fact)}
                                                        </span>
                                                    </NumButton>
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
                                        {panel && (
                                            <tr>
                                                <td colSpan={6} className="border-b border-gray-300 bg-gray-50 px-3 py-3">
                                                    {panel === 'details' && <ManagerDetails m={m} />}
                                                    {panel === 'tasks' && <TasksBreakdown m={m} />}
                                                    {panel === 'calls' && <CallsBreakdown m={m} />}
                                                    {panel === 'letters' && <LettersBreakdown m={m} />}
                                                    {panel === 'leads' && <LeadsBreakdown m={m} />}
                                                </td>
                                            </tr>
                                        )}
                                    </Fragment>
                                );
                            })}
                            {day.voicebot && <VoicebotRow v={day.voicebot} />}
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
                                <tr key={t.key} className="border-b border-gray-100">
                                    <td className="px-2 py-1 whitespace-nowrap">№<OrderNumberLink number={t.orderNumber} from="my-day" /></td>
                                    <td className="px-2 py-1 whitespace-nowrap text-gray-500">{t.block}{t.current && <b className="ml-1 text-blue-700">· сейчас</b>}</td>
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
                            <span key={t.key}>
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
                            <td className="min-w-[220px] max-w-[380px] px-2 py-1 text-gray-600">
                                {f.why}
                                {f.remarks.map((r) => (
                                    <span key={r} className="block text-red-700">{r}</span>
                                ))}
                            </td>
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

function BreakdownTitle({ children }: { children: React.ReactNode }) {
    return <p className="mb-1 text-[11px] font-black uppercase tracking-widest text-gray-500">{children}</p>;
}

/** Откуда норма дня — чтобы цифру «за день» тоже можно было разложить. */
function NormLine({ pf, unit, basis }: { pf: PlanFact; unit: string; basis?: { total: number; workdays: number } | null }) {
    if (pf.dayPlan === null) return <p className="mb-2 text-xs text-gray-600">Норма на день не задана.</p>;
    let source = 'задана в «Нормах дня»';
    if (pf.normSource === 'average') {
        source = basis
            ? `среднее за 14 дней: ${num(basis.total)} ${unit} за ${num(basis.workdays)} раб. дн. = ${num(pf.dayPlan)} в день`
            : 'среднее в рабочий день за 14 дней, как в вечернем отчёте бота';
    }
    return (
        <p className="mb-2 text-xs text-gray-600">
            Норма {num(pf.dayPlan)} {unit} за день — {source}.
            {pf.planNow !== null && ` К этому часу — ${num(pf.planNow)}.`}
        </p>
    );
}

function TasksBreakdown({ m }: { m: ManagerDay }) {
    const rows = [...m.tasks.done, ...m.tasks.open];
    return (
        <div>
            <BreakdownTitle>
                Задачи дня — сделано {num(m.tasks.done.length)} из {num(m.tasks.total)}
            </BreakdownTitle>
            <p className="mb-2 text-xs text-gray-600">Те же заказы и в том же порядке, что у менеджера на экране «Мой день». Сделано — по тем же правилам, что у менеджера.</p>
            {rows.length === 0 ? (
                <p className="text-sm text-gray-600">Плана на сегодня нет.</p>
            ) : (
                <table className="w-full border-collapse bg-white text-xs">
                    <tbody>
                        {rows.map((t) => (
                            <tr key={t.key} className="border-b border-gray-100">
                                <td className="px-2 py-1 whitespace-nowrap">
                                    №<OrderNumberLink number={t.orderNumber} from="my-day" />
                                </td>
                                <td className="px-2 py-1 whitespace-nowrap text-gray-500">{t.block}{t.current && <b className="ml-1 text-blue-700">· сейчас</b>}</td>
                                <td className="max-w-[220px] truncate px-2 py-1 font-semibold" title={t.client}>{t.client}</td>
                                <td className="px-2 py-1 text-gray-600"><span className="line-clamp-2" title={t.reason}>{t.reason}</span></td>
                                <td className="px-2 py-1 text-right whitespace-nowrap tabular-nums">{formatRub(t.amount)}</td>
                                <td className={`px-2 py-1 whitespace-nowrap font-semibold ${t.done ? 'text-green-700' : 'text-red-700'}`}>
                                    {t.done ? `сделано${t.doneBy ? `: ${t.doneBy}` : ''}` : 'не сделано'}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

function CallsBreakdown({ m }: { m: ManagerDay }) {
    const list = m.calls.list ?? [];
    return (
        <div>
            <BreakdownTitle>
                Звонки дня — {num(m.calls.total)}, из них разговоров {num(m.calls.fact)} · {num(m.calls.minutes)} мин
            </BreakdownTitle>
            <NormLine pf={m.calls} unit="разговоров" />
            <p className="mb-2 text-xs text-gray-600">Разговор — звонок, где дозвонились. Минуты — сумма длительности разговоров.</p>
            {list.length === 0 ? (
                <p className="text-sm text-gray-600">Звонков сегодня не было.</p>
            ) : (
                <table className="w-full border-collapse bg-white text-xs">
                    <thead>
                        <tr className="bg-gray-50 text-left text-[10px] uppercase tracking-wide text-gray-500">
                            <th className="px-2 py-1.5">Время</th>
                            <th className="px-2 py-1.5">Направление</th>
                            <th className="px-2 py-1.5">Телефон</th>
                            <th className="px-2 py-1.5">Заказ</th>
                            <th className="px-2 py-1.5">Итог</th>
                            <th className="px-2 py-1.5 text-right">Длительность</th>
                            <th className="px-2 py-1.5">Запись</th>
                        </tr>
                    </thead>
                    <tbody>
                        {list.map((c, i) => (
                            <tr key={`${c.at}-${i}`} className="border-b border-gray-100">
                                <td className="px-2 py-1 whitespace-nowrap tabular-nums">{time(c.at)}</td>
                                <td className="px-2 py-1 whitespace-nowrap">{c.direction === 'incoming' ? 'входящий' : c.direction === 'outgoing' ? 'исходящий' : c.direction || '—'}</td>
                                <td className="px-2 py-1 whitespace-nowrap tabular-nums">
                                    {c.phone ?? '—'}
                                </td>
                                <td className="px-2 py-1 whitespace-nowrap">
                                    {c.orderNumber ? (
                                        <>
                                            №<OrderNumberLink number={c.orderNumber} from="my-day" />
                                            {c.orderGuessed && <span className="ml-1 text-gray-500">(по телефону клиента)</span>}
                                        </>
                                    ) : (
                                        <span className="text-gray-400">не привязан</span>
                                    )}
                                </td>
                                <td className={`px-2 py-1 whitespace-nowrap font-semibold ${c.answered ? 'text-green-700' : 'text-gray-500'}`}>
                                    {c.answered ? 'разговор' : 'не дозвонились'}
                                </td>
                                <td className="px-2 py-1 text-right whitespace-nowrap tabular-nums">{duration(c.durationSec)}</td>
                                <td className="px-2 py-1 whitespace-nowrap">
                                    {c.answered ? <CallRecordingButton url={c.recordingUrl} /> : null}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

function LettersBreakdown({ m }: { m: ManagerDay }) {
    const list = m.letters.list ?? [];
    return (
        <div>
            <BreakdownTitle>Письма клиентам — {num(list.length)}</BreakdownTitle>
            <NormLine pf={m.letters} unit="писем" basis={m.letters.basis} />
            <p className="mb-2 text-xs text-gray-600">Считаются письма, отправленные менеджером из ОКК. Автописьма системы не в счёт.</p>
            {list.length === 0 ? (
                <p className="text-sm text-gray-600">Писем сегодня не было.</p>
            ) : (
                <table className="w-full border-collapse bg-white text-xs">
                    <thead>
                        <tr className="bg-gray-50 text-left text-[10px] uppercase tracking-wide text-gray-500">
                            <th className="px-2 py-1.5">Время</th>
                            <th className="px-2 py-1.5">Заказ</th>
                            <th className="px-2 py-1.5">Кому</th>
                            <th className="px-2 py-1.5">Тема</th>
                        </tr>
                    </thead>
                    <tbody>
                        {list.map((l, i) => (
                            <tr key={`${l.at}-${i}`} className="border-b border-gray-100">
                                <td className="px-2 py-1 whitespace-nowrap tabular-nums">{time(l.at)}</td>
                                <td className="px-2 py-1 whitespace-nowrap">
                                    {l.orderNumber ? (
                                        <>№<OrderNumberLink number={l.orderNumber} from="my-day" panel="mail" /></>
                                    ) : (
                                        <span className="text-gray-400">—</span>
                                    )}
                                </td>
                                <td className="px-2 py-1 whitespace-nowrap">{l.to}</td>
                                <td className="px-2 py-1 text-gray-700"><span className="line-clamp-1" title={l.subject}>{l.subject}</span></td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

function LeadsBreakdown({ m }: { m: ManagerDay }) {
    const list = m.leads.list ?? [];
    return (
        <div>
            <BreakdownTitle>
                Заявки дня — обработано {num(m.leads.fact)} из {num(list.length)}
            </BreakdownTitle>
            <p className="mb-2 text-xs text-gray-600">
                Заявка обработана, если по ней сегодня был звонок, письмо, комментарий или она ушла из статуса новой заявки.
            </p>
            {list.length === 0 ? (
                <p className="text-sm text-gray-600">Заявок сегодня не приходило.</p>
            ) : (
                <table className="w-full border-collapse bg-white text-xs">
                    <thead>
                        <tr className="bg-gray-50 text-left text-[10px] uppercase tracking-wide text-gray-500">
                            <th className="px-2 py-1.5">Пришла</th>
                            <th className="px-2 py-1.5">Заказ</th>
                            <th className="px-2 py-1.5">Итог</th>
                        </tr>
                    </thead>
                    <tbody>
                        {list.map((l) => (
                            <tr key={l.orderId} className="border-b border-gray-100">
                                <td className="px-2 py-1 whitespace-nowrap tabular-nums">{time(l.at)}</td>
                                <td className="px-2 py-1 whitespace-nowrap">№<OrderNumberLink number={l.orderNumber} from="my-day" /></td>
                                <td className={`px-2 py-1 whitespace-nowrap font-semibold ${l.doneBy ? 'text-green-700' : 'text-red-700'}`}>
                                    {l.doneBy ? `обработана: ${l.doneBy}` : `ждёт ответа ${num(l.waitingMinutes ?? 0)} мин`}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

/** Василиса — ИИ-менеджер: перезванивает первой на пропущенные с новых номеров. */
function VoicebotRow({ v }: { v: VoicebotDay }) {
    const [open, setOpen] = useState(false);
    const stat = (value: number, label: string, tone = 'text-gray-900') => (
        <span className="flex items-baseline gap-1 tabular-nums">
            <span className={`text-lg font-black ${tone}`}>{num(value)}</span>
            <span className="text-xs text-gray-500">{label}</span>
        </span>
    );
    return (
        <Fragment>
            <tr className="hover:bg-gray-50">
                <td className="border-b border-gray-200 px-3 py-2 align-top">
                    <button
                        type="button"
                        onClick={() => setOpen((x) => !x)}
                        className="flex items-center gap-1 text-left font-bold text-gray-900 hover:text-blue-700"
                    >
                        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        Василиса
                    </button>
                    <p className="ml-5 text-[11px] text-gray-500">
                        ИИ-менеджер · {v.enabled ? 'включена' : <span className="font-semibold text-red-700">выключена</span>}
                    </p>
                </td>
                <td colSpan={5} className="border-b border-gray-200 px-3 py-2 align-top">
                    <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
                        <button type="button" onClick={() => setOpen((x) => !x)} className="hover:underline" title="Звонки Василисы за день">
                            {stat(v.list.length, 'звонков')}
                        </button>
                        {stat(v.calls, 'разговоров')}
                        {stat(v.transferred, 'соединила с менеджером', v.transferred ? 'text-green-700' : 'text-gray-900')}
                        {stat(v.notClient, 'не клиенты')}
                        {stat(v.noAnswer, 'не дозвонилась')}
                        {v.gptRub != null && (
                            <span className="flex items-baseline gap-1 tabular-nums" title="Голос GPT за день: сумма по звонкам ниже, без телефонии">
                                <span className="text-lg font-black text-gray-900">{rubKop(v.gptRub)}</span>
                                <span className="text-xs text-gray-500">голос GPT</span>
                            </span>
                        )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-gray-500">
                        перезванивает первой на пропущенные с новых номеров и обзванивает своих клиентов — в рабочее время клиента
                    </p>
                </td>
            </tr>
            {open && (
                <tr>
                    <td colSpan={6} className="border-b border-gray-300 bg-gray-50 px-3 py-3">
                        {v.list.length === 0 ? (
                            <p className="text-sm text-gray-600">Сегодня Василиса ещё не звонила.</p>
                        ) : (
                            <table className="w-full border-collapse text-sm">
                                <thead>
                                    <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500">
                                        <th className="px-2 py-1">Время</th>
                                        <th className="px-2 py-1">Телефон</th>
                                        <th className="px-2 py-1">Заказ</th>
                                        <th className="px-2 py-1">Менеджер</th>
                                        <th className="px-2 py-1">Итог</th>
                                        <th className="px-2 py-1">Что нужно клиенту</th>
                                        <th className="px-2 py-1 text-right">Голос GPT</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {v.list.map((c) => (
                                        <tr key={`${c.at}-${c.phone}`} className="border-t border-gray-200">
                                            <td className="px-2 py-1 tabular-nums">
                                                {new Date(c.at).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' })}
                                            </td>
                                            <td className="px-2 py-1 tabular-nums">
                                                {c.phone}
                                                {c.client && <span className="block text-[11px] text-gray-500">свой клиент: {c.client}</span>}
                                            </td>
                                            <td className="px-2 py-1">
                                                {c.orderNumber ? <>№<OrderNumberLink number={c.orderNumber} from="my-day" /></> : '—'}
                                            </td>
                                            <td className="px-2 py-1">{c.manager ?? '—'}</td>
                                            <td className="px-2 py-1">
                                                {c.result}
                                                <span className="block text-[11px]"><CallRecordingButton url={c.recordingUrl} /></span>
                                            </td>
                                            <td className="px-2 py-1 text-gray-700">{c.summary ?? '—'}</td>
                                            <td className="whitespace-nowrap px-2 py-1 text-right tabular-nums">
                                                {!c.gpt ? '—' : c.gpt.rub == null ? 'нет цены' : rubKop(c.gpt.rub)}
                                                {c.gpt && <span className="block text-[11px] text-gray-500">{minSec(c.gpt.seconds)}</span>}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                    </td>
                </tr>
            )}
        </Fragment>
    );
}
