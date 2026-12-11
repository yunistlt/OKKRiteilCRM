'use client';

/**
 * Формат работы того, кто вошёл. Читается один раз на загрузку страницы и
 * делится между «Моим днём» и правой колонкой — без повторных запросов.
 */
import { useEffect, useState } from 'react';
import type { WorkMode } from '@/lib/sales-rop/work-mode';
import { dayProgressOf, type DayProgress } from '@/lib/sales-rop/now-rules';

export { dayProgressOf, type DayProgress };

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
 * Счётчик дня: на сегодня / сделано / осталось. Один на всё приложение —
 * его читают полоса над экраном и меню (замок «Заказов»).
 *
 * Нагрузка (ЗАКОН): с сервера берём при смене страницы и при возврате на
 * вкладку, не чаще раза в минуту; фонового опроса нет. На «Моём дне» числа
 * приходят вместе с самим днём (setDayProgress) — без лишнего запроса.
 */

let dayCache: { at: number; progress: DayProgress | null } | null = null;
const listeners = new Set<(p: DayProgress | null) => void>();

export function setDayProgress(progress: DayProgress | null) {
    dayCache = { at: Date.now(), progress };
    listeners.forEach((fn) => fn(progress));
}

function refreshDayProgress(force = false) {
    if (!force && dayCache && Date.now() - dayCache.at < 60_000) return;
    // Метку ставим сразу, чтобы два читателя на одной странице не спросили дважды.
    dayCache = { at: Date.now(), progress: dayCache?.progress ?? null };
    fetch('/api/sales-rop/now/mode?day=1', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => setDayProgress(d?.progress ?? null))
        .catch(() => {});
}

/** null — нет счётчика: не «Мой день» или ещё не прочитан. */
export function useDayProgress(enabled: boolean, pathname: string): DayProgress | null {
    const mode = useWorkMode(enabled);
    const active = enabled && mode === 'my_day';
    const [progress, setProgress] = useState<DayProgress | null>(dayCache?.progress ?? null);
    useEffect(() => {
        if (!active) { setProgress(null); return; }
        listeners.add(setProgress);
        if (dayCache) setProgress(dayCache.progress);
        refreshDayProgress();
        const onVisible = () => { if (!document.hidden) refreshDayProgress(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            listeners.delete(setProgress);
            document.removeEventListener('visibilitychange', onVisible);
        };
    }, [active, pathname]);
    return active ? progress : null;
}

/**
 * «Заказы» закрыты? Только в «Работе по Моему дню» и только пока задачи дня
 * не отработаны (владелец 10.12.2026).
 */
export function useOrdersLocked(enabled: boolean, pathname: string): boolean {
    const p = useDayProgress(enabled, pathname);
    return Boolean(p && !(p.planRead && p.left === 0));
}
