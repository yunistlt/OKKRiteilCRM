'use client';

/**
 * Передача заказа другому менеджеру — прямо в карточке.
 *
 * С 11.12.2026 (решение владельца) менеджер сам не переводит: выбрал, кому
 * передать, — всплывает окно Семёна с просьбой написать обоснование. Семён
 * сверяет его с базой и переводит или пишет «не согласовано, заказ остаётся
 * за вами». Отдельных кнопок нет. Админ и РОП переводят напрямую.
 */
import { useEffect, useState } from 'react';
import { useAuth } from '@/components/auth/AuthProvider';

type Manager = { id: number; name: string };

export default function ManagerTransfer({
    orderKey,
    currentManagerId,
    currentManagerName,
    locked = false,
    onDone,
}: {
    orderKey: number | string;
    currentManagerId?: number | string | null;
    currentManagerName?: string | null;
    /** Менять нельзя: менеджеру развития менеджера заказа ставит ОКК. */
    locked?: boolean;
    onDone?: () => void;
}) {
    const [open, setOpen] = useState(false);
    const [managers, setManagers] = useState<Manager[]>([]);
    const [toManagerId, setToManagerId] = useState('');
    const [reason, setReason] = useState('');
    const [saving, setSaving] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const { user } = useAuth();
    const direct = ['admin', 'rop'].includes(String((user as any)?.role ?? ''));

    useEffect(() => {
        if (!open || managers.length) return;
        fetch('/api/okk/managers')
            .then((r) => r.json())
            .then((list) => setManagers(Array.isArray(list) ? list : []))
            .catch(() => setNote('Список менеджеров не загрузился'));
    }, [open, managers.length]);

    const [semenOpen, setSemenOpen] = useState(false);
    const [verdict, setVerdict] = useState<{ ok: boolean; text: string } | null>(null);

    const reset = () => {
        setReason('');
        setToManagerId('');
        setOpen(false);
        setSemenOpen(false);
        setVerdict(null);
    };

    const submit = async () => {
        setSaving(true);
        setNote(null);
        try {
            const res = await fetch(`/api/orders/${orderKey}/transfer`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ toManagerId: Number(toManagerId), reason }),
            });
            const payload = await res.json();
            if (!res.ok) throw new Error(payload.error || 'Не удалось передать заказ');
            if (direct) {
                setNote(`Заказ передан: ${payload.manager}`);
                reset();
                onDone?.();
                return;
            }
            setVerdict({ ok: Boolean(payload.transferred), text: payload.answer });
            if (payload.transferred) onDone?.();
        } catch (e: any) {
            if (direct) setNote(e.message);
            else setVerdict({ ok: false, text: e.message });
        } finally {
            setSaving(false);
        }
    };

    const others = managers.filter((m) => String(m.id) !== String(currentManagerId ?? ''));
    const targetName = others.find((m) => String(m.id) === toManagerId)?.name ?? '';

    return (
        <div className="space-y-0.5">
            <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                <span>Менеджер</span>
                {!locked && <button
                    type="button"
                    onClick={() => (open ? reset() : setOpen(true))}
                    className="text-blue-600 hover:underline normal-case"
                >
                    {open ? 'Отменить' : 'Передать'}
                </button>}
            </div>
            <div className="border border-gray-200 bg-gray-50 px-2 py-1 text-sm text-gray-900">
                {currentManagerName || 'Не назначен'}
            </div>

            {open && !locked && (
                <div className="space-y-2 border border-gray-200 bg-white p-2">
                    <select
                        value={toManagerId}
                        onChange={(e) => {
                            setToManagerId(e.target.value);
                            // Менеджер сам не переводит: выбор — это просьба, её
                            // сразу подхватывает Семён (решение владельца 11.12.2026).
                            if (!direct && e.target.value) setSemenOpen(true);
                        }}
                        className="w-full border border-gray-300 px-2 py-1 text-sm"
                    >
                        <option value="">Кому передать</option>
                        {others.map((m) => (
                            <option key={m.id} value={m.id}>{m.name}</option>
                        ))}
                    </select>
                    {direct && (
                        <>
                            <textarea
                                value={reason}
                                onChange={(e) => setReason(e.target.value)}
                                rows={2}
                                placeholder="Почему передаёте"
                                className="w-full border border-gray-300 px-2 py-1 text-sm"
                            />
                            <button
                                type="button"
                                disabled={saving || !toManagerId || reason.trim().length < 10}
                                onClick={submit}
                                className="w-full bg-blue-600 px-2 py-1 text-sm text-white disabled:bg-gray-300"
                            >
                                {saving ? 'Передаём…' : 'Передать заказ'}
                            </button>
                        </>
                    )}
                </div>
            )}

            {note && <div className="text-xs text-gray-600">{note}</div>}

            {semenOpen && (
                <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 p-4">
                    <div className="w-full max-w-md space-y-3 bg-white p-4 shadow-xl">
                        <div className="text-sm font-semibold text-gray-900">Семён</div>
                        {!verdict ? (
                            <>
                                <div className="text-sm text-gray-700">
                                    Чтобы передать заказ менеджеру {targetName}, напишите обоснование.
                                </div>
                                <textarea
                                    autoFocus
                                    value={reason}
                                    onChange={(e) => setReason(e.target.value)}
                                    rows={3}
                                    placeholder="Например: постоянный клиент; дубль заказа № …; уже работала с этим клиентом"
                                    className="w-full border border-gray-300 px-2 py-1 text-sm"
                                />
                                <div className="flex justify-end gap-2">
                                    <button type="button" onClick={reset} className="px-3 py-1 text-sm text-gray-600 hover:underline">
                                        Отмена
                                    </button>
                                    <button
                                        type="button"
                                        disabled={saving || reason.trim().length < 10}
                                        onClick={submit}
                                        className="bg-blue-600 px-3 py-1 text-sm text-white disabled:bg-gray-300"
                                    >
                                        {saving ? 'Проверяю…' : 'Отправить'}
                                    </button>
                                </div>
                            </>
                        ) : (
                            <>
                                <div className={`border px-3 py-2 text-sm ${verdict.ok ? 'border-green-200 bg-green-50 text-green-900' : 'border-red-200 bg-red-50 text-red-900'}`}>
                                    {verdict.text}
                                </div>
                                <div className="flex justify-end">
                                    <button type="button" onClick={reset} className="bg-blue-600 px-3 py-1 text-sm text-white">
                                        Понятно
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
