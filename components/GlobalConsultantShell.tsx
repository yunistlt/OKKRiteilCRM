'use client';

import { useCallback, useState } from 'react';
import { usePathname } from 'next/navigation';
import OKKConsultantPanel from '@/components/OKKConsultantPanel';
import { ConsultantSelectionProvider, useConsultantSelection } from '@/components/consultant/ConsultantSelectionContext';
import { ConsultantScreenProvider } from '@/components/consultant/ConsultantScreenContext';
import DayPlanPanel from '@/components/sales-rop/DayPlanPanel';
import MorningPlanModal from '@/components/sales-rop/MorningPlanModal';
import { useMorningPlan } from '@/components/sales-rop/useMorningPlan';
import { useColumnWidth } from '@/components/consultant/useColumnWidth';
import { useDayPlan } from '@/components/sales-rop/DayPlanContext';
import { useAuth } from '@/components/auth/AuthProvider';
import { useWorkMode } from '@/components/sales-rop/useWorkMode';

import { isSalesManagerRole } from '@/lib/sales-roles';
/**
 * Экраны без правой колонки.
 *
 * «Мой день» — сам по себе рабочий стол: план и очередь там крупнее и полнее,
 * чем в узкой колонке, и дублировать их справа незачем (решение владельца
 * 01.10.2026).
 *
 * Штаб — кабинет владельца, и наставник там один: Тамара. План отдела продаж и
 * чат Семёна — инструменты менеджера, на этом экране они отнимали треть ширины
 * у схемы постов и карт разбора (решение владельца 13.10.2026).
 */
function hideConsultantPath(pathname: string, role?: string | null, myDayMode?: boolean): boolean {
    // «Работа по Моему дню» — работа в карточке заказа: план дня и Семён справа
    // нужны, как на любом рабочем экране (владелец 10.12.2026). «По Списку
    // заказов» и день отдела у руководителя — без колонки, как было.
    if (pathname.startsWith('/analytics/now')) return false;
    if (pathname === '/analytics' && isSalesManagerRole(role) && myDayMode) return false;
    return (
        pathname === '/login' ||
        pathname.startsWith('/analytics') ||
        pathname.startsWith('/shtab')
    );
}

function GlobalConsultantShellContent({ children }: { children: React.ReactNode }) {
    const pathname = usePathname();
    const { selectedOrder } = useConsultantSelection();
    const { open: planOpen, setOpen: setPlanOpen } = useDayPlan();
    // Утреннее окно: первый вход за день начинается с чтения плана.
    const { user } = useAuth();
    const role = user?.role ? String(user.role) : null;
    const myDayMode = useWorkMode(isSalesManagerRole(role) && pathname === '/analytics') === 'my_day';
    // Админу окно не показываем: план отдела он видит справа, а читать его
    // под таймером — дело менеджера и руководителя (владелец 23.12.2026).
    // Пока роль не загрузилась, тоже ждём — иначе окно успеет всплыть.
    const { morningPlan, markRead } = useMorningPlan(
        !role || role === 'admin' || hideConsultantPath(pathname, role, myDayMode),
    );
    // Ширину правой колонки человек тянет сам и она запоминается.
    const { width, startResize } = useColumnWidth();
    const hideConsultant = hideConsultantPath(pathname, role, myDayMode);
    // Разговор с Семёном ужимает план дня в плашку: в узкой колонке чат и план
    // не помещаются оба (просьба ОП 02.11.2026). Развернул план руками —
    // оставляем развёрнутым, пока сам не свернёт обратно.
    const [chatActive, setChatActive] = useState(false);
    const [planPinned, setPlanPinned] = useState(false);
    const planCollapsed = chatActive && !planPinned;
    const handleConversationChange = useCallback((active: boolean) => {
        setChatActive(active);
        if (!active) setPlanPinned(false);
    }, []);

    if (hideConsultant) {
        return <>{children}</>;
    }

    return (
        <div className="relative flex min-h-0 flex-1 overflow-hidden bg-white">
            {morningPlan && <MorningPlanModal plan={morningPlan} onClose={markRead} />}
            {/* На телефоне снизу плавают бургер меню и кнопка Семёна — оставляем под них место, чтобы не закрывали последнюю строку. */}
            {/* relative нужен, чтобы карточка заказа раскрывалась внутри рабочей
                области, а не поверх меню слева и чата Семёна справа. */}
            <div data-ui-audit="page-scroller" className="relative min-w-0 flex-1 overflow-auto border-r border-slate-200 bg-white pb-20 md:pb-0">
                {children}
            </div>
            {/* План дня всегда перед глазами: сверху план, снизу чат с Семёном.
                Закрыть его нельзя — это рабочий стол дня, а не уведомление
                (требование владельца 01.10.2026). */}
            <div
                className="relative hidden h-full min-h-0 shrink-0 flex-col md:flex"
                style={{ width, minWidth: width, maxWidth: width }}
            >
                {/* Полоска для перетаскивания: тянем колонку целиком — и план, и чат. */}
                <div
                    className="absolute inset-y-0 -left-1.5 z-20 hidden w-3 cursor-col-resize md:block"
                    onPointerDown={startResize}
                    aria-hidden="true"
                />
                <DayPlanPanel collapsed={planCollapsed} onExpand={() => setPlanPinned(true)} />
                <div className="flex min-h-0 flex-1 flex-col">
                    <OKKConsultantPanel
                        selectedOrder={selectedOrder}
                        stacked
                        onConversationChange={handleConversationChange}
                    />
                </div>
            </div>

            {/* На телефоне план показываем поверх: делить узкий экран пополам нечем. */}
            {planOpen && (
                <div className="fixed inset-x-0 bottom-0 top-14 z-[135] flex flex-col bg-white md:hidden">
                    <DayPlanPanel onClose={() => setPlanOpen(false)} />
                </div>
            )}
        </div>
    );
}

export default function GlobalConsultantShell({ children }: { children: React.ReactNode }) {
    return (
        <ConsultantScreenProvider>
            <ConsultantSelectionProvider>
                <GlobalConsultantShellContent>{children}</GlobalConsultantShellContent>
            </ConsultantSelectionProvider>
        </ConsultantScreenProvider>
    );
}