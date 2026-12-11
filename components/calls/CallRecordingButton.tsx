'use client';

import { useState } from 'react';
import { Play } from 'lucide-react';

/**
 * Запись разговора в строке списка звонков.
 *
 * До нажатия — только кнопка: ни одного запроса за звуком. Плеер появляется
 * по нажатию и тянет запись через общий прокси `/api/proxy/audio`
 * (тип, куски для Safari, без кэша — всё там).
 */
export default function CallRecordingButton({ url }: { url: string | null | undefined }) {
    const [open, setOpen] = useState(false);

    if (!url) return <span className="text-gray-400">нет записи</span>;

    if (!open) {
        return (
            <button
                type="button"
                onClick={() => setOpen(true)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-blue-700 hover:bg-blue-50"
                title="Послушать запись разговора"
            >
                <Play className="h-3 w-3" />
                слушать
            </button>
        );
    }

    return (
        <audio
            controls
            autoPlay
            preload="none"
            className="h-7 w-56"
            src={`/api/proxy/audio?url=${encodeURIComponent(url)}`}
        />
    );
}
