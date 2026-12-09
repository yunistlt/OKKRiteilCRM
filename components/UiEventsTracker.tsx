'use client';

/**
 * Журнал действий в интерфейсе: монтируется один раз в app/layout.tsx для
 * вошедшего человека. Сам ничего не рисует. Логика — lib/ui-events/tracker.ts,
 * отчёт — /settings/ui-events.
 */
import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { startUiEventsTracker, trackUiRoute } from '@/lib/ui-events/tracker';

export default function UiEventsTracker() {
    const pathname = usePathname();

    useEffect(() => {
        const stop = startUiEventsTracker(window.location.pathname);
        return stop;
    }, []);

    useEffect(() => {
        if (pathname) trackUiRoute(pathname);
    }, [pathname]);

    return null;
}
