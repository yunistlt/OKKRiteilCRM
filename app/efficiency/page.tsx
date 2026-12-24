'use client';

import { useState, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { PriorityDashboard } from '../components/PriorityDashboard';
import type { ContactsRow } from '@/lib/analytics/contacts-report';

const num = (n: number) => n.toLocaleString('ru-RU');
const ruDay = (iso: string) => iso.split('-').reverse().join('.');


function EfficiencyContent() {
    const [report, setReport] = useState<ContactsRow[]>([]);
    const [range, setRange] = useState<{ from: string; to: string } | null>(null);
    const [error, setError] = useState(false);
    const [loading, setLoading] = useState(false);

    const fetchEfficiency = async () => {
        setLoading(true);
        try {
            const res = await fetch('/api/analysis/efficiency');
            const json = await res.json();
            if (!json.success) throw new Error(json.error);
            setReport(json.data);
            setRange(json.range);
        } catch (e) {
            console.error(e);
            setError(true);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchEfficiency();
    }, []);

    return (
        <div className="min-h-full bg-white p-6 md:p-8 font-sans">
                <div className="flex justify-between items-center mb-6 md:mb-10">
                    <div>
                        <h1 className="text-2xl md:text-4xl font-black text-gray-900 tracking-tight">Эффективность Менеджеров</h1>
                        <p className="text-gray-500 mt-1 md:mt-2 text-sm md:text-lg">Анализ рабочего времени и производительности</p>
                    </div>
                </div>

                <div className="mb-12">
                    <PriorityDashboard />
                </div>

                <div className="mt-12">
                    <h2 className="text-xl md:text-2xl font-black text-gray-900 mb-1 px-4 md:px-0">Детальный отчёт</h2>
                    <p className="mb-4 px-4 text-sm text-gray-500 md:px-0">
                        {range ? `${ruDay(range.from)} – ${ruDay(range.to)}. ` : ''}
                        Разговоры — звонки, где дозвонились. Письма — отправленные самим менеджером, без автоматических.
                        Заказы — по которым был привязанный разговор или письмо.
                    </p>

                    {loading ? (
                        <div className="flex flex-col items-center py-20">
                            <div className="animate-spin rounded-[50%] h-12 w-12 border-b-2 border-blue-600 mb-4"></div>
                            <div className="text-gray-400 font-bold uppercase text-[10px] tracking-widest animate-pulse">Собираем звонки и письма…</div>
                        </div>
                    ) : report.length === 0 ? (
                        <div className="p-10 md:p-20 text-center bg-white rounded-2xl md:rounded-3xl border-2 border-dashed border-gray-100">
                            <h3 className="text-lg md:text-xl font-black text-gray-900">{error ? 'Не удалось собрать отчёт. Обновите страницу.' : 'Данные не найдены'}</h3>
                        </div>
                    ) : (
                        <div className="bg-white rounded-2xl md:rounded-3xl shadow-xl shadow-gray-200/50 border border-gray-100 overflow-hidden">
                            <div className="overflow-x-auto">
                                <table className="w-full text-left border-collapse min-w-[700px] md:min-w-0">
                                    <thead>
                                        <tr className="bg-gray-50/50 text-gray-400 text-[9px] md:text-[10px] uppercase tracking-[0.2em] font-black border-b border-gray-100">
                                            <th className="p-4">Менеджер</th>
                                            <th className="p-4">Разговоры</th>
                                            <th className="p-4">Минуты</th>
                                            <th className="p-4">Письма</th>
                                            <th className="p-4">Заказы</th>
                                            <th className="p-4 text-right">Действие</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-100">
                                        {report.map((row) => (
                                            <tr key={row.managerId} className="hover:bg-blue-50/20 transition-all duration-200 group">
                                                <td className="p-4">
                                                    <Link
                                                        href={`/analytics/managers/${row.managerId}`}
                                                        className="text-base md:text-lg font-black text-gray-900 hover:text-blue-600 transition-colors uppercase tracking-tight"
                                                    >
                                                        {row.name}
                                                    </Link>
                                                </td>
                                                {[row.talks, row.minutes, row.letters, row.orders].map((value, i) => (
                                                    <td key={i} className="p-4 text-lg md:text-xl font-black text-gray-900 tabular-nums">
                                                        {num(value)}
                                                    </td>
                                                ))}
                                                <td className="p-4 text-right">
                                                    <Link
                                                        href={`/analytics/managers/${row.managerId}`}
                                                        className="px-4 py-1.5 md:px-6 md:py-2 bg-gray-50 text-gray-900 rounded-lg md:rounded-xl hover:bg-gray-900 hover:text-white transition-all font-black text-[9px] md:text-[10px] uppercase tracking-wider border border-gray-100"
                                                    >
                                                        Профиль
                                                    </Link>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}
                </div>
            </div>
    );
}

export default function EfficiencyDashboard() {
    return (
        <Suspense fallback={<div className="flex justify-center p-10"><div className="animate-spin rounded-[50%] h-8 w-8 border-b-2 border-blue-600"></div></div>}>
            <EfficiencyContent />
        </Suspense>
    );
}
