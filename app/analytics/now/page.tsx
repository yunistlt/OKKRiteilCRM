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
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import OrderDetailsModal from '@/components/OrderDetailsModal';
import { useSearchParams, useRouter } from 'next/navigation';
import { Suspense } from 'react';
import { formatRub } from '@/lib/format';
import type { NowCard, NowDay } from '@/lib/sales-rop/now';

type View = (NowDay & { managers: Array<{ id: number; name: string }> }) | { needManager: true; managers: Array<{ id: number; name: string }> };

const BLOCK_ORDER = ['hot', 'work', 'new', 'postponed', 'development', 'tender'] as const;

function NowScreen() {
    const params = useSearchParams();
    const router = useRouter();
    const as = params.get('as');
    const clock = params.get('clock');

    const [view, setView] = useState<View | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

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
            setView(data);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'День не загрузился');
        }
    }, [query]);

    useEffect(() => { load(); }, [load]);

    // Вернулся из карточки заказа — пересчитать, что сделано.
    useEffect(() => {
        const onVisible = () => { if (!document.hidden) load(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [load]);

    const act = useCallback(async (body: Record<string, unknown>) => {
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
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Не сохранилось');
        } finally {
            setBusy(false);
        }
    }, [query, load]);

    const go = (patch: Record<string, string | null>) => {
        const q = new URLSearchParams(params.toString());
        for (const [k, v] of Object.entries(patch)) {
            if (v === null) q.delete(k); else q.set(k, v);
        }
        router.replace(`/analytics/now?${q.toString()}`);
    };

    if (!view) {
        return <p className="p-6 text-sm text-gray-600">{error || 'Собираем день…'}</p>;
    }

    const managers = view.managers ?? [];

    if ('needManager' in view) {
        return (
            <div className="mx-auto max-w-xl p-6">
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
                />
            )}

            <header className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm text-gray-700">
                    <b className="text-gray-900">{day.managerName}</b> · {new Date(day.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })} · {day.clock} МСК
                </p>
                <span className={`px-2 py-1 text-xs font-bold ${day.phase === 'calls' ? 'bg-blue-50 text-blue-800' : 'bg-amber-50 text-amber-900'}`}>
                    {day.phase === 'calls'
                        ? `До ${day.callsUntil} — сначала звонки`
                        : `После ${day.callsUntil} — сначала документы`}
                </span>
            </header>

            {error && <p className="mb-3 border-l-4 border-red-600 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}

            {!day.planRead ? (
                <PlanFirst day={day} busy={busy} onRead={() => act({ kind: 'plan_read' })} />
            ) : day.current ? (
                <WorkArea card={day.current} day={day} busy={busy} act={act} onRefresh={load} />
            ) : (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
                    <div>
                        <AllDone day={day} />
                        <Stubs stubs={day.stubs} />
                    </div>
                    <SidePlan day={day} />
                </div>
            )}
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
}) {
    const [custom, setCustom] = useState(props.clock ?? '');
    return (
        <div className="mb-2 flex flex-wrap items-center gap-3 border border-dashed border-purple-400 bg-purple-50 px-3 py-2 text-xs text-purple-900">
            <b>Режим проверки</b>
            <span>Отметки и кнопки дня пишутся отдельно и на день менеджера не влияют. <b>Карточка заказа — настоящая: «Сохранить» меняет заказ.</b></span>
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
            <button type="button" disabled={props.busy} onClick={props.onReset} className="ml-auto border border-purple-700 bg-white px-2 py-0.5 font-bold hover:bg-purple-100">
                Начать день заново
            </button>
        </div>
    );
}

