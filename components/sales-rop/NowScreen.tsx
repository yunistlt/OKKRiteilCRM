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
import ClientCard from '@/app/components/ClientCard';
import { setNowLock } from '@/lib/sales-rop/now-lock';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { Suspense } from 'react';
import { formatRub } from '@/lib/format';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import type { DuplicateCandidate } from '@/lib/orders/duplicates';
import type { NowCard, NowDay } from '@/lib/sales-rop/now';
import { doneChecklist } from '@/lib/sales-rop/now-rules';
import { FormError } from '@/components/ui/FormError';
import { dayProgressOf, setDayProgress } from '@/components/sales-rop/useWorkMode';

type View = (NowDay & { managers: Array<{ id: number; name: string }> }) | { needManager: true; managers: Array<{ id: number; name: string }> };

const BLOCK_ORDER = ['hot', 'new', 'work', 'postponed', 'development', 'tender'] as const;

function NowScreen() {
    const params = useSearchParams();
    const router = useRouter();
    const pathname = usePathname();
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
            // Полоса-счётчик над экраном берёт числа отсюда, без своего запроса.
            // День в режиме проверки — чужой, счётчик не трогаем.
            if (!data.preview && Array.isArray(data.queue)) setDayProgress(dayProgressOf(data));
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
        router.replace(`${pathname}?${q.toString()}`);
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
                    onSim={(kind) => day.current && act({ kind, orderId: day.current.orderId })}
                />
            )}

            {error && <FormError>{error}</FormError>}

            {!day.planRead ? (
                <PlanFirst day={day} busy={busy} onRead={() => act({ kind: 'plan_read' })} />
            ) : day.current ? (
                <WorkArea card={day.current} busy={busy} act={act} onRefresh={load} />
            ) : (
                <p className="p-6 text-sm text-gray-700">Заказов на сейчас нет.</p>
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

function PlanFirst({ day, busy, onRead }: { day: NowDay; busy: boolean; onRead: () => void }) {
    const groups = BLOCK_ORDER
        .map((b) => ({ block: b, items: day.queue.filter((c) => c.block === b) }))
        .filter((g) => g.items.length);
    return (
        <div className="mx-auto max-w-3xl">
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
                                </div>
                                <span className="shrink-0 text-sm tabular-nums text-gray-800">{formatRub(c.amount)}</span>
                            </li>
                        ))}
                    </ol>
                </section>
            ))}
            <button type="button" disabled={busy} onClick={onRead} className="mt-6 bg-blue-700 px-5 py-3 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                Ознакомилась, начать работу
            </button>
        </div>
    );
}

/**
 * «Перезвонить позже»: менеджер выбирает время по своим часам, заказ уходит
 * и встаёт первым в это время (владелец 11.12.2026: после КП клиенту нужно
 * перезвонить сегодня, а дата следующего контакта — только на будущее).
 */
function CallLater({ card, busy, act }: { card: NowCard; busy: boolean; act: (b: Record<string, unknown>) => Promise<void> }) {
    const [open, setOpen] = useState(false);
    const [time, setTime] = useState('');
    const [note, setNote] = useState<string | null>(null);

    const submit = () => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(time);
        if (!m) { setNote('Выберите время'); return; }
        const at = new Date();
        at.setHours(Number(m[1]), Number(m[2]), 0, 0);
        // Прошло ли время, проверяет сервер: у руководителя в проверке часы подвинуты.
        setNote(null);
        act({ kind: 'call_later', orderId: card.orderId, at: at.toISOString() });
    };

    // Кнопка — только после попыток по всем номерам клиента (владелец 11.12.2026).
    const gate = card.callLater;
    if (gate && !gate.allowed) {
        return (
            <div className="flex max-w-md flex-col items-end gap-1 text-right">
                <button type="button" disabled className="border border-gray-300 bg-white px-5 py-3 text-base font-bold text-gray-400">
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
            <button type="button" disabled={busy} onClick={() => setOpen(true)} className="border border-blue-700 bg-white px-5 py-3 text-base font-bold text-blue-800 hover:bg-blue-50 disabled:opacity-50">
                Перезвонить позже
            </button>
        );
    }
    return (
        <div className="flex flex-wrap items-center justify-end gap-2 border border-blue-700 bg-white px-3 py-2">
            <span className="text-sm font-bold text-gray-900">Перезвонить сегодня в</span>
            <input type="time" value={time} autoFocus onChange={(e) => setTime(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} className="border border-gray-300 px-2 py-1 text-sm" />
            <button type="button" disabled={busy || !time} onClick={submit} className="bg-blue-700 px-4 py-1.5 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50">
                Назначить
            </button>
            <button type="button" onClick={() => { setOpen(false); setNote(null); }} className="px-2 py-1.5 text-sm text-gray-700 hover:underline">
                Отмена
            </button>
            {note && <span className="text-xs text-red-700">{note}</span>}
        </div>
    );
}

/**
 * Чего не хватает до «Дальше»: те же условия, что считает ОКК. Без этого
 * менеджер не понимает, почему кнопки нет (Елена, заказ 53362, 11.12.2026).
 */
