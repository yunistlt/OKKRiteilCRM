'use client';

import { useCallback, useEffect, useState } from 'react';
import { FormError } from '@/components/ui/FormError';
import OrderNumberLink from '@/components/ui/OrderNumberLink';

/**
 * «Неполная отработка» — временное «Дальше» при 2 пунктах из 3 (владелец
 * 14.12.2026). Видно, какого пункта не хватает чаще всего и у кого, — значит,
 * где сбой: не звонят, не пишут комментарий или не ставят следующий шаг.
 */
type Manager = { name: string; next: number; partial: number; fixed: number; missing: Record<string, number> };
type Ev = { at: string; manager: string; orderNumber: string | null; missing: string[]; fixed: boolean };

const today = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const when = (iso: string) => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export default function PartialNextReport() {
    const [from, setFrom] = useState(today);
    const [to, setTo] = useState(today);
    const [labels, setLabels] = useState<Record<string, string>>({});
    const [managers, setManagers] = useState<Manager[]>([]);
    const [events, setEvents] = useState<Ev[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const res = await fetch(`/api/sales-rop/partial-next?from=${from}&to=${to}`);
            const json = await res.json();
            if (!res.ok) throw new Error(json.error || 'Не удалось загрузить');
            setLabels(json.labels ?? {});
            setManagers(json.managers ?? []);
            setEvents(json.events ?? []);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }, [from, to]);

    useEffect(() => { void load(); }, [load]);

    const parts = Object.keys(labels);

    return (
        <div className="p-4">
            <div className="mb-3 flex flex-wrap items-center gap-3">
                <h1 className="text-xl font-black">Неполная отработка</h1>
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 border border-input bg-background px-2 text-sm" />
                <span className="text-sm">—</span>
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 border border-input bg-background px-2 text-sm" />
            </div>
            <p className="mb-3 text-sm text-gray-700">
                Временное правило: «Дальше» открывается при 2 пунктах из 3, заказ возвращается в конец дня на доработку.
                Здесь — какого пункта не хватило.
            </p>

            {error && <FormError>{error}</FormError>}
            {loading ? (
                <div className="p-6 text-sm text-gray-500">Загружаю…</div>
            ) : managers.length === 0 ? (
                <div className="border border-dashed p-8 text-center text-sm text-gray-500">За эти дни «Дальше» никто не нажимал.</div>
            ) : (
                <>
                    <div className="mb-4 border bg-white">
                        <table className="w-full text-sm">
                            <thead>
                                <tr className="border-b bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
                                    <th className="px-3 py-2 font-semibold">Менеджер</th>
                                    <th className="px-3 py-2 font-semibold">«Дальше» всего</th>
                                    <th className="px-3 py-2 font-semibold">Из них неполных</th>
                                    <th className="px-3 py-2 font-semibold">Доделано потом</th>
                                    {parts.map((p) => <th key={p} className="px-3 py-2 font-semibold">Нет: {labels[p]}</th>)}
                                </tr>
                            </thead>
                            <tbody>
                                {managers.map((m) => (
                                    <tr key={m.name} className="border-b last:border-b-0">
                                        <td className="px-3 py-2 font-semibold">{m.name}</td>
                                        <td className="px-3 py-2 tabular-nums">{m.next}</td>
                                        <td className={`px-3 py-2 tabular-nums ${m.partial ? 'font-bold text-amber-800' : ''}`}>{m.partial}</td>
                                        <td className="px-3 py-2 tabular-nums">{m.fixed} из {m.partial}</td>
                                        {parts.map((p) => <td key={p} className="px-3 py-2 tabular-nums">{m.missing[p] ?? 0}</td>)}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {events.length > 0 && (
                        <div className="border bg-white">
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="border-b bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
                                        <th className="px-3 py-2 font-semibold">Когда</th>
                                        <th className="px-3 py-2 font-semibold">Менеджер</th>
                                        <th className="px-3 py-2 font-semibold">Заказ</th>
                                        <th className="px-3 py-2 font-semibold">Не хватило</th>
                                        <th className="px-3 py-2 font-semibold">Доделан</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {events.map((e, i) => (
                                        <tr key={i} className="border-b last:border-b-0">
                                            <td className="px-3 py-2 whitespace-nowrap">{when(e.at)}</td>
                                            <td className="px-3 py-2">{e.manager}</td>
                                            <td className="px-3 py-2"><OrderNumberLink number={e.orderNumber} /></td>
                                            <td className="px-3 py-2">{e.missing.join(', ')}</td>
                                            <td className="px-3 py-2">{e.fixed ? 'да' : <span className="text-amber-700">нет</span>}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