function PlanFirst({ day, busy, onRead }: { day: NowDay; busy: boolean; onRead: () => void }) {
    const groups = BLOCK_ORDER
        .map((b) => ({ block: b, items: day.queue.filter((c) => c.block === b) }))
        .filter((g) => g.items.length);
    return (
        <div className="mx-auto max-w-3xl">
            <p className="border-l-4 border-blue-600 bg-blue-50 px-3 py-2 text-sm text-blue-900">
                Это ваш план на сегодня. Прочитайте его — дальше система будет давать по одному заказу, в этом порядке.
            </p>
            {groups.length === 0 && <p className="mt-4 text-sm text-gray-600">На сегодня в плане заказов нет.</p>}
            {groups.map((g) => (
                <section key={g.block} className="mt-4">
                    <h2 className="border-b border-gray-200 pb-1 text-xs font-black uppercase tracking-widest text-gray-700">
                        {g.items[0].blockTitle} · {g.items.length}
                    </h2>
                    <ol className="divide-y divide-gray-100">
                        {g.items.map((c) => (
                            <li key={c.key} className="flex items-baseline justify-between gap-3 py-2">
                                <div className="min-w-0">
                                    <p className="text-sm font-bold text-gray-900">
                                        {c.kind === 'doc' ? `${c.docWhat} · ` : ''}№{c.orderNumber} — {c.client}
                                    </p>
                                    <p className="text-xs text-gray-600">{c.statusName}{c.reason ? ` · ${c.reason.split('\n')[0]}` : ''}</p>
                                    {c.why && <p className="text-xs font-semibold text-amber-800">{c.why}</p>}
                                </div>
                                <span className="shrink-0 text-sm tabular-nums text-gray-800">{formatRub(c.amount)}</span>
                            </li>
                        ))}
                    </ol>
                </section>
            ))}
            {day.excluded.length > 0 && (
                <section className="mt-4">
                    <h2 className="border-b border-gray-200 pb-1 text-xs font-black uppercase tracking-widest text-gray-500">
                        Убрано из плана — не работа менеджера · {day.excluded.length}
                    </h2>
                    <ul className="mt-1 text-xs text-gray-500">
                        {day.excluded.map((x) => <li key={x.orderNumber}>№{x.orderNumber} — {x.client} · {x.statusName}</li>)}
                    </ul>
                </section>
            )}
            <button type="button" disabled={busy} onClick={onRead} className="mt-6 bg-blue-700 px-5 py-3 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                Ознакомилась, начать работу
            </button>
        </div>
    );
}

/**
 * Рабочая область: сверху полоса «Сейчас» с отметками и кнопками, под ней —
 * сразу открытая карточка заказа (просьба владельца 10.12.2026: «надо сразу
 * открывать карточку заказа»), справа план дня под замком.
 */
