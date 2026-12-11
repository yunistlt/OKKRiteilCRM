'use client';

/**
 * Последний собранный экраном «Мой день» день — панель плана берёт его
 * отсюда, а не спрашивает сервер второй раз (ЗАКОН о нагрузке: экран и так
 * обновляется раз в 20 с). Ушёл с экрана — панель снова читает сама.
 */
import { useEffect, useState } from 'react';
import type { NowDay } from '@/lib/sales-rop/now';

let latest: NowDay | null = null;
const listeners = new Set<() => void>();

export function publishNowDay(day: NowDay | null) {
    latest = day;
    listeners.forEach((fn) => fn());
}

export function useNowDay(): NowDay | null {
    const [value, setValue] = useState(latest);
    useEffect(() => {
        const fn = () => setValue(latest);
        listeners.add(fn);
        fn();
        return () => { listeners.delete(fn); };
    }, []);
    return value;
}
