'use client';

/**
 * Счётчик «Моего дня» в шапке (просьба ОП 11.12.2026, Евгения Матвеева):
 * на сегодня / сделано / осталось — и когда откроются «Заказы». Стоит в той
 * же строке, что хлебные крошки и номер заказа, отдельной полосы нет, чтобы
 * не съедать место (владелец 11.12.2026). Шапка над рабочей областью, поэтому
 * счётчик виден и в открытой карточке заказа.
 *
 * Только у менеджера в «Работе по Моему дню». Числа — те же, по которым
 * открывается раздел «Заказы» (lib/sales-rop/now-rules.ts → dayProgressOf).
 */
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useAuth } from '@/components/auth/AuthProvider';
import { useDayProgress } from '@/components/sales-rop/useWorkMode';

import { isSalesManagerRole } from '@/lib/sales-roles';
export default function DayProgressBar() {
    const { user } = useAuth();
    const pathname = usePathname();
    const p = useDayProgress(isSalesManagerRole(user?.role), pathname);
    if (!p || p.total === 0) return null;

    const finished = p.planRead && p.left === 0;
    const pct = Math.round((p.done / p.total) * 100);
    const hint = finished
        ? 'План дня отработан — «Заказы» открыты'
        : p.planRead
            ? `«Заказы» откроются, когда останется 0`
            : 'Сначала прочитайте план дня в «Моём дне»';

    return (
        <Link
            href={finished ? '/orders' : '/analytics'}
            title={hint}
            data-ui-audit-zone="day-progress"
            className="ml-6 hidden shrink-0 items-center gap-3 text-xs text-gray-600 hover:text-gray-900 md:flex"
        >
            <span>План дня</span>
            <span className="h-1.5 w-24 overflow-hidden bg-gray-200" aria-hidden>
                <span className="block h-full bg-green-600" style={{ width: `${pct}%` }} />
            </span>
            <span className="whitespace-nowrap">
                Сделано <b className="tabular-nums text-green-700">{p.done}</b> из <b className="tabular-nums text-gray-900">{p.total}</b>
                {' · '}
                {finished
                    ? <b className="text-green-700">Заказы открыты</b>
                    : <>осталось <b className="tabular-nums text-blue-700">{p.left}</b></>}
            </span>
        </Link>
    );
}
