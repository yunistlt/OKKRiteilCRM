'use client';

/** «Разбор вчера» рядом с планом: утренний разбор можно перечитать весь день. */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import HelpArticle from '@/components/help/HelpArticle';
import ReviewDayCalls from '@/components/calls/ReviewDayCalls';

type State = { date?: string; body?: string; note?: string };

/** Чей разбор открыт: руководитель смотрит день менеджера через ?as=. */
const reviewOf = () => (window.location.pathname.startsWith('/analytics')
    ? new URLSearchParams(window.location.search).get('as')
    : null);

export default function DayReviewButton() {
    const [busy, setBusy] = useState(false);
    const [shown, setShown] = useState<State | null>(null);

    useEffect(() => {
        if (!shown) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShown(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [shown]);

    const open = async () => {
        setBusy(true);
        try {
            // Руководитель проверяет день менеджера — разбор того же менеджера, что и план.
            const as = reviewOf();
            const res = await fetch(`/api/sales-rop/my-review${as ? `?as=${encodeURIComponent(as)}` : ''}`);
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Разбор не загрузился');
            setShown(data.review ?? { note: 'Разборов пока нет. Разбор появляется утром, если накануне были разговоры с расшифровкой.' });
        } catch (e: any) {
            setShown({ note: e?.message || 'Разбор не загрузился' });
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <button
                type="button"
                onClick={open}
                disabled={busy}
                title="Утренний разбор прошлого рабочего дня"
                className="text-[11px] font-semibold text-gray-300 underline hover:text-white disabled:opacity-50"
            >
                {busy ? 'Открываем…' : 'Разбор вчера'}
            </button>
            {shown && createPortal(
                <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-4" onClick={() => setShown(null)}>
                    <div
                        role="dialog"
                        aria-label="Разбор дня"
                        onClick={(e) => e.stopPropagation()}
                        className="flex max-h-[88vh] w-full max-w-3xl flex-col border border-gray-300 bg-white shadow-2xl"
                    >
                        <header className="flex shrink-0 items-center justify-between gap-4 bg-gray-900 px-5 py-3">
                            <h2 className="text-lg font-bold text-white">
                                Разбор дня{shown.date
                                    ? `: ${new Date(shown.date).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'long' })}`
                                    : ''}
                            </h2>
                            <button
                                type="button"
                                onClick={() => setShown(null)}
                                className="shrink-0 border border-white px-3 py-1.5 text-sm font-bold text-white hover:bg-white hover:text-gray-900"
                            >
                                ✕ Закрыть
                            </button>
                        </header>
                        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                            {shown.body ? <><HelpArticle content={shown.body} /><ReviewDayCalls as={reviewOf()} /></> : <p className="text-sm text-gray-600">{shown.note}</p>}
                        </div>
                    </div>
                </div>,
                document.body,
            )}
        </>
    );
}