function ToNext({ card }: { card: NowCard }) {
    const list = doneChecklist(card);
    return (
        <div className="border-l-4 border-blue-700 bg-blue-50 px-3 py-2 text-sm text-gray-900">
            <p className="font-bold">До кнопки «Дальше»:</p>
            <ul className="mt-1 space-y-0.5">
                {list.map((x) => (
                    <li key={x.label} className={x.ok ? 'text-green-800' : 'text-red-700'}>
                        {x.ok ? '✓' : '✗'} {x.label}
                    </li>
                ))}
            </ul>
            {card.kind === 'call' && !card.byMail && (
                <p className="mt-1 text-xs text-gray-700">Не дозвонились — заказ отложится сам, «Дальше» появится.</p>
            )}
        </div>
    );
}

/**
 * Рабочая область: сразу открытая карточка заказа. Кнопка «Дальше» появляется
 * только когда ОКК увидел действия: разговор, итог, следующий шаг или недозвон
 * (решения владельца 10.12.2026). До этого — только «Перезвонить позже».
 */
function WorkArea({ card, busy, act, onRefresh }: { card: NowCard; busy: boolean; act: (b: Record<string, unknown>) => Promise<void>; onRefresh: () => void }) {
    const [height, setHeight] = useState<number>(600);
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
        if (card.ready) return;
        const timer = setInterval(() => { if (!document.hidden) onRefresh(); }, 20_000);
        return () => clearInterval(timer);
    }, [card.ready, onRefresh]);

    // Похожие заказы у новой заявки — проверить на дубль до работы (владелец
    // 11.12.2026). Спрашиваем один раз на заказ, таймер выше их не трогает.
    const duplicates = useDuplicates(card.block === 'new' ? card.orderId : null);

    // Карточка заказа встаёт до низа окна.
    useLayoutEffect(() => {
        const fit = () => {
            const top = frameRef.current?.getBoundingClientRect().top ?? 0;
            setHeight(Math.max(360, window.innerHeight - top - 12));
        };
        fit();
        window.addEventListener('resize', fit);
        return () => window.removeEventListener('resize', fit);
    }, [card.ready, card.key, duplicates.length]);

    return (
        <div>
            {!card.ready && (
                <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                    <ToNext card={card} />
                    {card.kind === 'call' && <CallLater key={card.key} card={card} busy={busy} act={act} />}
                </div>
            )}
            <DuplicatesBar list={duplicates} />
            {card.ready && (
                <div className="mb-2 flex justify-end">
                    <button type="button" disabled={busy} onClick={() => act({ kind: 'next', key: card.key })} className="bg-blue-700 px-8 py-3 text-base font-black text-white hover:bg-blue-800 disabled:opacity-50">
                        Дальше
                    </button>
                </div>
            )}
            <div ref={frameRef} data-now-order-frame className="relative overflow-auto" style={{ height }}>
                {/* Развитие — разговор с клиентом, а не работа по заказу: открываем
                    карточку клиента. Задача привязана к его последнему заказу, а это
                    бывает и отменённый — отменённые в «Мой день» не попадают
                    (владелец 10.12.2026). */}
                {card.block === 'development' && card.clientCardId ? (
                    <ClientCard key={card.clientCardId} clientId={String(card.clientCardId)} />
                ) : (
                <OrderDetailsModal
                    key={card.orderId}
                    orderId={card.orderId}
                    isOpen
                    frameSelector="[data-now-order-frame]"
                    onClose={onRefresh}
                />
                )}
            </div>
        </div>
    );
}

function useDuplicates(orderId: number | null): DuplicateCandidate[] {
    const [list, setList] = useState<DuplicateCandidate[]>([]);
    useEffect(() => {
        setList([]);
        if (!orderId) return;
        let alive = true;
        fetch(`/api/orders/duplicates?orderId=${orderId}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : { candidates: [] }))
            .then((d) => { if (alive) setList(Array.isArray(d?.candidates) ? d.candidates : []); })
            .catch(() => {});
        return () => { alive = false; };
    }, [orderId]);
    return list;
}

/**
 * «Возможный дубль»: похожие незакрытые заказы за 30 дней — номер (ссылка в
 * новой вкладке), что совпало, статус и менеджер. Решает человек.
 */
function DuplicatesBar({ list }: { list: DuplicateCandidate[] }) {
    if (!list.length) return null;
    const shown = list.slice(0, 5);
    return (
        <div className="mb-2 border-l-4 border-amber-500 bg-amber-50 px-3 py-2 text-sm text-amber-950">
            <p className="font-bold">Возможный дубль — проверьте, прежде чем браться за заявку</p>
            <ul className="mt-1 space-y-0.5">
                {shown.map((d) => (
                    <li key={d.orderNumber}>
                        №<OrderNumberLink number={d.orderNumber} newTab className="font-semibold text-blue-700 hover:underline" />
                        {' '}— {d.matchedText} · {d.statusName}{d.manager ? ` · ${d.manager}` : ''}{d.client ? ` · ${d.client}` : ''}
                    </li>
                ))}
            </ul>
            {list.length > shown.length && (
                <p className="mt-0.5 text-xs">И ещё {list.length - shown.length} — спросите Семёна: «проверь на дубль».</p>
            )}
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
