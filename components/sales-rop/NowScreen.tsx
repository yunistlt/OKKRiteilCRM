'use client';

/**
 * «Мой день → что делать сейчас» (решения владельца 10.12.2026,
 * docs/sales-rop/MY-DAY-NOW-PLAN.md).
 *
 * Сначала план дня — прочитать. Потом одна карточка: текущий заказ. План сбоку,
 * но перейти в другой заказ нельзя, пока текущий не отработан.
 *
 * Обновляется при открытии, после каждого действия и когда человек вернулся на
 * вкладку — без фонового опроса (ЗАКОН о нагрузке).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import OrderDetailsModal from '@/components/OrderDetailsModal';
import ClientCard from '@/app/components/ClientCard';
import { setNowLock } from '@/lib/sales-rop/now-lock';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { Suspense } from 'react';
import { formatRub } from '@/lib/format';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import { DuplicatesBar, useDuplicates } from '@/components/orders/DuplicatesBar';
import type { NowCard, NowDay, NowTask } from '@/lib/sales-rop/now';
import { publishNowDay } from '@/lib/sales-rop/now-day-store';
import { reloadIfStale } from '@/lib/stale-tab';
import { doneChecklist, MAIL_LATER_MINUTES } from '@/lib/sales-rop/now-rules';
import { AGENT_NAMES, DELEGATE_AGENTS, DELEGATE_MAX, DELEGATE_NOTE_MAX, delegateProblem, type DelegateAgent } from '@/lib/sales-rop/delegate-rules';
import { FormError } from '@/components/ui/FormError';
import { dayProgressOf, setDayProgress } from '@/components/sales-rop/useWorkMode';
import { TRAINER_OPEN_EVENT } from '@/components/training/Trainer';
import { TALK_PASSED_EVENT } from '@/components/training/TalkSteps';
import MyDayClient, { type DayTender } from '@/app/analytics/MyDayClient';

type View = (NowDay & { managers: Array<{ id: number; name: string }> }) | { needManager: true; managers: Array<{ id: number; name: string }> } | { trainingGate: true; managers: Array<{ id: number; name: string }> };

const BLOCK_ORDER = ['missed', 'mail', 'hot', 'new', 'work', 'postponed', 'tender', 'development'] as const;

function NowScreen() {
    const params = useSearchParams();
    const router = useRouter();
    const pathname = usePathname();
    const as = params.get('as');
    const clock = params.get('clock');

    const [view, setView] = useState<View | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    /**
     * Экран «Мой день» со статистикой поверх работы по карточкам: открывается
     * названием раздела в шапке (владелец 14.12.2026 — «кнопка Мой день не
     * активная»). Текущий заказ не отпускаем: вернуться — одной кнопкой.
     */
    const [overview, setOverview] = useState(false);
    /** На плане дня отмечены заказы — страницу сами не обновляем. */
    const pickedRef = useRef(false);

    const query = useCallback(() => {
        const q = new URLSearchParams();
        if (as) q.set('as', as);
        if (clock) q.set('clock', clock);
        const s = q.toString();
        return s ? `?${s}` : '';
    }, [as, clock]);

    const load = useCallback(async () => {
        setError(null);
        try {
            const res = await fetch(`/api/sales-rop/now${query()}`, { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'День не загрузился');
            // Вкладка открыта с прошлой сборки — берём свежую, пока план не прочитан.
            if (reloadIfStale(data, pickedRef.current)) return;
            setView(data);
            // Полоса-счётчик над экраном берёт числа отсюда, без своего запроса.
            // День в режиме проверки — чужой, счётчик не трогаем.
            if (!data.preview && Array.isArray(data.queue)) setDayProgress(dayProgressOf(data));
            // Панель «План на день» показывает тот же день — без своего запроса.
            if (Array.isArray(data.queue)) publishNowDay(data);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'День не загрузился');
        }
    }, [query]);

    useEffect(() => { load(); }, [load]);
    useEffect(() => () => publishNowDay(null), []);

    // Вернулся из карточки заказа — пересчитать, что сделано.
    useEffect(() => {
        const onVisible = () => { if (!document.hidden) load(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [load]);

    // Все оставшиеся заказы у Семёна или Василисы — ждём итогов: раз в минуту и
    // только на открытой вкладке (ЗАКОН о нагрузке: 3 человека × 1 запрос в минуту).
    const waitsDelegate = Boolean(view && 'queue' in view && view.planRead && !view.current && view.queue.some((c) => c.delegatedWait));
    useEffect(() => {
        if (!waitsDelegate) return;
        const timer = setInterval(() => { if (!document.hidden) load(); }, 60_000);
        return () => clearInterval(timer);
    }, [waitsDelegate, load]);

    // Прошёл тренировку «Разговор» — план дня появляется сразу.
    useEffect(() => {
        const onPassed = () => { void load(); };
        window.addEventListener(TALK_PASSED_EVENT, onPassed);
        return () => window.removeEventListener(TALK_PASSED_EVENT, onPassed);
    }, [load]);

    // Возвращает текст ошибки: кнопка показывает его у себя, рядом с действием,
    // а не только вверху экрана (владелец 11.12.2026: причина — подсказкой).
    const act = useCallback(async (body: Record<string, unknown>): Promise<string | null> => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/sales-rop/now${query()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Не сохранилось');
            await load();
            return null;
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Не сохранилось';
            setError(message);
            return message;
        } finally {
            setBusy(false);
        }
    }, [query, load]);

    const go = (patch: Record<string, string | null>) => {
        const q = new URLSearchParams(params.toString());
        for (const [k, v] of Object.entries(patch)) {
            if (v === null) q.delete(k); else q.set(k, v);
        }
        router.replace(`${pathname}?${q.toString()}`);
    };

    if (!view) {
        return <p className="p-6 text-sm text-gray-600">{error || 'Собираем день…'}</p>;
    }

    const managers = view.managers ?? [];

    if ('needManager' in view) {
        return (
            <div data-train="now-pick" className="mx-auto max-w-xl p-6">
                <h1 className="text-lg font-black text-gray-900">Что делать сейчас — проверка</h1>
                <p className="mt-2 text-sm text-gray-700">Выберите менеджера: откроется его день в режиме проверки. Ваши нажатия на его день не влияют.</p>
                <div className="mt-4 flex flex-wrap gap-2">
                    {managers.map((m) => (
                        <button key={m.id} type="button" onClick={() => go({ as: String(m.id) })} className="border border-gray-300 bg-white px-3 py-2 text-sm font-semibold hover:border-blue-600">
                            {m.name}
                        </button>
                    ))}
                </div>
            </div>
        );
    }

    if ('trainingGate' in view) {
        return (
            <div data-train="now-gate" className="mx-auto max-w-xl p-6">
                <h1 className="text-lg font-black text-gray-900">Сначала пройдите тренировку</h1>
                <p className="mt-2 text-sm text-gray-700">
                    Урок «Разговор»: ваши звонки, подготовка и учебный звонок с ИИ-клиентом. Попыток сколько угодно.
                    Пройдёте учебный звонок — план дня появится здесь сразу.
                </p>
                <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent(TRAINER_OPEN_EVENT, { detail: { lesson: 'talk' } }))}
                    className="mt-4 bg-blue-700 px-5 py-3 text-sm font-bold text-white hover:bg-blue-800"
                >
                    Начать урок «Разговор»
                </button>
            </div>
        );
    }

    const day = view;

    return (
        <div className="w-full px-4 py-3 md:px-6">
            {day.preview && (
                <PreviewBar
                    day={day}
                    managers={managers}
                    clock={clock}
                    busy={busy}
                    onManager={(id) => go({ as: String(id) })}
                    onClock={(c) => go({ clock: c })}
                    onReset={() => act({ kind: 'reset' })}
                    onSim={(kind) => day.current && act({ kind, orderId: day.current.orderId })}
                />
            )}

            {error && <FormError>{error}</FormError>}

            {!day.planRead ? (
                <PlanFirst day={day} busy={busy} onRead={() => act({ kind: 'plan_read' })} onChanged={load} pickedRef={pickedRef} />
            ) : overview ? (
                <DayOverview day={day} onResume={() => { setOverview(false); void load(); }} onSent={load} />
            ) : day.current ? (
                <WorkArea card={day.current} date={day.date} busy={busy} act={act} onRefresh={load} onSection={() => setOverview(true)} preview={day.preview} />
            ) : (
                <Waiting day={day} onSent={load} />
            )}
        </div>
    );
}

