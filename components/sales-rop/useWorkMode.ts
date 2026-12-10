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

/**
 * «Заказы» закрыты? Только в «Работе по Моему дню» и только пока задачи дня
 * не отработаны (владелец 10.12.2026). Проверка — при смене страницы, не чаще
 * раза в минуту (ЗАКОН о нагрузке).
 */
let dayCache: { at: number; done: boolean } | null = null;

export function useOrdersLocked(enabled: boolean, pathname: string): boolean {
    const mode = useWorkMode(enabled);
    const [locked, setLocked] = useState(false);
    useEffect(() => {
        if (!enabled || mode !== 'my_day') { setLocked(false); return; }
        if (dayCache && Date.now() - dayCache.at < 60_000) { setLocked(!dayCache.done); return; }
        let alive = true;
        fetch('/api/sales-rop/now/mode?day=1', { cache: 'no-store' })
            .then((r) => r.json())
            .then((d) => {
                const done = d?.dayDone !== false;
                dayCache = { at: Date.now(), done };
                if (alive) setLocked(!done);
            })
            .catch(() => { if (alive) setLocked(false); });
        return () => { alive = false; };
    }, [enabled, mode, pathname]);
    return locked;
}
