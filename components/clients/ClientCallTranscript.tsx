'use client';

import { useState } from 'react';
import { FileText } from 'lucide-react';

/**
 * Расшифровка разговора в блоке «Звонки» карточки клиента.
 *
 * До нажатия — только кнопка, ни одного запроса. Текст берётся один раз по
 * нажатию и дальше просто сворачивается/разворачивается. Стоит в строке с
 * переносом (flex-wrap): раскрытый текст встаёт отдельной строкой во всю ширину.
 */
export default function ClientCallTranscript({ clientId, callId }: { clientId: string; callId: string }) {
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [text, setText] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    async function toggle() {
        if (open) {
            setOpen(false);
            return;
        }
        setOpen(true);
        if (text !== null || loading) return;

        setLoading(true);
        setError(null);
        try {
            const res = await fetch(
                `/api/clients/${encodeURIComponent(clientId)}/call-transcript?call=${encodeURIComponent(callId)}`,
            );
            const payload = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(payload.error || 'Не удалось загрузить расшифровку');
            setText(payload.transcript || '');
        } catch (e: any) {
            setError(e?.message || 'Не удалось загрузить расшифровку');
        } finally {
            setLoading(false);
        }
    }

    return (
        <>
            <button
                type="button"
                onClick={toggle}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-blue-700 hover:bg-blue-50"
                title="Прочитать расшифровку разговора"
            >
                <FileText className="h-3 w-3" />
                {open ? 'скрыть расшифровку' : 'расшифровка'}
            </button>
            {open && (
                <div className="basis-full whitespace-pre-wrap rounded border border-gray-200 bg-gray-50 px-3 py-2 text-[12px] leading-relaxed text-gray-800">
                    {loading && <span className="text-gray-500">Загружаю…</span>}
                    {error && <span className="text-red-600">{error}</span>}
                    {!loading && !error && text !== null && (text || <span className="text-gray-500">Расшифровка пустая.</span>)}
                </div>
            )}
        </>
    );
}