function WorkArea({ card, day, busy, act, onRefresh }: { card: NowCard; day: NowDay; busy: boolean; act: (b: Record<string, unknown>) => Promise<void>; onRefresh: () => void }) {
    const [mode, setMode] = useState<'none' | 'cant' | 'doc' | 'hint'>('none');
    const [reason, setReason] = useState('');
    const [what, setWhat] = useState('счёт');
    const [urgent, setUrgent] = useState(false);
    const [cardOpen, setCardOpen] = useState(true);
    const [height, setHeight] = useState<number>(600);
    const frameRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => { setMode('none'); setReason(''); setUrgent(false); setCardOpen(true); }, [card.key]);

    // Карточка заказа встаёт ровно в блок под полосой — до низа окна.
    useLayoutEffect(() => {
        const fit = () => {
            const top = frameRef.current?.getBoundingClientRect().top ?? 0;
            setHeight(Math.max(360, window.innerHeight - top - 12));
        };
        fit();
        window.addEventListener('resize', fit);
        return () => window.removeEventListener('resize', fit);
    }, [mode, card.key]);

    const sim = day.preview;
    const docEventId = card.kind === 'doc' ? Number(card.key.split(':')[1]) : undefined;
    const firstLine = (card.reason || 'Связаться с клиентом').split('\n')[0];

    const checks = card.kind === 'call'
        ? [
            { ok: card.parts.action, label: card.byMail ? 'Ответ письмом' : 'Разговор', simKind: 'sim_call' },
            { ok: card.parts.note, label: 'Итог записан', simKind: 'sim_note' },
            { ok: card.parts.step, label: 'Следующий шаг', simKind: 'sim_step' },
        ]
        : [{ ok: card.parts.action, label: `${card.docWhat} отправлен письмом`, simKind: 'sim_email' }];

    return (
        <div>
            <section className="border border-gray-300 bg-white">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-gray-900 px-3 py-2 text-sm text-gray-200">
                    <span className="text-[11px] font-black uppercase tracking-widest text-gray-400">
                        Сейчас · {card.blockTitle}{card.kind === 'doc' ? ' · документ' : ''}
                    </span>
                    <span className="font-bold text-white">№{card.orderNumber} {card.client}</span>
                    <span className="font-bold tabular-nums text-white">{formatRub(card.amount)}</span>
                    {card.phone && <span>📞 {card.phone}</span>}
                    {card.clock.local
                        ? <span className={card.clock.open ? '' : 'font-bold text-red-300'}>у клиента {card.clock.local}{card.clock.open ? '' : ' — нерабочее время'}</span>
                        : <span className="text-gray-400">время клиента не известно</span>}
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
                    <button type="button" onClick={() => setMode(mode === 'hint' ? 'none' : 'hint')} className="min-w-0 max-w-full truncate text-left text-sm text-blue-900 hover:underline" title={card.reason}>
                        💡 {firstLine}{(card.reason.includes('\n') || card.advice) ? ' …' : ''}
                    </button>
                    {card.why && <span className="text-sm font-semibold text-amber-800">{card.why}</span>}
                </div>
                {mode === 'hint' && (
                    <div className="mx-3 mb-2 whitespace-pre-line border-l-4 border-blue-600 bg-blue-50 px-3 py-2 text-sm text-blue-950">
                        {card.reason}
                        {card.advice && (
                            <div className="mt-2 border-t border-blue-200 pt-2">
                                <p><b>Совет:</b> {card.advice.action}</p>
                                {card.advice.why && <p className="text-xs">Почему: {card.advice.why}</p>}
                                {card.advice.offer && <p className="text-xs">Предложить: {card.advice.offer}</p>}
                            </div>
                        )}
                    </div>
                )}
                <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 px-3 py-2">
                    <span className="text-[11px] font-black uppercase tracking-widest text-gray-500">Чтобы перейти дальше:</span>
                    {checks.map((c) => (
                        <span key={c.label} className={`flex items-center gap-1 border px-2 py-1 text-xs font-semibold ${c.ok ? 'border-green-600 bg-green-50 text-green-800' : 'border-gray-300 text-gray-700'}`}>
                            {c.ok ? '✓' : '○'} {c.label}
                            {sim && !c.ok && (
                                <button type="button" disabled={busy} onClick={() => act({ kind: c.simKind, orderId: card.orderId, docEventId })} className="ml-1 border border-dashed border-purple-500 px-1 text-[10px] font-normal text-purple-800 hover:bg-purple-50" title="Режим проверки: отметить без настоящего действия">
                                    имит.
                                </button>
                            )}
                        </span>
                    ))}
                    {card.noAnswers > 0 && <span className="text-xs font-semibold text-amber-800">недозвонов: {card.noAnswers}</span>}
                    <span className="ml-auto flex flex-wrap gap-2">
                        {card.kind === 'call' && (
                            <>
                                <button type="button" disabled={busy} onClick={() => act({ kind: 'no_answer', orderId: card.orderId })} className="border border-gray-400 bg-white px-3 py-1 text-sm font-bold hover:bg-gray-50">Недозвон</button>
                                <button type="button" disabled={busy} onClick={() => setMode(mode === 'doc' ? 'none' : 'doc')} className="border border-gray-400 bg-white px-3 py-1 text-sm font-bold hover:bg-gray-50">Нужен документ</button>
                            </>
                        )}
                        <button type="button" disabled={busy} onClick={() => setMode(mode === 'cant' ? 'none' : 'cant')} className="border border-gray-400 bg-white px-3 py-1 text-sm font-bold hover:bg-gray-50">Не могу сейчас</button>
                        <button type="button" disabled={busy} onClick={onRefresh} className="px-2 py-1 text-sm text-gray-600 hover:text-gray-900" title="Пересчитать отметки после работы в карточке">↻ Проверить</button>
                    </span>
                </div>

                {mode === 'cant' && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 bg-gray-50 px-3 py-2">
                        <input value={reason} onChange={(e) => setReason(e.target.value)} className="min-w-[280px] flex-1 border border-gray-300 px-2 py-1 text-sm" placeholder="Почему не можете сейчас — увидит РОП" />
                        <button type="button" disabled={busy || !reason.trim()} onClick={() => act({ kind: 'cant_now', orderId: card.orderId, reason })} className="bg-gray-900 px-3 py-1 text-sm font-bold text-white disabled:opacity-40">Отложить в конец очереди</button>
                    </div>
                )}

                {mode === 'doc' && (
                    <div className="flex flex-wrap items-center gap-3 border-t border-gray-200 bg-gray-50 px-3 py-2 text-sm">
                        {['счёт', 'КП', 'договор'].map((w) => (
                            <label key={w} className="flex items-center gap-1"><input type="radio" checked={what === w} onChange={() => setWhat(w)} /> {w}</label>
                        ))}
                        {what === 'счёт' && (
                            <label className="flex items-center gap-1"><input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} /> типовой товар, без расчёта — сразу</label>
                        )}
                        <span className="text-xs text-gray-500">{what === 'счёт' && urgent ? 'встанет первым' : `встанет в документы — после ${day.callsUntil}`}</span>
                        <button type="button" disabled={busy} onClick={() => act({ kind: 'doc_needed', orderId: card.orderId, what, urgent: what === 'счёт' && urgent })} className="bg-gray-900 px-3 py-1 font-bold text-white disabled:opacity-40">Добавить документ</button>
                    </div>
                )}
            </section>

            <div className="mt-2 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_280px]">
                <div ref={frameRef} data-now-order-frame className="relative border border-gray-200 bg-white" style={{ height }}>
                    {cardOpen ? (
                        <OrderDetailsModal
                            key={card.orderId}
                            orderId={card.orderId}
                            isOpen
                            frameSelector="[data-now-order-frame]"
                            onClose={() => { setCardOpen(false); onRefresh(); }}
                        />
                    ) : (
                        <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-gray-600">
                            <p>Карточка заказа закрыта. Отметки сверху обновлены.</p>
                            <button type="button" onClick={() => setCardOpen(true)} className="bg-blue-700 px-4 py-2 font-bold text-white hover:bg-blue-800">
                                Открыть карточку №{card.orderNumber}
                            </button>
                        </div>
                    )}
                </div>
                <div className="flex flex-col gap-3 overflow-y-auto" style={{ maxHeight: height }}>
                    <SidePlan day={day} />
                    <Stubs stubs={day.stubs} />
                </div>
            </div>
            <p className="mt-1 text-[11px] text-gray-500">{day.rule}</p>
        </div>
    );
}