/**
 * «Мой день» со статистикой — как до работы по карточкам.
 *
 * Владелец 14.12.2026: тендеры дня отрабатываются одним письмом сразу по
 * нескольким заказам, а не по одному через «Дальше». Они — вкладка «Тендеры»
 * в «Моих задачах», где собраны все задачи дня. В режиме проверки письмо не
 * отправить: оно ушло бы настоящим клиентам.
 */
/** Тендеры дня без отработанных и без повторов: текущая карточка тоже может быть тендером. */
function tendersOf(day: NowDay): DayTender[] {
    const seen = new Set<string>();
    const out: DayTender[] = [];
    for (const c of [day.current, ...day.queue]) {
        if (!c || c.block !== 'tender' || c.done || !c.orderNumber || seen.has(c.orderNumber)) continue;
        seen.add(c.orderNumber);
        out.push({ orderNumber: c.orderNumber, client: c.client, amount: c.amount, statusName: c.statusName });
    }
    return out;
}

function DayOverview({ day, onResume, onSent }: { day: NowDay; onResume: () => void; onSent: () => void }) {
    const current = day.current;

    // Перейти в другой заказ по-прежнему нельзя, пока текущий не отработан.
    useEffect(() => {
        setNowLock(current && !current.ready ? current.orderNumber : null);
        return () => setNowLock(null);
    }, [current]);

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-l-4 border-blue-700 bg-blue-50 px-3 py-2 text-sm text-gray-900">
                <span>
                    {current
                        ? <>Сейчас в работе заказ <b>№{current.orderNumber}</b> — {current.client}</>
                        : 'Сейчас брать нечего — остальные заказы дня ждут своего времени.'}
                </span>
                <button type="button" onClick={onResume} className="bg-blue-700 px-5 py-2 text-sm font-bold text-white hover:bg-blue-800">
                    {current ? `Вернуться к заказу №${current.orderNumber}` : 'Вернуться к работе'}
                </button>
            </div>
            <MyDayClient nowDay={day} tenders={tendersOf(day)} tendersReadOnly={day.preview} onTenderSent={onSent} />
        </div>
    );
}

/**
 * Брать сейчас нечего. Если в дне остались заказы, показываем их и когда
 * каждый вернётся (владелец 11.12.2026: «Заказов на сейчас нет» при 17
 * оставшихся читалось как пустой день).
 */
function Waiting({ day, onSent }: { day: NowDay; onSent: () => void }) {
    const left = day.queue;
    // Все задачи сделаны — сводный экран, а не пустая страница с одной строкой
    // (владелец 23.12.2026). Придёт новая задача — откроется её карточка.
    if (!left.length) {
        return (
            <div data-train="now-waiting" className="space-y-4">
                <p className="border-l-4 border-green-700 bg-green-50 px-3 py-2 text-sm font-bold text-gray-900">План дня отработан.</p>
                <MyDayClient nowDay={day} tendersReadOnly={day.preview} onTenderSent={onSent} />
            </div>
        );
    }
    return (
        <div data-train="now-waiting" className="p-6">
            <p className="text-sm font-bold text-gray-900">Сейчас брать нечего. Остальные заказы дня ждут своего времени:</p>
            <ul className="mt-2 divide-y divide-gray-200 border border-gray-200 bg-white">
                {left.map((c) => (
                    <li key={c.key} className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2 text-sm">
                        <span>
                            №<OrderNumberLink number={c.orderNumber} from="my-day" className="font-bold text-blue-700 hover:underline" /> {c.client}
                        </span>
                        <span className="text-gray-700">{c.why ?? 'ждёт очереди'}</span>
                    </li>
                ))}
            </ul>
        </div>
    );
}

