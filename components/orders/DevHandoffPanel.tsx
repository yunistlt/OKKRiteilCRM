'use client';

/**
 * Разбуженный клиент развития в карточке заказа (решение владельца 13.12.2026).
 *
 *  • Менеджер ОП, которому передали: «Принять в работу» или «Потребности нет» с
 *    причиной. Заявка — только реальная потребность, а не задача перезвонить
 *    (владелец 30.12.2026): за неё платится премия.
 *  • Менеджер по развитию клиентов видит потребность и решение, но ничего не
 *    нажимает: карточка заказа у него только на просмотр (владелец 15.12.2026).
 *    Передаёт он самим созданием заказа из карточки клиента.
 *  • Решение по заявке окончательное, оспаривания нет (владелец 15.12.2026).
 */
import { useCallback, useEffect, useState } from 'react';

type Handoff = {
    state: 'handed' | 'accepted' | 'rejected';
    need: string | null;
    wokenBy: number;
    toManagerId: number;
    rejectReason: string | null;
};

const STATE_TEXT: Record<Handoff['state'], string> = {
    handed: 'передана, ждёт решения менеджера',
    accepted: 'принята в работу',
    rejected: 'отклонена: потребности нет',
};

export default function DevHandoffPanel({
    orderKey,
    viewerRole,
    viewerManagerId,
    onDone,
}: {
    orderKey: number | string;
    viewerRole?: string | null;
    viewerManagerId?: number | null;
    onDone?: () => void;
}) {
    const [handoff, setHandoff] = useState<Handoff | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [text, setText] = useState('');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<string | null>(null);

    const load = useCallback(async () => {
        const res = await fetch(`/api/orders/${orderKey}/dev-handoff`).catch(() => null);
        const payload = res && res.ok ? await res.json() : null;
        setHandoff(payload?.handoff ?? null);
        setLoaded(true);
    }, [orderKey]);

    useEffect(() => {
        void load();
    }, [load]);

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
            onDone?.();
        } catch (e: any) {
            setNote(String(e?.message || e));
        } finally {
            setBusy(false);
        }
    };

    if (!loaded || !handoff) return null;

    const receiver = (Number(viewerManagerId) === handoff.toManagerId || viewerRole === 'admin' || viewerRole === 'rop');

    return (
        <div data-train="dev-handoff" className="col-span-full rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm">
            <div className="font-semibold text-emerald-900">Клиент развития</div>

            {handoff && (
                <div className="mt-1 space-y-1 text-emerald-950">
                    <div>Заявка {STATE_TEXT[handoff.state]}.</div>
                    {handoff.need && <div>Потребность: {handoff.need}</div>}
                    {handoff.rejectReason && <div>Причина отклонения: {handoff.rejectReason}</div>}

                    {handoff.state === 'handed' && receiver && (
                        <div className="mt-2">
                            Принимайте, только если клиенту уже что-то нужно: понятно, какой товар и сколько. «Перезвонить позже»,
                            «может быть, в следующем году» — не заявка: отклоните и поставьте себе задачу на звонок.
                        </div>
                    )}
                    {handoff.state === 'handed' && receiver && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                            <button disabled={busy} onClick={() => send({ action: 'accept' })} className="rounded-lg bg-emerald-700 px-4 py-1.5 font-medium text-white disabled:opacity-50">
                                Принять в работу
                            </button>
                            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Почему это не заявка" className="min-w-[16rem] flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-1.5" />
                            <button disabled={busy} onClick={() => send({ action: 'reject', reason: text })} className="rounded-lg border border-emerald-700 px-4 py-1.5 text-emerald-800 disabled:opacity-50">
                                Потребности нет
                            </button>
                        </div>
                    )}
                </div>
            )}
            {note && <div className="mt-2 text-emerald-900">{note}</div>}
        </div>
    );
}
