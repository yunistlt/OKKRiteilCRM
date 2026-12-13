'use client';

/**
 * Разбуженный клиент развития в карточке заказа (решение владельца 13.12.2026).
 *
 *  • Менеджер по развитию клиентов: «Передать в работу» — что нужно клиенту и
 *    кому (или по общему правилу распределения).
 *  • Менеджер ОП, которому передали: «Принять в работу» или «Пустая заявка» с
 *    причиной.
 *  • Отклонённую менеджер развития может оспорить — разбирает ИИ-РОП, итог
 *    видят все.
 */
import { useCallback, useEffect, useState } from 'react';
import { isClientDevRole } from '@/lib/sales-roles';

type Handoff = {
    state: 'handed' | 'accepted' | 'rejected' | 'disputed';
    need: string | null;
    wokenBy: number;
    toManagerId: number;
    rejectReason: string | null;
    disputeNote: string | null;
    arbiterReason: string | null;
};

type Manager = { id: number; name: string };

const STATE_TEXT: Record<Handoff['state'], string> = {
    handed: 'передана, ждёт решения менеджера',
    accepted: 'принята в работу',
    rejected: 'отклонена как пустая',
    disputed: 'оспорена, на разборе у ИИ-РОПа',
};

export default function DevHandoffPanel({
    orderKey,
    orderManagerId,
    viewerRole,
    viewerManagerId,
    onDone,
}: {
    orderKey: number | string;
    orderManagerId?: number | string | null;
    viewerRole?: string | null;
    viewerManagerId?: number | null;
    onDone?: () => void;
}) {
    const [handoff, setHandoff] = useState<Handoff | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [need, setNeed] = useState('');
    const [text, setText] = useState('');
    const [managers, setManagers] = useState<Manager[]>([]);
    const [toManagerId, setToManagerId] = useState('');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<string | null>(null);

    const isDev = isClientDevRole(viewerRole);
    const ownOrder = isDev && Number(orderManagerId) === Number(viewerManagerId);

    const load = useCallback(async () => {
        const res = await fetch(`/api/orders/${orderKey}/dev-handoff`).catch(() => null);
        const payload = res && res.ok ? await res.json() : null;
        setHandoff(payload?.handoff ?? null);
        setLoaded(true);
    }, [orderKey]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        if (!ownOrder || handoff || managers.length) return;
        fetch('/api/okk/managers')
            .then((r) => r.json())
            .then((list) => setManagers(Array.isArray(list) ? list : []))
            .catch(() => null);
    }, [ownOrder, handoff, managers.length]);

    const send = async (body: Record<string, unknown>) => {
        setBusy(true);
        setNote(null);
        try {
            const res = await fetch(`/api/orders/${orderKey}/dev-handoff`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const payload = await res.json();
            if (!res.ok) throw new Error(payload.error || 'Не получилось');
            setHandoff(payload.handoff ?? null);
            setText('');
            if (payload.manager) setNote(`Передано: ${payload.manager}`);
            onDone?.();
        } catch (e: any) {
            setNote(String(e?.message || e));
        } finally {
            setBusy(false);
        }
    };

    if (!loaded) return null;
    if (!handoff && !ownOrder) return null;

    const receiver = handoff && (Number(viewerManagerId) === handoff.toManagerId || viewerRole === 'admin' || viewerRole === 'rop');
    const boss = viewerRole === 'admin' || viewerRole === 'rop';

    return (
        <div className="col-span-full rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm">
            <div className="font-semibold text-emerald-900">Клиент развития</div>

            {!handoff && ownOrder && (
                <div className="mt-2 space-y-2">
                    <p className="text-emerald-900">
                        Клиент назвал потребность? Заполните заказ этой продукцией и передайте менеджеру ОП — сделку ведёт он.
                    </p>
                    <textarea
                        value={need}
                        onChange={(e) => setNeed(e.target.value)}
                        placeholder="Что именно нужно клиенту: товар или категория"
                        className="w-full rounded-lg border border-emerald-200 bg-white px-3 py-2"
                        rows={2}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                        <select value={toManagerId} onChange={(e) => setToManagerId(e.target.value)} className="rounded-lg border border-emerald-200 bg-white px-2 py-1.5">
                            <option value="">Кому — по общему правилу распределения</option>
                            {managers
                                .filter((m) => Number(m.id) !== Number(viewerManagerId))
                                .map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                        </select>
                        <button
                            disabled={busy}
                            onClick={() => send({ action: 'handoff', need, toManagerId: toManagerId ? Number(toManagerId) : null })}
                            className="rounded-lg bg-emerald-700 px-4 py-1.5 font-medium text-white disabled:opacity-50"
                        >
                            Передать в работу
                        </button>
                    </div>
                </div>
            )}

            {handoff && (
                <div className="mt-1 space-y-1 text-emerald-950">
                    <div>Заявка {STATE_TEXT[handoff.state]}.</div>
                    {handoff.need && <div>Потребность: {handoff.need}</div>}
                    {handoff.rejectReason && <div>Причина отклонения: {handoff.rejectReason}</div>}
                    {handoff.disputeNote && <div>Возражение: {handoff.disputeNote}</div>}
                    {handoff.arbiterReason && <div>Итог разбора: {handoff.arbiterReason}</div>}

                    {handoff.state === 'handed' && receiver && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                            <button disabled={busy} onClick={() => send({ action: 'accept' })} className="rounded-lg bg-emerald-700 px-4 py-1.5 font-medium text-white disabled:opacity-50">
                                Принять в работу
                            </button>
                            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Почему заявка пустая" className="min-w-[16rem] flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-1.5" />
                            <button disabled={busy} onClick={() => send({ action: 'reject', reason: text })} className="rounded-lg border border-emerald-700 px-4 py-1.5 text-emerald-800 disabled:opacity-50">
                                Пустая заявка
                            </button>
                        </div>
                    )}

                    {handoff.state === 'rejected' && isDev && Number(viewerManagerId) === handoff.wokenBy && !handoff.arbiterReason && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Почему отклонение неверно" className="min-w-[16rem] flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-1.5" />
                            <button disabled={busy} onClick={() => send({ action: 'dispute', note: text })} className="rounded-lg border border-emerald-700 px-4 py-1.5 text-emerald-800 disabled:opacity-50">
                                Оспорить
                            </button>
                        </div>
                    )}

                    {handoff.state === 'disputed' && boss && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Решение по спору" className="min-w-[16rem] flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-1.5" />
                            <button disabled={busy} onClick={() => send({ action: 'settle', verdict: 'accepted', reason: text })} className="rounded-lg bg-emerald-700 px-3 py-1.5 text-white disabled:opacity-50">Засчитать</button>
                            <button disabled={busy} onClick={() => send({ action: 'settle', verdict: 'rejected', reason: text })} className="rounded-lg border border-emerald-700 px-3 py-1.5 text-emerald-800 disabled:opacity-50">Не засчитывать</button>
                        </div>
                    )}
                </div>
            )}
            {note && <div className="mt-2 text-emerald-900">{note}</div>}
        </div>
    );
}