function PreviewBar(props: {
    day: NowDay;
    managers: Array<{ id: number; name: string }>;
    clock: string | null;
    busy: boolean;
    onManager: (id: number) => void;
    onClock: (c: string | null) => void;
    onReset: () => void;
    onSim: (kind: string) => void;
}) {
    const [custom, setCustom] = useState(props.clock ?? '');
    const c = props.day.current;
    return (
        <div className="mb-2 flex flex-wrap items-center gap-3 border border-dashed border-purple-400 bg-purple-50 px-3 py-2 text-xs text-purple-900">
            <b>Режим проверки</b>
            <span>Видно только руководителю. <b>Карточка заказа настоящая: «Сохранить» меняет заказ.</b></span>
            <label className="flex items-center gap-1">
                Менеджер:
                <select
                    value={props.day.managerId}
                    onChange={(e) => props.onManager(Number(e.target.value))}
                    className="border border-purple-300 bg-white px-1 py-0.5"
                >
                    {props.managers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
            </label>
            <span className="flex items-center gap-1">
                Часы:
                <button type="button" onClick={() => props.onClock(null)} className={`border px-1.5 py-0.5 ${!props.clock ? 'border-purple-700 bg-white font-bold' : 'border-purple-300'}`}>сейчас</button>
                {['09:30', '11:00', '14:30', '17:00'].map((c) => (
                    <button key={c} type="button" onClick={() => props.onClock(c)} className={`border px-1.5 py-0.5 ${props.clock === c ? 'border-purple-700 bg-white font-bold' : 'border-purple-300'}`}>{c}</button>
                ))}
                <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="чч:мм" className="w-14 border border-purple-300 px-1 py-0.5" />
                <button type="button" onClick={() => /^\d{1,2}:\d{2}$/.test(custom) && props.onClock(custom)} className="border border-purple-300 px-1.5 py-0.5">ок</button>
            </span>
            {c && !c.ready && (
                <span className="flex items-center gap-1">
                    Имитировать по №{c.orderNumber}:
                    {[['sim_call', 'разговор'], ['sim_note', 'итог'], ['sim_step', 'шаг'], ['no_answer', 'недозвон']].map(([k, label]) => (
                        <button key={k} type="button" disabled={props.busy} onClick={() => props.onSim(k)} className="border border-purple-300 px-1.5 py-0.5 hover:bg-white">{label}</button>
                    ))}
                </span>
            )}
            <button type="button" disabled={props.busy} onClick={props.onReset} className="ml-auto border border-purple-700 bg-white px-2 py-0.5 font-bold hover:bg-purple-100">
                Начать день заново
            </button>
        </div>
    );
}

/** «Василисе» / «Семёну» — для кнопок передачи. */
const AGENT_TO: Record<DelegateAgent, string> = { vasilisa: 'Василисе', semen: 'Семёну' };
const AGENT_OF: Record<DelegateAgent, string> = { vasilisa: 'Василисы', semen: 'Семёна' };
const AGENT_DOES: Record<DelegateAgent, string> = {
    vasilisa: 'Василиса позвонит клиентам',
    semen: 'Семён отправит письма от вашего имени, без вашего просмотра',
};

type DelegateReply = { accepted: string[]; refused: Array<{ orderNumber: string; reason: string }> };

/**
 * «Передать в работу» (владелец 23.12.2026): менеджер отмечает заказы
 * утреннего плана, Василиса звонит, Семён пишет. Итог — в комментарии заказа,
 * из дня заказ не уходит.
 */
function DelegateBar({ agents, orderIds, notes, onDone }: { agents: DelegateAgent[]; orderIds: number[]; notes: Record<number, string>; onDone: () => Promise<void> }) {
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [reply, setReply] = useState<(DelegateReply & { agent: DelegateAgent }) | null>(null);

    const send = async (agent: DelegateAgent) => {
        setSending(true);
        setError(null);
        setReply(null);
        try {
            const res = await fetch('/api/sales-rop/now/delegate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ agent, orderIds, notes: Object.fromEntries(orderIds.filter((id) => notes[id]?.trim()).map((id) => [id, notes[id].trim()])) }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Не получилось передать');
            setReply({ ...(data as DelegateReply), agent });
            await onDone();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Не получилось передать');
        } finally {
            setSending(false);
        }
    };

    const tooMany = orderIds.length > DELEGATE_MAX;
    return (
        <div className="sticky bottom-0 z-10 mt-4 border border-blue-700 bg-blue-50 px-3 py-2 text-sm text-gray-900">
            <div className="flex flex-wrap items-center gap-2">
                <span className="w-full font-bold">{orderIds.length ? `Отмечено заказов: ${orderIds.length}` : 'Отметьте заказы, чтобы передать их в работу'}</span>
                {agents.map((agent) => (
                    <button key={agent} type="button" disabled={sending || !orderIds.length || tooMany} onClick={() => void send(agent)} className="bg-blue-700 px-4 py-1.5 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                        {sending ? 'Передаём…' : `Передать ${AGENT_TO[agent]}`}
                    </button>
                ))}
            </div>
            <p className="mt-1 text-xs text-gray-700">{agents.map((a) => AGENT_DOES[a]).join('. ')}. Итог будет в комментарии заказа.</p>
            {tooMany && <p className="mt-1 font-semibold text-red-700">За один раз можно передать не больше {DELEGATE_MAX}.</p>}
            {error && <p className="mt-1 font-semibold text-red-700">{error}</p>}
            {reply && reply.accepted.length > 0 && <p className="mt-1 text-green-800">{AGENT_NAMES[reply.agent]}: принято заказов — {reply.accepted.length}.</p>}
            {reply && reply.refused.length > 0 && (
                <ul className="mt-1 text-red-700">
                    {reply.refused.map((r) => (
                        <li key={r.orderNumber}>№<OrderNumberLink number={r.orderNumber} from="my-day" className="font-bold underline" /> не передан: {r.reason}</li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/** Передан ли заказ и чем кончилось — строкой в списке и над карточкой. */
function DelegationLine({ card }: { card: NowCard }) {
    const d = card.delegation;
    if (!d) return null;
    const text = d.state === 'waiting' ? card.delegatedWait ?? `Передан: ${AGENT_NAMES[d.agent]}` : `${AGENT_NAMES[d.agent]}: ${d.text ?? 'готово'}`;
    return (
        <>
            <p className={`text-xs font-semibold ${d.state === 'done' ? 'text-green-800' : d.state === 'failed' ? 'text-red-700' : 'text-blue-800'}`}>{text}</p>
            {d.note && <p className="whitespace-pre-line text-xs text-gray-700">Ваш комментарий: {d.note}</p>}
        </>
    );
}

function PlanFirst({ day, busy, onRead, onChanged, pickedRef }: { day: NowDay; busy: boolean; onRead: () => void; onChanged: () => Promise<void>; pickedRef: { current: boolean } }) {
    const [picked, setPicked] = useState<Set<number>>(new Set());
    useEffect(() => {
        pickedRef.current = picked.size > 0;
        return () => { pickedRef.current = false; };
    }, [picked, pickedRef]);
    const [notes, setNotes] = useState<Record<number, string>>({});
    // Начали писать комментарий — заказ отмечаем сами, иначе текст никуда не уйдёт.
    const writeNote = (id: number, text: string) => {
        setNotes((prev) => ({ ...prev, [id]: text }));
        if (text.trim()) setPicked((prev) => new Set(prev).add(id));
    };
    // В режиме проверки передавать нельзя: звонок и письмо ушли бы настоящим клиентам.
    const agents = day.preview ? [] : DELEGATE_AGENTS.filter((a) => day.delegate?.[a]);
    const problemOf = (c: NowCard): string | null => {
        if (c.delegation && c.delegation.state !== 'failed') return 'уже передан';
        const problems = agents.map((a) => delegateProblem(c, a));
        return problems.some((p) => p === null) ? null : problems[0] ?? null;
    };
    const canPick = new Set(agents.length ? day.queue.filter((c) => problemOf(c) === null).map((c) => c.orderId) : []);
    const chosen = Array.from(picked).filter((id) => canPick.has(id));
    const toggle = (id: number) => setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    const groups = BLOCK_ORDER
        .map((b) => ({ block: b, items: day.queue.filter((c) => c.block === b) }))
        .filter((g) => g.items.length);
    return (
        <div data-train="now-plan" className="mx-auto max-w-3xl">
            {groups.length === 0 && <p className="mt-4 text-sm text-gray-600">На сегодня в плане заказов нет.</p>}
            {groups.map((g) => (
                <section key={g.block} className="mt-4">
                    <h2 className="border-b border-gray-200 pb-1 text-xs font-black uppercase tracking-widest text-gray-700">
                        {g.items[0].blockTitle} · {g.items.length}
                    </h2>
                    <ol className="divide-y divide-gray-100">
                        {g.items.map((c) => (
                            <li key={c.key} className="flex items-baseline justify-between gap-3 py-2">
                                {agents.length > 0 && (
                                    <input
                                        type="checkbox"
                                        aria-label={`Отметить заказ №${c.orderNumber}`}
                                        title={problemOf(c) ? `Не передать: ${problemOf(c)}` : 'Отметить, чтобы передать в работу'}
                                        disabled={problemOf(c) !== null}
                                        checked={picked.has(c.orderId) && problemOf(c) === null}
                                        onChange={() => toggle(c.orderId)}
                                        className="mt-0.5 h-4 w-4 shrink-0 self-start disabled:opacity-40"
                                    />
                                )}
                                <div className="min-w-0 flex-1">
                                    <p className="text-sm font-bold text-gray-900">
                                        {c.kind === 'doc' ? `${c.docWhat} · ` : ''}№{c.orderNumber} — {c.client}
                                    </p>
                                    <p className="text-xs text-gray-600">{c.statusName}{c.reason ? ` · ${c.reason.split('\n')[0]}` : ''}</p>
                                    <DelegationLine card={c} />
                                    {/* Совет ИИ-РОПа идёт ниже отдельным блоком — второй раз строкой не повторяем. */}
                                    {(c.origin ?? []).filter((line) => !line.startsWith('ИИ-РОП:') && line !== c.advice?.action).map((line) => <p key={line} className="text-xs text-gray-600">{line}</p>)}
                                    {c.brief && (
                                        <div className="mt-1 border-l-2 border-amber-500 pl-2 text-xs text-gray-900">
                                            {c.brief.what && <p><span className="font-bold">Что сделать: </span>{c.brief.what}</p>}
                                            {c.brief.why && <p><span className="font-bold">{c.advice?.action ? 'Почему: ' : 'О заказе: '}</span>{c.brief.why}</p>}
                                            <p className="text-gray-600">{c.brief.from}</p>
                                        </div>
                                    )}
                                    {agents.length > 0 && problemOf(c) === null && (
                                        <textarea
                                            rows={notes[c.orderId] ? 3 : 1}
                                            maxLength={DELEGATE_NOTE_MAX}
                                            value={notes[c.orderId] ?? ''}
                                            onChange={(e) => writeNote(c.orderId, e.target.value)}
                                            aria-label={`Комментарий к заказу №${c.orderNumber}`}
                                            placeholder={`Комментарий для ${agents.map((a) => AGENT_OF[a]).join(' или ')}: что сказать клиенту`}
                                            className="mt-1.5 block w-full resize-y border border-gray-300 bg-white px-2 py-1 text-xs text-gray-900 placeholder:text-gray-500 focus:border-blue-700 focus:outline-none"
                                        />
                                    )}
                                </div>
                                <span className="shrink-0 text-sm tabular-nums text-gray-800">{formatRub(c.amount)}</span>
                            </li>
                        ))}
                    </ol>
                </section>
            ))}
            {agents.length > 0 && groups.length > 0 && <DelegateBar agents={agents} orderIds={chosen} notes={notes} onDone={onChanged} />}
            <button type="button" data-train="now-plan-read" disabled={busy} onClick={onRead} className="mt-6 bg-blue-700 px-5 py-3 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                Ознакомилась, начать работу
            </button>
        </div>
    );
}

/**
 * «Не дозвонились» (владелец 14.12.2026): активна, только когда ОКК видит в
 * Телфине исходящий звонок клиенту без разговора после открытия карточки.
 * Нажали — появляется «Дальше», карточка вернётся по кругу.
 */
function NoAnswer({ card, busy, act, preview }: { card: NowCard; busy: boolean; act: (b: Record<string, unknown>) => Promise<string | null>; preview: boolean }) {
    const [note, setNote] = useState<string | null>(null);
    const gate = card.noAnswerGate;
    const allowed = preview || Boolean(gate?.allowed);
    return (
        <>
            <button
                type="button"
                disabled={busy || !allowed}
                onClick={() => { setNote(null); void act({ kind: 'no_answer', key: card.key, orderId: card.orderId || undefined }).then((err) => { if (err) setNote(err); }); }}
                className={allowed
                    ? 'border border-blue-700 bg-white px-2 py-0.5 text-sm font-bold text-blue-800 hover:bg-blue-100 disabled:opacity-50'
                    : 'border border-gray-300 bg-white px-2 py-0.5 text-sm font-bold text-gray-400'}
            >
                Не дозвонились
            </button>
            {!gate?.allowed && gate?.hint && (
                <span className="order-last w-full text-xs text-gray-700">{preview ? `У менеджера кнопка пока серая: ${gate.hint}` : gate.hint}</span>
            )}
            {note && <span className="order-last w-full text-xs font-semibold text-red-700">{note}</span>}
        </>
    );
}

/**
 * «Перезвонить позже»: менеджер выбирает время по своим часам, заказ уходит
 * и встаёт первым в это время (владелец 11.12.2026: после КП клиенту нужно
 * перезвонить сегодня, а дата следующего контакта — только на будущее).
 */
function CallLater({ card, date, busy, act }: { card: NowCard; date: string; busy: boolean; act: (b: Record<string, unknown>) => Promise<string | null> }) {
    const [open, setOpen] = useState(false);
    const [time, setTime] = useState('');
    const [note, setNote] = useState<string | null>(null);
    const gate = card.callLater;

    const submit = () => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(time);
        if (!m) { setNote('Выберите время'); return; }
        // Время — по Москве, а не по часам компьютера: у Матвеевой 11.12.2026
        // часы компьютера шли не по Москве, и заказы уехали на 19–21 ч.
        const hh = m[1].padStart(2, '0');
        if (gate && (`${hh}:${m[2]}` < gate.from || `${hh}:${m[2]}` >= gate.to)) {
            setNote(`Звонить можно с ${gate.from} до ${gate.to} по Москве`);
            return;
        }
        const at = new Date(`${date}T${hh}:${m[2]}:00+03:00`);
        // Прошло ли время, проверяет сервер: у руководителя в проверке часы подвинуты.
        setNote(null);
        void act({ kind: 'call_later', orderId: card.orderId, at: at.toISOString() }).then((err) => { if (err) setNote(err); });
    };

    // Кнопка — только после попыток по всем номерам клиента (владелец 11.12.2026).
    if (gate && !gate.allowed) {
        return (
            <div className="flex max-w-md flex-col items-end gap-1 text-right">
                <button type="button" disabled className="border border-gray-300 bg-white px-4 py-1.5 text-sm font-bold text-gray-400">
                    Перезвонить позже
                </button>
                <p className="text-xs text-gray-700">{gate.hint}</p>
                {gate.phones.length > 1 && (
                    <ul className="text-xs">
                        {gate.phones.map((p) => (
                            <li key={p.number} className={p.dialed ? 'text-green-800' : 'text-red-700'}>
                                {p.dialed ? '✓' : '✗'} {p.number}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        );
    }

    if (!open) {
        return (
            <button type="button" disabled={busy} onClick={() => setOpen(true)} className="border border-blue-700 bg-white px-4 py-1.5 text-sm font-bold text-blue-800 hover:bg-blue-50 disabled:opacity-50">
                Перезвонить позже
            </button>
        );
    }
    return (
        <div className="flex flex-wrap items-center justify-end gap-2 border border-blue-700 bg-white px-3 py-2">
            <span className="text-sm font-bold text-gray-900">Перезвонить сегодня в</span>
            <span className="text-xs text-gray-700">по Москве{gate ? `, с ${gate.from} до ${gate.to}` : ''}</span>
            <input type="time" min={gate?.from} max={gate?.to} value={time} autoFocus onChange={(e) => setTime(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} className="border border-gray-300 px-2 py-1 text-sm" />
            <button type="button" disabled={busy || !time} onClick={submit} className="bg-blue-700 px-4 py-1.5 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                Назначить
            </button>
            <button type="button" onClick={() => { setOpen(false); setNote(null); }} className="px-2 py-1.5 text-sm text-gray-700 hover:underline">
                Отмена
            </button>
            {note && <p className="w-full text-right text-sm font-semibold text-red-700">{note}</p>}
        </div>
    );
}

/**
 * Чего не хватает до «Дальше»: те же условия, что считает ОКК. Без этого
 * менеджер не понимает, почему кнопки нет (Елена, заказ 53362, 11.12.2026).
 */
function ToNext({ card, noAnswer }: { card: NowCard; noAnswer?: ReactNode }) {
    const list = doneChecklist(card);
    return (
        <div className="min-w-0 border-l-4 border-blue-700 bg-blue-50 px-3 py-1.5 text-sm text-gray-900 lg:max-w-[40%]">
            <p className="font-bold">{card.partial ? 'Можно «Дальше», но заказ вернётся в конец дня:' : 'До кнопки «Дальше»:'}</p>
            {card.rework && !card.ready && (
                <p className="text-amber-800">Заказ вернулся на доработку: теперь нужны все три пункта.</p>
            )}
            <ul>
                {list.map((x) => (
                    <li key={x.label} className={x.ok ? 'text-green-800' : 'text-red-700'}>
                        {x.ok ? '✓' : '✗'} {x.label}
                    </li>
                ))}
            </ul>
            {card.kind === 'call' && !card.byMail && !card.ready && (
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                    {noAnswer}
                    <span className="text-xs text-gray-700">
                        {card.missed
                            ? 'следующая попытка встанет сама, появится «Дальше»'
                            : 'заказ вернётся через 30 минут, появится «Дальше»'}
                    </span>
                </div>
            )}
        </div>
    );
}

/**
 * Почему задача поставлена — всегда видно над карточкой, даже со свёрнутыми
 * подсказками (владелец 15.12.2026: «чтобы девочки понимали»).
 */
function WhyInPlan({ card }: { card: NowCard }) {
    const lines = [...card.reason.split('\n'), ...(card.origin ?? [])].filter(Boolean)
        .map((line) => line.charAt(0).toUpperCase() + line.slice(1));
    if (!lines.length) return null;
    return (
        <div data-train="now-why" className="mb-2 border-l-4 border-amber-500 bg-amber-50 px-3 py-1.5 text-sm text-gray-900">
            <span className="font-bold">Почему в плане: </span>
            {lines.map((line, i) => (
                <span key={line}>{i > 0 && <span className="text-gray-500"> · </span>}{line}</span>
            ))}
            <DelegationLine card={card} />
        </div>
    );
}

/**
 * Подсказки над карточкой можно свернуть в одну строку — они занимали пол
 * экрана (Гордеева, заказ 900901, 11.12.2026). Выбор помнит браузер.
 */
const FOLD_KEY = 'now-hints-folded';

function useFolded(): [boolean, (v: boolean) => void] {
    const [folded, setFolded] = useState(false);
    useEffect(() => {
        try { setFolded(localStorage.getItem(FOLD_KEY) === '1'); } catch { /* приватный режим */ }
    }, []);
    const set = (v: boolean) => {
        setFolded(v);
        try { localStorage.setItem(FOLD_KEY, v ? '1' : '0'); } catch { /* приватный режим */ }
    };
    return [folded, set];
}

function FoldedHints({ card, duplicates, onOpen, noAnswer }: { card: NowCard; duplicates: number; onOpen: () => void; noAnswer?: ReactNode }) {
    const list = card.ready && !card.partial ? [] : doneChecklist(card);
    const left = list.filter((x) => !x.ok).length;
    return (
        <div className="flex flex-wrap items-center gap-x-3 border-l-4 border-blue-700 bg-blue-50 px-3 py-1 text-sm text-gray-900">
        {noAnswer}
        <button type="button" onClick={onOpen} className="flex flex-wrap items-center gap-x-3 text-left hover:underline">
            {list.length > 0 && (
                <span className={left ? 'text-red-700' : 'text-green-800'}>
                    До «Дальше»: {left ? `не сделано ${left} из ${list.length}` : 'всё сделано'}
                </span>
            )}
            {duplicates > 0 && <span className="font-semibold text-amber-800">Возможный дубль: {duplicates}</span>}
            <span className="text-blue-700 underline">Показать подсказки</span>
        </button>
        </div>
    );
}

/**
 * Рабочая область: сразу открытая карточка заказа. Кнопка «Дальше» появляется
 * только когда ОКК увидел действия: разговор, итог, следующий шаг или недозвон
 * (решения владельца 10.12.2026). До этого — только «Перезвонить позже».
 */
function WorkArea({ card, date, busy, act, onRefresh, onSection, preview }: { card: NowCard; date: string; busy: boolean; act: (b: Record<string, unknown>) => Promise<string | null>; onRefresh: () => void; onSection: () => void; preview: boolean }) {
    // «Письмо без ответа»: сначала письмо клиента и готовый ответ, заказ — по кнопке
    // (владелец 13.12.2026).
    const [showOrder, setShowOrder] = useState(false);
    useEffect(() => { setShowOrder(false); }, [card.key]);
    const mailView = card.byMail && !card.ready && !showOrder;
    const [height, setHeight] = useState<number>(600);
    // Почему не вышло — подсказкой у самой кнопки.
    const [nextError, setNextError] = useState<string | null>(null);
    useEffect(() => { setNextError(null); }, [card.key]);
    const frameRef = useRef<HTMLDivElement | null>(null);

    // Замок на панель плана: перейти можно только в текущий заказ.
    useEffect(() => {
        setNowLock(card.ready ? null : card.orderNumber);
        return () => setNowLock(null);
    }, [card.orderNumber, card.ready]);

    // ОКК сам видит действия менеджера: пересчёт раз в 20 с, только пока
    // вкладка открыта и заказ ещё не отработан (ЗАКОН о нагрузке: 3 человека ×
    // 3 запроса в минуту).
    useEffect(() => {
        // Неполное «Дальше» (2 из 3) — тоже пересчитываем: доделал третий пункт —
        // подсказка про возврат на доработку пропадает.
        if (card.ready && !card.partial) return;
        const timer = setInterval(() => { if (!document.hidden) onRefresh(); }, 20_000);
        return () => clearInterval(timer);
    }, [card.ready, card.partial, onRefresh]);

    // Похожие заказы у новой заявки — проверить на дубль до работы (владелец
    // 11.12.2026). Спрашиваем один раз на заказ, таймер выше их не трогает.
    const duplicates = useDuplicates(card.block === 'new' ? card.orderId : null);
    const [folded, setFolded] = useFolded();
    // «Не дозвонились» — прямо в блоке подсказок, а не отдельной кнопкой справа (владелец 14.12.2026).
    const noAnswer = !card.ready && card.kind === 'call' && !card.byMail
        ? <NoAnswer card={card} busy={busy} act={act} preview={preview} />
        : undefined;
    const hasHints = !card.ready || Boolean(card.partial) || duplicates.length > 0;

    // Карточка заказа встаёт до низа окна.
    useLayoutEffect(() => {
        const fit = () => {
            const top = frameRef.current?.getBoundingClientRect().top ?? 0;
            setHeight(Math.max(360, window.innerHeight - top - 12));
        };
        fit();
        window.addEventListener('resize', fit);
        return () => window.removeEventListener('resize', fit);
    }, [card.ready, card.key, duplicates.length, folded, card.reason, card.origin?.length]);

    return (
        <div>
            <WhyInPlan card={card} />
            {/* Подсказки и кнопки — одним рядом, а не друг под другом: сверху
                уходило пол экрана (Гордеева, заказ 900901, 11.12.2026). */}
            <div data-train="now-hints" className="mb-2 flex flex-wrap items-stretch gap-2 lg:flex-nowrap">
                {folded && hasHints ? (
                    <FoldedHints card={card} duplicates={duplicates.length} onOpen={() => setFolded(false)} noAnswer={noAnswer} />
                ) : (
                    <>
                        {(!card.ready || card.partial) && <ToNext card={card} noAnswer={noAnswer} />}
                        <DuplicatesBar list={duplicates} />
                    </>
                )}
                <div className="ml-auto flex shrink-0 flex-col items-end gap-1">
                    {/* Пропущенный звонок «Перезвонить позже» не откладывается: дозвон идёт по шагам сам. */}
                    {!card.ready && card.kind === 'call' && !card.missed && !card.mail && <CallLater key={card.key} card={card} date={date} busy={busy} act={act} />}
                    {card.ready && (
                        <button type="button" data-train="now-next" disabled={busy} onClick={() => { void act({ kind: 'next', key: card.key }).then(setNextError); }} className="bg-blue-700 px-8 py-2 text-base font-black text-white hover:bg-blue-800 disabled:opacity-50">
                            Дальше
                        </button>
                    )}
                    {card.ready && nextError && <p className="text-sm font-semibold text-red-700">{nextError}</p>}
                    {!folded && hasHints && (
                        <button type="button" onClick={() => setFolded(true)} className="px-1 text-sm text-blue-700 hover:underline">
                            Свернуть подсказки
                        </button>
                    )}
                </div>
            </div>
            {card.kind === 'task' && (
                <TaskPanel key={card.key} card={card} date={date} preview={preview} onChanged={onRefresh} />
            )}
            {card.byMail && !card.ready && (
                <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
                    {card.mail && (
                        <button type="button" disabled={busy} title={`Письмо вернётся через ${MAIL_LATER_MINUTES} минут`} onClick={() => { void act({ kind: 'call_later', key: card.key }).then(setNextError); }} className="border border-blue-700 bg-white px-4 py-1.5 text-sm font-bold text-blue-800 hover:bg-blue-50 disabled:opacity-50">
                            Отвечу позже
                        </button>
                    )}
                    <button type="button" onClick={() => setShowOrder((v) => !v)} className="border border-blue-700 bg-white px-4 py-1.5 text-sm font-bold text-blue-800 hover:bg-blue-50">
                        {showOrder ? 'К письму клиента' : 'Открыть заказ'}
                    </button>
                </div>
            )}
            {mailView ? (
                <MailReplyPanel key={card.key} orderNumber={card.orderNumber} preview={preview} onSent={onRefresh} />
            ) : (
            <div ref={frameRef} data-now-order-frame className="relative overflow-auto" style={{ height }}>
                {/* Развитие — разговор с клиентом, а не работа по заказу: открываем
                    карточку клиента. Задача привязана к его последнему заказу, а это
                    бывает и отменённый — отменённые в «Мой день» не попадают
                    (владелец 10.12.2026). */}
                {card.block === 'development' && card.clientCardId ? (
                    <ClientCard key={card.clientCardId} clientId={String(card.clientCardId)} />
                ) : card.missed && !card.orderId && card.clientCardId ? (
                    // Пропущенный без живого заказа — карточка клиента, а не
                    // отменённый заказ (владелец 14.12.2026). Новый номер —
                    // пустая карточка с номером: клиент, а не спам, — впишите название.
                    <ClientCard key={card.clientCardId} clientId={String(card.clientCardId)} />
                ) : card.missed && !card.orderId ? (
                    // Карточка не нашлась и не завелась — показываем, куда звонить.
                    <p className="p-6 text-sm text-gray-800">{card.reason}. Заказа по этому номеру нет — после разговора заведите заявку.</p>
                ) : (
                <OrderDetailsModal
                    key={card.orderId}
                    orderId={card.orderId}
                    isOpen
                    frameSelector="[data-now-order-frame]"
                    onClose={onRefresh}
                    onBackToSection={onSection}
                />
                )}
            </div>
            )}
        </div>
    );
}

/**
 * Окно задачи (владелец 14.12.2026, заказ 53399): заказ встал в день из-за
 * задачи в его карточке — менеджер работает с задачей прямо тут: выполнил,
 * перенёс на другой срок или поправил текст. Любое действие открывает
 * «Дальше»; звонок и письмо для этого не нужны. Та же правка во вкладке
 * «Задачи» заказа тоже засчитывается.
 */
function TaskPanel({ card, date, preview, onChanged }: { card: NowCard; date: string; preview: boolean; onChanged: () => void }) {
    const tasks = card.tasks ?? [];
    const [editId, setEditId] = useState<string | null>(null);
    const [mode, setMode] = useState<'move' | 'edit' | null>(null);
    const [dueDate, setDueDate] = useState('');
    const [dueTime, setDueTime] = useState('');
    const [title, setTitle] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const patch = async (body: Record<string, unknown>) => {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch(`/api/orders/${encodeURIComponent(card.orderNumber)}/tasks`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const out = await res.json().catch(() => null);
            if (!res.ok || !out?.ok) throw new Error('Задача не сохранилась — попробуйте ещё раз');
            setEditId(null);
            setMode(null);
            onChanged();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Задача не сохранилась');
        } finally {
            setSaving(false);
        }
    };

    const open = (t: NowTask, m: 'move' | 'edit') => {
        setEditId(t.id);
        setMode(m);
        setDueDate(t.dueDate && t.dueDate >= date ? t.dueDate : '');
        setDueTime(t.dueTime ?? '');
        setTitle(t.title);
        setError(null);
    };

    const due = (t: NowTask) => {
        if (!t.dueDate) return 'без срока';
        const d = t.dueDate.split('-').reverse().join('.');
        const late = t.dueDate < date && !t.done ? ' — просрочена' : '';
        return `срок ${d}${t.dueTime ? ` ${t.dueTime}` : ''}${late}`;
    };

    return (
        <section data-train="now-task" className="mb-2 border border-amber-500 bg-amber-50 px-3 py-2 text-sm text-gray-900">
            <p className="font-bold">Задача в карточке заказа — отработайте её: выполнена, перенесена или изменена</p>
            {preview && <p className="text-xs text-gray-700">Режим проверки — задачи меняет сам менеджер.</p>}
            {tasks.length === 0 && <p className="text-gray-700">Задач нет — откройте вкладку «Задачи» в заказе.</p>}
            <ul className="mt-1 space-y-1">
                {tasks.map((t) => (
                    <li key={t.id} className="flex flex-wrap items-center gap-2">
                        <span className={t.done ? 'text-green-800 line-through' : 'font-semibold'}>{t.title}</span>
                        <span className={t.dueDate && t.dueDate < date && !t.done ? 'text-red-700' : 'text-gray-700'}>· {t.done ? 'выполнена' : due(t)}</span>
                        {!t.done && editId !== t.id && (
                            <span className="ml-auto flex gap-2">
                                <button type="button" disabled={saving || preview} onClick={() => { void patch({ id: t.id, done: true }); }} className="bg-green-700 px-3 py-1 text-sm font-bold text-white hover:bg-green-800 disabled:opacity-50">
                                    Выполнена
                                </button>
                                <button type="button" disabled={saving || preview} onClick={() => open(t, 'move')} className="border border-blue-700 bg-white px-3 py-1 text-sm font-bold text-blue-800 hover:bg-blue-50 disabled:opacity-50">
                                    Перенести
                                </button>
                                <button type="button" disabled={saving || preview} onClick={() => open(t, 'edit')} className="border border-gray-400 bg-white px-3 py-1 text-sm font-bold text-gray-800 hover:bg-gray-50 disabled:opacity-50">
                                    Изменить
                                </button>
                            </span>
                        )}
                        {editId === t.id && mode === 'move' && (
                            <span className="ml-auto flex flex-wrap items-center gap-2">
                                <span>Новый срок</span>
                                <input type="date" min={date} value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="border border-gray-300 px-2 py-1" />
                                <input type="time" value={dueTime} onChange={(e) => setDueTime(e.target.value)} className="border border-gray-300 px-2 py-1" />
                                <button type="button" disabled={saving || !dueDate || dueDate < date} onClick={() => { void patch({ id: t.id, dueDate, dueTime: dueTime || null }); }} className="bg-blue-700 px-3 py-1 font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                                    Перенести
                                </button>
                                <button type="button" onClick={() => { setEditId(null); setMode(null); }} className="px-2 py-1 text-gray-700 hover:underline">Отмена</button>
                            </span>
                        )}
                        {editId === t.id && mode === 'edit' && (
                            <span className="ml-auto flex flex-wrap items-center gap-2">
                                <input value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} className="w-72 border border-gray-300 px-2 py-1" />
                                <button type="button" disabled={saving || !title.trim() || title.trim() === t.title} onClick={() => { void patch({ id: t.id, title: title.trim() }); }} className="bg-blue-700 px-3 py-1 font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                                    Сохранить
                                </button>
                                <button type="button" onClick={() => { setEditId(null); setMode(null); }} className="px-2 py-1 text-gray-700 hover:underline">Отмена</button>
                            </span>
                        )}
                    </li>
                ))}
            </ul>
            {error && <FormError>{error}</FormError>}
        </section>
    );
}

type MailReplyData = {
    letter: { from: string; fromName: string | null; subject: string; receivedAt: string; text: string };
    to: string;
    subjectText: string;
    needsAnswer: boolean;
    why: string | null;
    body: string;
    contactDate: string | null;
};

/**
 * Письмо клиента, пояснение ИИ-РОПа и готовый ответ. ОКК письмо не отправляет:
 * менеджер читает, при желании правит и жмёт «Отправить» (закон помощника —
 * письмо наружу не отменить). Если клиент о чём-то спрашивает, черновика нет:
 * отвечать по существу надо в заказе.
 */
function MailReplyPanel({ orderNumber, preview, onSent }: { orderNumber: string; preview: boolean; onSent: () => void }) {
    const [data, setData] = useState<MailReplyData | null | undefined>(undefined);
    const [body, setBody] = useState('');
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [sent, setSent] = useState<string | null>(null);
    const [foreign, setForeign] = useState<string | null>(null);
    // Одно нажатие — одно письмо: повтор с тем же ключом сервер не отправит.
    const clientKey = useRef(`now-mail-${orderNumber}-${Date.now()}`);

    useEffect(() => {
        let alive = true;
        fetch(`/api/sales-rop/now/mail-reply?order=${encodeURIComponent(orderNumber)}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : { reply: null }))
            .then((d) => { if (!alive) return; setData(d?.reply ?? null); setBody(d?.reply?.body ?? ''); })
            .catch(() => { if (alive) setData(null); });
        return () => { alive = false; };
    }, [orderNumber]);

    const send = async () => {
        if (!data || !body.trim()) return;
        setSending(true);
        setError(null);
        try {
            const html = body
                .split('\n')
                .map((line) => (line.trim() ? `<p>${line.replace(/</g, '&lt;')}</p>` : '<p>&nbsp;</p>'))
                .join('');
            const res = await fetch('/api/orders/send-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    orderNumber,
                    to: data.to,
                    subjectText: data.subjectText,
                    html,
                    force: true,
                    clientKey: clientKey.current,
                    allowForeignRecipient: Boolean(foreign),
                }),
            });
            const out = await res.json().catch(() => null);
            if (res.status === 409 && out?.error === 'foreign_recipient') {
                setForeign(out.message || 'Адрес не числится за клиентом этого заказа.');
                return;
            }
            if (!res.ok || !out?.ok) throw new Error(out?.message || out?.error || `Письмо не ушло (ошибка ${res.status})`);
            setSent(out.message || 'Письмо отправлено.');
            onSent();
        } catch (e: any) {
            setError(e?.message || 'Письмо не ушло');
        } finally {
            setSending(false);
        }
    };

    if (data === undefined) return <p className="p-4 text-sm text-gray-700">ИИ-РОП читает письмо клиента…</p>;
    if (data === null) {
        return <p className="border-l-4 border-amber-500 bg-amber-50 p-3 text-sm text-gray-900">Письмо клиента не нашлось — откройте заказ и ответьте из вкладки «Переписка».</p>;
    }
    const received = new Date(data.letter.receivedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

    return (
        <div className="grid gap-3 lg:grid-cols-2">
            <section className="border border-gray-300 bg-white p-4">
                <p className="text-xs text-gray-700">Письмо клиента · {received}</p>
                <p className="font-bold text-gray-900">{data.letter.fromName || data.letter.from} <span className="font-normal text-gray-700">&lt;{data.letter.from}&gt;</span></p>
                <p className="mb-2 text-sm text-gray-800">Тема: {data.letter.subject}</p>
                <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap font-sans text-sm text-gray-900">{data.letter.text || '(текст пустой)'}</pre>
            </section>
            <section className="border border-gray-300 bg-white p-4">
                {data.why && (
                    <p className={`mb-3 border-l-4 px-3 py-1.5 text-sm ${data.needsAnswer ? 'border-amber-500 bg-amber-50' : 'border-blue-700 bg-blue-50'} text-gray-900`}>
                        <span className="font-bold">ИИ-РОП: </span>{data.why}
                    </p>
                )}
                {data.needsAnswer ? (
                    <p className="text-sm text-gray-900">
                        Клиенту нужен ответ по существу — готовый текст тут не подойдёт. Нажмите «Открыть заказ» и ответьте во вкладке «Переписка».
                    </p>
                ) : sent ? (
                    <p className="border-l-4 border-green-700 bg-green-50 px-3 py-2 text-sm font-semibold text-green-900">{sent}</p>
                ) : (
                    <>
                        <p className="text-sm text-gray-800">Кому: {data.to}</p>
                        <p className="mb-2 text-sm text-gray-800">Тема: {data.subjectText}</p>
                        <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={14} className="w-full border border-gray-300 p-2 text-sm text-gray-900" />
                        {foreign && <p className="mt-1 text-sm font-semibold text-amber-800">{foreign} Нажмите «Отправить» ещё раз, если адрес верный.</p>}
                        {error && <FormError>{error}</FormError>}
                        <div className="mt-2 flex items-center justify-end gap-3">
                            {preview && <span className="text-xs text-gray-700">Режим просмотра — отправляет сам менеджер</span>}
                            <button type="button" disabled={sending || preview || !body.trim()} onClick={() => { void send(); }} className="bg-blue-700 px-6 py-2 text-base font-black text-white hover:bg-blue-800 disabled:opacity-50">
                                {sending ? 'Отправляем…' : 'Отправить'}
                            </button>
                        </div>
                    </>
                )}
            </section>
        </div>
    );
}

export default function NowScreenRoot() {
    return (
        <Suspense fallback={<p className="p-6 text-sm text-gray-600">Собираем день…</p>}>
            <NowScreen />
        </Suspense>
    );
}
