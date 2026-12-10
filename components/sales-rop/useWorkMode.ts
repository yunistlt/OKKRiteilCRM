'use client';

/**
 * Формат работы того, кто вошёл. Читается один раз на загрузку страницы и
 * делится между «Моим днём» и правой колонкой — без повторных запросов.
 */
import { useEffect, useState } from 'react';
import type { WorkMode } from '@/lib/sales-rop/work-mode';

let cached: Promise<WorkMode> | null = null;

function fetchMode(): Promise<WorkMode> {
    if (!cached) {
        cached = fetch('/api/sales-rop/now/mode', { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : { mode: 'orders_list' }))
            .then((d) => (d?.mode === 'my_day' ? 'my_day' : 'orders_list'))
            .catch(() => 'orders_list' as WorkMode);
    }
    return cached;
}

/** null — ещё читается. */
export function useWorkMode(enabled = true): WorkMode | null {
    const [mode, setMode] = useState<WorkMode | null>(null);
    useEffect(() => {
        if (!enabled) return;
        let alive = true;
        fetchMode().then((m) => { if (alive) setMode(m); });
        return () => { alive = false; };
    }, [enabled]);
    return mode;
}
