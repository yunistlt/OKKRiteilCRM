'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useOrdersLocked } from '@/components/sales-rop/useWorkMode';
import { canAccessPathWithRules } from '@/lib/rbac';
import { ROLE_LABELS } from '@/lib/access-control';
import { useAuth } from '@/components/auth/AuthProvider';
import { resolveAvatarSrc } from '@/lib/profile/avatar';
import { NAV_GROUPS, type NavGroup } from '@/lib/nav';

import { isSalesManagerRole } from '@/lib/sales-roles';
const BUILD_SHA = process.env.NEXT_PUBLIC_BUILD_SHA || '';
const BUILD_TIME = process.env.NEXT_PUBLIC_BUILD_TIME || '';

export default function Sidebar() {
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const { user, permissionRules } = useAuth();
    const ordersLocked = useOrdersLocked(isSalesManagerRole(user?.role), pathname);
    /**
     * Свёрнуто ли меню — личная настройка человека, а не состояние страницы:
     * она переживает обновление и переезжает за ним на другой компьютер
     * (жалоба владельца 05.10.2026 — «не сохранилась настройка левого меню»).
     * Хранится там же, где колонки списков, — в личных настройках экрана.
     */
    const [isCollapsed, setIsCollapsed] = useState(false);
    /** Пока настройка не прочитана — не сохраняем, иначе затрём её по умолчанию. */
    const collapsedLoaded = useRef(false);

    useEffect(() => {
        let cancelled = false;
        void fetch('/api/settings/view?viewKey=sidebar')
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
                if (!cancelled && typeof data?.settings?.collapsed === 'boolean') {
                    setIsCollapsed(data.settings.collapsed);
                }
            })
            .catch(() => undefined)
            .finally(() => { collapsedLoaded.current = true; });
        return () => { cancelled = true; };
    }, []);

    const toggleCollapsed = () => {
        const next = !isCollapsed;
        setIsCollapsed(next);
        if (!collapsedLoaded.current) return;
        void fetch('/api/settings/view', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ viewKey: 'sidebar', settings: { collapsed: next } }),
        }).catch(() => undefined);
    };
    const [isMobileOpen, setIsMobileOpen] = useState(false);
    // Пункт, по которому только что кликнули: подсвечиваем сразу, не дожидаясь
    // серверного рендера следующей страницы (иначе кажется, что кнопка не работает).
    const [pendingHref, setPendingHref] = useState<string | null>(null);
    const avatarSrc = resolveAvatarSrc(user?.avatar_url);
    const displayName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || user?.username || 'User';
    const initials = `${user?.first_name?.[0] || ''}${user?.last_name?.[0] || ''}`.toUpperCase() || user?.username?.[0]?.toUpperCase() || 'U';

    // Close mobile sidebar on route change
    useEffect(() => {
        setIsMobileOpen(false);
        setPendingHref(null);
    }, [pathname, searchParams]);

    // Страховка: если переход завис (сеть/ошибка) — снять индикатор, чтобы меню не залипло
    useEffect(() => {
        if (!pendingHref) return;
        const timer = setTimeout(() => setPendingHref(null), 30000);
        return () => clearTimeout(timer);
    }, [pendingHref]);

    useEffect(() => {
        const handleOpenMobileSidebar = () => {
            setIsMobileOpen(true);
        };

        window.addEventListener('open-mobile-sidebar', handleOpenMobileSidebar);
        return () => window.removeEventListener('open-mobile-sidebar', handleOpenMobileSidebar);
    }, []);

    /**
     * Сколько оповещений человек ещё не прочитал. Спрашиваем нечасто: это
     * подсказка, а не рабочий экран.
     */
    const [unreadCount, setUnreadCount] = useState(0);
    useEffect(() => {
        if (!user) return;
        const load = () => {
            fetch('/api/notifications')
                .then((r) => (r.ok ? r.json() : null))
                .then((d) => { if (d) setUnreadCount(Number(d.unread ?? 0)); })
                .catch(() => undefined);
        };
        load();
        const timer = setInterval(load, 120_000);
        return () => clearInterval(timer);
    }, [user]);

    const groups: NavGroup[] = NAV_GROUPS;

    const visibleGroups = groups
        .map((group) => ({
            ...group,
            items: group.items.filter((item) => canAccessPathWithRules(user?.role, item.href.split('?')[0], permissionRules)),
        }))
        .filter((group) => group.items.length > 0);

    // Все пути пунктов меню — чтобы подсвечивать только самый специфичный (longest-prefix)
    const allTargetPaths = groups.flatMap((g) => g.items.map((i) => i.href.split('?')[0]));

    const isActive = (href: string) => {
        const [targetPath, targetQuery] = href.split('?');

        // Basic path segment matching
        let pathMatches = false;
        if (targetPath === '/') {
            pathMatches = pathname === '/';
        } else {
            pathMatches = pathname === targetPath || pathname.startsWith(targetPath + '/');
        }

        if (!pathMatches) return false;

        // Не подсвечивать родителя, если совпал более специфичный пункт
        // (напр. на /salary/settings активны должны быть только «Настройки мотивации», не «Зарплата ОП»).
        if (pathname !== targetPath) {
            const hasMoreSpecific = allTargetPaths.some(
                (p) => p !== targetPath && p.length > targetPath.length && (pathname === p || pathname.startsWith(p + '/')),
            );
            if (hasMoreSpecific) return false;
        }

        // If the item has a query string, it must match exactly
        if (targetQuery) {
            const params = new URLSearchParams(targetQuery);
            for (const [key, value] of Array.from(params.entries())) {
                if (searchParams.get(key) !== value) return false;
            }
            return true;
        }

        return true;
    };

    const handleNavClick = (event: React.MouseEvent<HTMLAnchorElement>, href: string) => {
        // ctrl/cmd/shift/alt-клик и не левая кнопка — открытие в новой вкладке, переход не начинается
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        if (isActive(href)) return; // уже на этой странице — переход не начнётся
        setPendingHref(href);
    };

    return (
        <>
            {/* Mobile Toggle Button (Floating) */}
            <button
                onClick={() => setIsMobileOpen(!isMobileOpen)}
                data-ui-audit-zone="sidebar"
                className="md:hidden fixed bottom-6 right-6 z-[110] flex h-12 w-12 items-center justify-center bg-blue-600 text-white text-2xl active:bg-blue-800"
                aria-label={isMobileOpen ? 'Закрыть меню' : 'Открыть меню'}
            >
                {isMobileOpen ? '✕' : '☰'}
            </button>

            {/* Mobile Overlay */}
            {isMobileOpen && (
                <div 
                    data-ui-audit-zone="sidebar"
                    className="md:hidden fixed inset-0 bg-black/60 backdrop-blur-sm z-[70] animate-in fade-in"
                    onClick={() => setIsMobileOpen(false)}
                />
            )}

            <aside data-ui-audit-zone="sidebar" className={`fixed md:sticky top-0 left-0 h-screen z-[120] flex flex-col bg-gray-900 text-white overflow-y-auto overflow-x-hidden border-r border-white/5 no-scrollbar
                ${isMobileOpen ? 'translate-x-0 w-72' : '-translate-x-full md:translate-x-0'}
                ${isCollapsed ? 'md:w-20' : 'md:w-72'}
            `}>
                {/* Logo Section */}
                <div className={`flex ${isCollapsed && !isMobileOpen ? 'px-3 py-5 flex-col items-center gap-3' : 'p-6 items-center justify-between'}`}>
                    <div className="min-w-0">
                        <Link href="/" className="text-xl font-black tracking-tighter text-blue-400 group">
                            OKK<span className="text-white group-hover:text-blue-200">{isCollapsed ? '' : 'CRM'}</span>
                        </Link>
                        {/* Номер сборки: по нему видно, дошло ли обновление до прода. */}
                        {BUILD_SHA && (
                            <p
                                className="mt-0.5 font-mono text-[10px] leading-none text-gray-500"
                                title={BUILD_TIME ? `Собрано ${new Date(BUILD_TIME).toLocaleString('ru-RU')}` : undefined}
                            >
                                {isCollapsed && !isMobileOpen ? BUILD_SHA : `сборка ${BUILD_SHA}`}
                            </p>
                        )}
                    </div>
                    <button 
                        onClick={toggleCollapsed}
                        className="hidden md:flex h-10 w-10 shrink-0 items-center justify-center border border-white/15 bg-white/15 text-white hover:bg-blue-500 hover:border-blue-300/40"
                        aria-label={isCollapsed ? 'Развернуть меню' : 'Свернуть меню'}
                    >
                        {isCollapsed ? '→' : '←'}
                    </button>
                </div>

                {/* Navigation Groups */}
                <nav className="flex-1 px-4 py-2 space-y-8 no-scrollbar">
                    {visibleGroups.map((group, gIdx) => (
                        <div key={gIdx} className="space-y-2">
                            {(!isCollapsed || isMobileOpen) && (
                                <h3 className="px-4 text-[10px] font-black uppercase tracking-widest text-white/30">
                                    {group.title}
                                </h3>
                            )}
                            <div className="space-y-1">
                                {group.items.map((item, iIdx) => {
                                    const pending = pendingHref === item.href;
                                    // Пока идёт переход — подсветка сразу переезжает на нажатый пункт
                                    const active = pendingHref ? pending : isActive(item.href);
                                    // «Работа по Моему дню»: «Заказы» закрыты, пока день не отработан.
                                    if (item.href === '/orders' && ordersLocked) {
                                        return (
                                            <div
                                                key={iIdx}
                                                aria-disabled="true"
                                                title="Активизируется после завершения работы по Моему дню"
                                                className="group relative flex cursor-not-allowed items-center gap-3 px-4 py-3 text-sm font-bold text-gray-600"
                                            >
                                                <span className="relative text-xl opacity-30 grayscale">{item.icon}</span>
                                                {(!isCollapsed || isMobileOpen) && (
                                                    <span className="min-w-0">
                                                        <span className="block truncate">{item.name}</span>
                                                        <span className="mt-0.5 block text-[10px] font-semibold leading-tight text-gray-400">Активизируется после завершения работы по Моему дню</span>
                                                    </span>
                                                )}
                                                {isCollapsed && !isMobileOpen && (
                                                    <div className="absolute left-full ml-4 px-2 py-1 bg-gray-800 text-white text-[10px] opacity-0 group-hover:opacity-100 pointer-events-none whitespace-nowrap z-50">
                                                        {item.name}: активизируется после завершения работы по Моему дню
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    }
                                    return (
                                        <Link
                                            key={iIdx}
                                            href={item.href}
                                            onClick={(event) => handleNavClick(event, item.href)}
                                            aria-busy={pending || undefined}
                                            className={`group relative flex items-center gap-3 px-4 py-3 text-sm font-bold ${
                                                active
                                                ? 'bg-blue-600 text-white'
                                                : 'text-gray-400 hover:bg-white/5 hover:text-white'
                                            }`}
                                        >
                                            <span className={`relative text-xl ${active ? 'scale-110' : 'group-hover:scale-110'}`}>
                                                <span className={pending ? 'opacity-20' : ''}>{item.icon}</span>
                                                {pending && (
                                                    <span className="absolute inset-0 flex items-center justify-center">
                                                        <span className="h-4 w-4 animate-spin rounded-[50%] border-2 border-white/30 border-t-white" />
                                                    </span>
                                                )}
                                            </span>
                                            {(!isCollapsed || isMobileOpen) && (
                                                <span className="truncate">{item.name}</span>
                                            )}

                                            {/* Agent Badge if exists */}
                                            {(!isCollapsed || isMobileOpen) && !pending && item.agent && (
                                                <div className="ml-auto opacity-0 group-hover:opacity-100">
                                                    <img 
                                                        src={`/images/agents/${item.agent}.png`} 
                                                        alt={item.agent} 
                                                        className="w-5 h-5 border border-white/20"
                                                    />
                                                </div>
                                            )}

                                            {/* Непрочитанные оповещения — числом прямо на пункте
                                                меню: колокольчик в шапке налезал на телефон
                                                (решение владельца 05.10.2026). */}
                                            {item.href === '/notifications' && unreadCount > 0 && (
                                                <span className="ml-auto min-w-[18px] bg-red-600 px-1 text-center text-[10px] font-bold leading-[18px] text-white">
                                                    {unreadCount > 99 ? '99+' : unreadCount}
                                                </span>
                                            )}

                                            {/* Tooltip for collapsed mode */}
                                            {isCollapsed && !isMobileOpen && (
                                                <div className="absolute left-full ml-4 px-2 py-1 bg-gray-800 text-white text-[10px] opacity-0 group-hover:opacity-100 pointer-events-none whitespace-nowrap z-50">
                                                    {item.name}
                                                </div>
                                            )}
                                        </Link>
                                    );
                                })}
                            </div>
                        </div>
                    ))}
                </nav>

                {/* User Profile Footer */}
                <div className="p-4 mt-auto border-t border-white/5 bg-black/20 backdrop-blur-md">
                    {user ? (
                        <div className={`flex items-center gap-3 ${isCollapsed && !isMobileOpen ? 'justify-center' : ''}`}>
                            <div className="w-10 h-10 overflow-hidden bg-blue-600 flex items-center justify-center text-white font-black">
                                {avatarSrc ? (
                                    <img src={avatarSrc} alt={displayName} className="h-full w-full object-cover" />
                                ) : (
                                    initials
                                )}
                            </div>
                            {(!isCollapsed || isMobileOpen) && (
                                <div className="flex flex-col min-w-0">
                                    <span className="text-sm font-black truncate">{displayName}</span>
                                    {/* Название роли по-русски: в интерфейсе кодов
                                        быть не должно (закон проекта). */}
                                    <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">
                                        {ROLE_LABELS[user.role] ?? user.role}
                                    </span>
                                </div>
                            )}
                            {(!isCollapsed || isMobileOpen) && (
                                 <Link href="/settings/profile" className="ml-auto p-2 text-gray-500 hover:text-white">
                                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path></svg>
                                 </Link>
                            )}
                        </div>
                    ) : (
                        <div className="h-10 animate-pulse bg-white/5 w-full" />
                    )}
                </div>
            </aside>
        </>
    );
}
