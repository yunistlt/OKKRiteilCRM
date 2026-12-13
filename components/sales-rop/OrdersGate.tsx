'use client';

/**
 * «Работа по Моему дню»: раздел «Заказы» открывается только после того, как
 * все задачи дня отработаны (владелец 10.12.2026). До этого — обратно в
 * «Мой день». Карточку заказа по ссылке (?order=) не закрываем: ею открывается
 * текущий заказ и номера в Семёне.
 */
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '@/components/auth/AuthProvider';

import { isSalesManagerRole } from '@/lib/sales-roles';
export default function OrdersGate({ children }: { children: React.ReactNode }) {
    const { user } = useAuth();
    const router = useRouter();
    const params = useSearchParams();
    const isManager = isSalesManagerRole(user?.role);
    const opensCard = Boolean((params.get('order') || '').trim());
    const [allowed, setAllowed] = useState<boolean>(!isManager || opensCard);

    useEffect(() => {
        if (!isManager || opensCard) { setAllowed(true); return; }
        let alive = true;
        fetch('/api/sales-rop/now/mode?day=1', { cache: 'no-store' })
            .then((r) => r.json())
            .then((d) => {
                if (!alive) return;
                if (d?.mode === 'my_day' && d?.dayDone === false) router.replace('/analytics');
                else setAllowed(true);
            })
            .catch(() => { if (alive) setAllowed(true); });
        return () => { alive = false; };
    }, [isManager, opensCard, router]);

    return allowed ? <>{children}</> : null;
}
