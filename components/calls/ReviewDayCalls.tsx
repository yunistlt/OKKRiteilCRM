'use client';

import { useState } from 'react';
import DayCallsTable, { type DayCallRow } from '@/components/calls/DayCallsTable';
import { FormError } from '@/components/ui/FormError';

/**
 * Под разбором дня: разговоры, по которым он написан, с записями. Запрос —
 * только по нажатию. `as` — чей день смотрит руководитель.
 */
export default function ReviewDayCalls({ as }: { as?: string | null }) {
    const [calls, setCalls] = useState<DayCallRow[] | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const load = async () => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/sales-rop/my-review?calls=1${as ? `&as=${encodeURIComponent(as)}` : ''}`);
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Разговоры не загрузились');
            setCalls(data.calls ?? []);
        } catch (e: any) {
            setError(e?.message || 'Разговоры не загрузились');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="mt-4 border-t border-gray-200 pt-3">
            {calls === null ? (
                <button type="button" onClick={load} disabled={busy} className="text-sm font-semibold text-blue-700 underline disabled:opacity-50">
                    {busy ? 'Загружаем…' : 'Послушать разговоры этого дня'}
                </button>
            ) : (
                <>
                    <p className="text-sm font-bold text-gray-900">Разговоры этого дня, время московское</p>
                    {calls.length ? <DayCallsTable calls={calls} timeZone="Europe/Moscow" /> : <p className="text-sm text-gray-600">Звонков за этот день нет.</p>}
                </>
            )}
            {error && <FormError>{error}</FormError>}
        </div>
    );
}
