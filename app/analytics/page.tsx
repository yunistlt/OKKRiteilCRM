'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import NowScreen from '@/components/sales-rop/NowScreen';
import MyDayClient from './MyDayClient';
import { useWorkMode } from '@/components/sales-rop/useWorkMode';
import TeamDayClient from './TeamDayClient';
import { useAuth } from '@/components/auth/AuthProvider';

function HubContent() {
    const { user } = useAuth();
    // Отчёты — для руководства: у менеджера к ним нет доступа, и показывать
    // карточки, ведущие в отказ, нельзя.
    const showReports = ['admin', 'okk', 'rop'].includes(String(user?.role ?? ''));
    // Руководитель смотрит день отдела: задачи, план/факт и фокус каждого
    // менеджера (владелец 08.12.2026). Своей очереди у него нет.
    const isLeader = ['admin', 'rop'].includes(String(user?.role ?? ''));
    // Формат работы менеджера — пофамильно, в «Настройки → Менеджеры».
    const workMode = useWorkMode(!isLeader);

    return (
        <div className="w-full px-4 py-4 md:px-6">
            {/* Заголовок не дублируем: он уже стоит в шапке страницы, а место
                на экране нужно очереди действий (требование владельца 01.10.2026). */}

            {/* Рабочий стол менеджера: очередь действий, план и показатели.
                Отчёты остаются ниже — они нужны реже, чем следующее действие. */}
            {/* «Работа по Моему дню» — план дня, затем одна карточка заказа и
                «Дальше» после действий; «по Списку заказов» — как было
                (владелец 10.12.2026). */}
            {isLeader ? <TeamDayClient /> : workMode === null ? null : workMode === 'my_day' ? <NowScreen /> : <MyDayClient />}

            {showReports && (
            <h2 className="mb-4 mt-10 text-lg font-black uppercase tracking-tight text-gray-900">Отчёты</h2>
            )}

            <div className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 md:gap-8 ${showReports ? '' : 'hidden'}`}>

                {/* 1. Efficiency */}
                <Link href="/efficiency" className="group block p-6 md:p-8 bg-white border border-gray-100 shadow-xl shadow-gray-200/50 hover:shadow-2xl hover:shadow-blue-200/40 hover:-translate-y-1 transition-all">
                    <div className="w-12 h-12 md:w-14 md:h-14 bg-green-50 rounded-xl md:rounded-2xl flex items-center justify-center mb-6 text-green-600 group-hover:scale-110 transition-transform">
                        <svg className="w-6 h-6 md:w-7 md:h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                        </svg>
                    </div>
                    <h3 className="text-xl md:text-2xl font-black text-gray-900 mb-3 tracking-tight">Эффективность</h3>
                    <p className="text-sm text-gray-400 font-medium leading-relaxed">
                        Учет рабочего времени и обработанных заказов за последние 30 дней.
                    </p>
                </Link>

                {/* 2. Violations */}
                <Link href="/analytics/violations" className="group block p-6 md:p-8 bg-white border border-gray-100 shadow-xl shadow-gray-200/50 hover:shadow-2xl hover:shadow-red-200/40 hover:-translate-y-1 transition-all">
                    <div className="w-12 h-12 md:w-14 md:h-14 bg-red-50 rounded-xl md:rounded-2xl flex items-center justify-center mb-6 text-red-600 group-hover:scale-110 transition-transform">
                        <svg className="w-6 h-6 md:w-7 md:h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path>
                        </svg>
                    </div>
                    <h3 className="text-xl md:text-2xl font-black text-gray-900 mb-3 tracking-tight">Нарушения</h3>
                    <p className="text-sm text-gray-400 font-medium leading-relaxed">
                        Детальный список нарушений регламента и пропусков.
                    </p>
                </Link>

                {/* 3. Quality */}
                <Link href="/analytics/quality" className="group block p-6 md:p-8 bg-white border border-gray-100 shadow-xl shadow-gray-200/50 hover:shadow-2xl hover:shadow-blue-200/40 hover:-translate-y-1 transition-all">
                    <div className="w-12 h-12 md:w-14 md:h-14 bg-blue-50 rounded-xl md:rounded-2xl flex items-center justify-center mb-6 text-blue-600 group-hover:scale-110 transition-transform">
                        <svg className="w-6 h-6 md:w-7 md:h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"></path>
                        </svg>
                    </div>
                    <h3 className="text-xl md:text-2xl font-black text-gray-900 mb-3 tracking-tight">Качество</h3>
                    <p className="text-sm text-gray-400 font-medium leading-relaxed">
                        Анализ диалогов и распределение по дням/неделям.
                    </p>
                </Link>

            </div>
        </div>
    );
}

export default function AnalyticsHub() {
    return (
        <Suspense fallback={<div>Загрузка...</div>}>
            <HubContent />
        </Suspense>
    );
}
