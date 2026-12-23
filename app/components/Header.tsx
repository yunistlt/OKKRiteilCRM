'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useDayPlan } from '@/components/sales-rop/DayPlanContext';
import { useAuth } from '@/components/auth/AuthProvider';
import { isClientDevRole } from '@/lib/sales-roles';
import { resolvePageTitle } from '@/lib/nav';
import { useBreadcrumbs } from '@/components/ui/BreadcrumbsContext';
import DayProgressBar from '@/components/sales-rop/DayProgressBar';
import { TrainerButton } from '@/components/training/Trainer';
import type { TermOnScreen } from '@/lib/sales-rop/production-term';

export default function Header({ productionTerm = null }: { productionTerm?: TermOnScreen | null }) {
    const pathname = usePathname();
    // План дня открывается сам утром; кнопка нужна, чтобы вернуть его после закрытия.
    const { open: planOpen, setOpen: setPlanOpen } = useDayPlan();
    const { permissionRules, user } = useAuth();
    const { crumbs } = useBreadcrumbs();

    // Название подраздела — из меню (`lib/nav.ts`), а не из списка в шапке:
    // раньше на «Заказах», «Клиентах» и любом новом экране писалось
    // «Центр Управления».
    const getPageTitle = () => resolvePageTitle(pathname, permissionRules);

    useEffect(() => {
        document.title = getPageTitle();
    }, [pathname, permissionRules]);

    return (
        <header data-ui-audit-zone="header" className={`bg-white border-b border-border sticky top-0 z-50`}>
            <div className="px-6 flex justify-between items-center h-14 md:h-7">

                {/* Название раздела — первая крошка. Открытый поверх экран
                    добавляет свою, и по разделу можно вернуться назад. */}
                <h1 className="flex min-w-0 items-center gap-2 text-base md:text-sm font-bold uppercase tracking-tight text-foreground">
                    {crumbs.length > 0 && crumbs[0].back ? (
                        <button
                            type="button"
                            onClick={() => crumbs[0].back?.()}
                            className="shrink-0 uppercase text-blue-700 hover:underline"
                            title="Вернуться к списку"
                        >
                            {getPageTitle()}
                        </button>
                    ) : (
                        <span className="truncate">{getPageTitle()}</span>
                    )}
                    {crumbs.map((crumb, index) => (
                        <span key={`${crumb.label}-${index}`} className="flex min-w-0 items-center gap-2">
                            <span className="shrink-0 font-normal text-muted-foreground">/</span>
                            {index < crumbs.length - 1 && crumb.back ? (
                                <button
                                    type="button"
                                    onClick={() => crumb.back?.()}
                                    className="truncate uppercase text-blue-700 hover:underline"
                                >
                                    {crumb.label}
                                </button>
                            ) : (
                                <span className="truncate">{crumb.label}</span>
                            )}
                        </span>
                    ))}
                </h1>

                {/* Завести заказ руками — рядом с названием раздела.
                    Справа нельзя: там кнопка телефона (right-16) и панель звонка
                    шириной 320px, они бы её перекрывали во время разговора. */}
                {/* Менеджер по развитию заводит заказ из карточки клиента. */}
                {pathname === '/orders' && !isClientDevRole(user?.role) && (
                    <Link
                        href="/orders/new"
                        className="ml-4 shrink-0 bg-blue-600 px-3 py-1.5 md:py-0.5 text-xs font-black uppercase tracking-widest text-white hover:bg-blue-700"
                    >
                        + Новый заказ
                    </Link>
                )}

                {/* Тренажёр — у тех, для чьей роли есть курс (владелец 13.12.2026).
                    Слева, как «+ Новый заказ»: справа шапку перекрывает кнопка телефона. */}
                <div className="ml-4 shrink-0"><TrainerButton /></div>

                {/* Счётчик «Моего дня» — в строке крошек, не отдельной полосой. */}
                <DayProgressBar />

                {/* Срок нового заказа — тот же, что называет Василиса (владелец 23.12.2026).
                    Слева: справа шапку перекрывает кнопка телефона. На телефоне места нет. */}
                {productionTerm && (
                    <span
                        className="ml-4 hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground lg:inline"
                        title={`Ориентир по загрузке завода, расчёт от ${new Date(productionTerm.at).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' })}. Точный срок подтверждает производство.`}
                    >
                        Срок нового заказа: <b className="text-foreground">{productionTerm.text}</b>
                    </span>
                )}

                <div className="ml-auto flex items-center gap-2">
                {/* На рабочем месте план висит постоянно справа; кнопка нужна
                    только на телефоне, где он открывается поверх экрана. */}
                <button
                    type="button"
                    onClick={() => setPlanOpen(!planOpen)}
                    title="План на день"
                    className={`flex h-9 items-center gap-1.5 px-3 text-xs font-black uppercase tracking-widest md:hidden ${
                        planOpen ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'
                    }`}
                >
                    План дня
                </button>

                </div>
            </div>
        </header>
    );
}