function AllDone({ day }: { day: NowDay }) {
    const waiting = day.queue.length;
    return (
        <section className="border border-green-300 bg-green-50 p-6">
            <p className="text-lg font-black text-green-900">
                {waiting ? 'Сейчас брать нечего' : 'План дня выполнен'}
            </p>
            <p className="mt-1 text-sm text-green-900">
                {waiting
                    ? `Осталось ${waiting}: ждут возврата после недозвона или рабочего времени клиента.`
                    : `Отработано заказов: ${day.done.length}.`}
            </p>
        </section>
    );
}

function Stubs({ stubs }: { stubs: string[] }) {
    if (!stubs.length) return null;
    return (
        <div className="mt-4 border border-dashed border-amber-500 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <b>Пока не подключено:</b>
            <ul className="mt-1 list-disc pl-4">
                {stubs.map((s) => <li key={s}>{s}</li>)}
            </ul>
        </div>
    );
}

/** План сбоку: виден весь день, но перейти можно только в текущий заказ. */
function SidePlan({ day }: { day: NowDay }) {
    const total = day.queue.length + day.done.length;
    return (
        <aside className="border border-gray-200 bg-white">
            <header className="flex items-center justify-between bg-gray-900 px-3 py-2">
                <span className="text-[10px] font-black uppercase tracking-widest text-gray-300">План на день</span>
                <span className="text-xs text-gray-300">Осталось <b className="text-white">{day.queue.length}</b> из {total}</span>
            </header>
            <ol className="divide-y divide-gray-100">
                {day.queue.map((c, i) => {
                    const isCurrent = day.current?.key === c.key;
                    return (
                        <li key={c.key} className={`px-3 py-2 ${isCurrent ? 'bg-blue-50' : ''}`} title={isCurrent ? '' : 'Откроется, когда отработаете текущий заказ'}>
                            <div className="flex items-baseline justify-between gap-2">
                                <span className={`text-sm font-bold ${isCurrent ? 'text-blue-800' : 'text-gray-500'}`}>
                                    {i + 1}. {isCurrent ? '▶ ' : '🔒 '}{c.kind === 'doc' ? `${c.docWhat} · ` : ''}№{c.orderNumber}
                                </span>
                                <span className="shrink-0 text-xs tabular-nums text-gray-600">{formatRub(c.amount)}</span>
                            </div>
                            <p className="truncate text-xs text-gray-700">{c.client}</p>
                            <p className="text-[11px] text-gray-500">{c.blockTitle}</p>
                            {c.why && <p className="text-[11px] font-semibold text-amber-800">{c.why}</p>}
                        </li>
                    );
                })}
                {day.done.map((c) => (
                    <li key={c.key} className="bg-green-50/60 px-3 py-2">
                        <span className="text-sm font-bold text-gray-400 line-through">
                            {c.kind === 'doc' ? `${c.docWhat} · ` : ''}№{c.orderNumber}
                        </span>
                        <p className="text-[11px] font-semibold text-green-700">Отработан: {c.doneBy}</p>
                    </li>
                ))}
            </ol>
        </aside>
    );
}

export default function NowPage() {
    return (
        <Suspense fallback={<p className="p-6 text-sm text-gray-600">Собираем день…</p>}>
            <NowScreen />
        </Suspense>
    );
}
