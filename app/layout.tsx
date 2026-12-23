import type { Metadata, Viewport } from "next";
import "./globals.css";
import Header from "./components/Header";
import { BreadcrumbsProvider } from "@/components/ui/BreadcrumbsContext";
import { Suspense } from 'react';
import { getSession } from '@/lib/auth';
import { AuthProvider } from '@/components/auth/AuthProvider';
import { DEFAULT_ROLE_CAPABILITIES } from '@/lib/access-control';
import { getEffectiveRoleCapabilities } from '@/lib/access-control-server';
import { enrichSessionWithManagerIdentity } from '@/lib/manager-identity';
import { getEffectiveRouteRules } from '@/lib/rbac-server';
import { loadTermOnScreen } from '@/lib/sales-rop/production-term';
import GlobalConsultantShell from '@/components/GlobalConsultantShell';
import { DayPlanProvider } from '@/components/sales-rop/DayPlanContext';
import PwaBootstrap from './components/PwaBootstrap';
import SystemAlertsBanner from './components/SystemAlertsBanner';

export const viewport: Viewport = {
    themeColor: '#0f172a',
};

export const metadata: Metadata = {
    title: "OKKRiteilCRM",
    // Запрет автоперевода страницы браузером — см. комментарий у <html> ниже.
    other: { google: 'notranslate' },
    description: "RetailCRM and Telphin Analytics",
    applicationName: 'OKKRiteilCRM',
    manifest: '/manifest.webmanifest',
    appleWebApp: {
        capable: true,
        statusBarStyle: 'default',
        title: 'OKKRiteilCRM',
    },
    icons: {
        icon: "/favicon-v2.png",
        apple: "/favicon-v2.png",
    }
};

import Sidebar from "../components/ui/Sidebar";
import { PhonePanel } from "@/components/softphone/PhonePanel";
import IncomingMailAlerts from "@/components/orders/IncomingMailAlerts";
import RingingCallAlert from "@/components/calls/RingingCallAlert";
import QaOverlay from "@/components/qa/QaOverlay";
import UiEventsTracker from "@/components/UiEventsTracker";
import Trainer from "@/components/training/Trainer";
import WhatsNewModal from "@/components/WhatsNewModal";

export default async function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    const [sessionResult, permissionRulesResult, roleCapabilitiesResult] = await Promise.allSettled([
        enrichSessionWithManagerIdentity(await getSession()),
        getEffectiveRouteRules(),
        getEffectiveRoleCapabilities(),
    ]);

    const session = sessionResult.status === 'fulfilled' ? sessionResult.value : null;
    const permissionRules = permissionRulesResult.status === 'fulfilled' ? permissionRulesResult.value : [];
    const roleCapabilities = roleCapabilitiesResult.status === 'fulfilled' ? roleCapabilitiesResult.value : DEFAULT_ROLE_CAPABILITIES;

    if (sessionResult.status === 'rejected') {
        console.error('[RootLayout] Failed to resolve session:', sessionResult.reason);
    }

    if (permissionRulesResult.status === 'rejected') {
        console.error('[RootLayout] Failed to resolve permission rules:', permissionRulesResult.reason);
    }

    if (roleCapabilitiesResult.status === 'rejected') {
        console.error('[RootLayout] Failed to resolve role capabilities:', roleCapabilitiesResult.reason);
    }

    // Срок нового заказа видят сотрудники; демо-вход — нет.
    const productionTerm = session && session.user?.role !== 'demo' ? await loadTermOnScreen() : null;

    return (
        /* Страница русская. При lang="en" браузер считал её английской и
           включал автоперевод: подписи полей превращались в «орегано фил.» и
           «эн Парефонф», фильтр переставал искать, интерфейс тормозил вдвое
           (Евгения Матвеева 16.10.2026). translate="no" запрещает перевод. */
        <html lang="ru" translate="no">
            <body className="bg-gray-50 min-h-screen flex text-gray-900">
                <AuthProvider initialSession={session} initialPermissionRules={permissionRules} initialRoleCapabilities={roleCapabilities}>
                    <PwaBootstrap />
                    <Suspense fallback={<div className="w-72 bg-gray-900 h-screen" />}>
                        <Sidebar />
                    </Suspense>
                    {/* План дня знают и шапка (кнопка), и рабочая область (сама
                        панель), поэтому состояние живёт выше них обоих. */}
                    <DayPlanProvider>
                      {/* Хлебные крошки: карточка, открытая поверх страницы, дописывает
                          свою крошку к названию раздела в шапке. */}
                      <BreadcrumbsProvider>
                        <div className="flex-1 flex flex-col min-h-0 min-w-0 relative h-screen">
                            <Suspense fallback={null}><SystemAlertsBanner /></Suspense>
                            <Header productionTerm={productionTerm} />
                            <main className="flex-1 flex flex-col min-h-0 min-w-0 relative overflow-y-auto overflow-x-hidden">
                                <GlobalConsultantShell>{children}</GlobalConsultantShell>
                            </main>
                        </div>
                      </BreadcrumbsProvider>
                    </DayPlanProvider>
                    {session ? <PhonePanel /> : null}
                    {/* Письмо по заказу — повод ответить сегодня: показываем его
                        сразу, а не когда менеджер зайдёт в карточку. */}
                    {session ? <IncomingMailAlerts /> : null}
                    {/* Звонок, который идёт прямо сейчас: событие от Телфина, а не запись. */}
                    {session ? <RingingCallAlert /> : null}
                    {session ? <Suspense fallback={null}><QaOverlay /></Suspense> : null}
                    {/* Журнал действий: где люди спотыкаются и какие клики лишние
                        (решение владельца 09.12.2026). Отчёт — /settings/ui-events. */}
                    {session ? <UiEventsTracker /> : null}
                    {/* Тренажёр по ролям: уроки на настоящих экранах (владелец 13.12.2026). */}
                    {session ? <Trainer /> : null}
                    {/* Что нового в сборке — после выкатки, при перезагрузке (владелец 14.12.2026). */}
                    {session ? <WhatsNewModal /> : null}
                </AuthProvider>
            </body>
        </html>
    );
}
