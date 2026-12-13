'use client';

// Клиенты развития: отбор замолчавших клиентов и перезакрепление партии на
// менеджера по развитию клиентов с предпросмотром (ТЗ владельца 13.12.2026).
// Запрос к базе — только по кнопке «Показать»: отбор считает все заказы.
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { formatIntRu, formatRub } from '@/lib/format';
import { FormError } from '@/components/ui/FormError';

type Row = {
    clientKey: string;
    name: string | null;
    inn: string | null;
    managerId: number | null;
    managerName: string | null;
    isDev: boolean;
    purchases: number;
    totalSumm: number;
    lastPurchaseAt: string | null;
    monthsSilent: number;
    revenue: number | null;
    alive: boolean | null;
    categories: string[];
    cards: number;
};

type Bucket = { managerId: number | null; name: string; count: number; summ: number };

type PoolResponse = {
    total: number;
    totalSumm: number;
    byManager: Bucket[];
    categories: { name: string; count: number }[];
    devManagers: { id: number; name: string }[];
    rows: Row[];
    truncated: boolean;
};

type Preview = {
    selected: number;
    moving: number;
    already: number;
    notFound: number;
    totalSumm: number;
    from: Bucket[];
    toName: string;
};

// Первая партия по ТЗ: 2+ покупки, замолчали 1–3 года назад.
const FIRST_BATCH = { minMonths: '12', maxMonths: '36', minPurchases: '2', minTotal: '', minRevenue: '', silentMonths: '12', aliveOnly: true };

function years(months: number): string {
    if (months < 12) return `${months} мес.`;
    const y = Math.floor(months / 12);
    const m = months % 12;
    return m ? `${y} г. ${m} мес.` : `${y} г.`;
}

export default function ClientDevelopmentPool() {
    const [filters, setFilters] = useState(FIRST_BATCH);
    const [categories, setCategories] = useState<string[]>([]);
    const [data, setData] = useState<PoolResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [target, setTarget] = useState<number | null>(null);
    const [preview, setPreview] = useState<Preview | null>(null);
    const [busy, setBusy] = useState(false);
    const [done, setDone] = useState<string | null>(null);

    const load = async () => {
        setLoading(true);
        setError(null);
        setDone(null);
        try {
            const qs = new URLSearchParams();
            for (const [k, v] of Object.entries(filters)) if (v !== '' && v !== null) qs.set(k, String(v));
            if (categories.length) qs.set('categories', categories.join(','));
            const res = await fetch(`/api/clients/development?${qs}`);
            const payload = await res.json();
            if (!res.ok) throw new Error(payload.error || 'Не удалось отобрать клиентов');
            setData(payload);
            // По умолчанию выбраны все, кто ещё не у менеджера развития.
            setSelected(new Set((payload.rows as Row[]).filter((r) => !r.isDev).map((r) => r.clientKey)));
            if (!target && payload.devManagers.length === 1) setTarget(payload.devManagers[0].id);
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        load();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const rows = data?.rows ?? [];
    const selectedSumm = useMemo(
        () => rows.filter((r) => selected.has(r.clientKey)).reduce((s, r) => s + r.totalSumm, 0),
        [rows, selected],
    );

    const toggle = (key: string) => {
        setSelected((cur) => {
            const next = new Set(cur);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    const send = async (confirm: boolean) => {
        if (!target || selected.size === 0) return;
        setBusy(true);
        setError(null);
        try {
            const res = await fetch('/api/clients/development', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ keys: Array.from(selected), toManagerId: target, confirm }),
            });
            const payload = await res.json();
            if (!res.ok) throw new Error(payload.error || 'Не получилось');
            if (confirm) {
                setPreview(null);
                setDone(`Перезакреплено клиентов: ${formatIntRu(payload.assigned)} (карточек: ${formatIntRu(payload.cards)}). История заказов не менялась.`);
                await load();
            } else {
                setPreview(payload.preview);
            }
        } catch (e: any) {
            setError(String(e?.message || e));
        } finally {
            setBusy(false);
        }
    };

    const field = (key: keyof typeof FIRST_BATCH, label: string, hint: string) => (
        <label className="flex flex-col gap-1 text-xs text-gray-500">
            <span>{label}</span>
            <input
                type="number"
                min={0}
                value={String(filters[key])}
                onChange={(e) => setFilters((f) => ({ ...f, [key]: e.target.value }))}
                className="w-32 rounded-lg border border-gray-200 px-2 py-1.5 text-sm text-gray-900"
                placeholder={hint}
            />
        </label>
    );

    return (
        <div className="flex h-full flex-col gap-4 p-6">
            <div>
                <h1 className="text-xl font-semibold text-gray-900">Клиенты развития</h1>
                <p className="mt-1 text-sm text-gray-500">
                    Покупали раньше и замолчали: ни покупок, ни обращений за выбранный срок, нет открытой сделки. Отключённые
                    («не беспокоить») не показываются; одно юрлицо с несколькими карточками — одна строка.
                </p>
            </div>

            <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-4">
                {field('minMonths', 'Последняя покупка не раньше, мес. назад', '12')}
                {field('maxMonths', 'и не позже, мес. назад', 'без границы')}
                {field('silentMonths', 'Без обращений, мес.', '12')}
                {field('minPurchases', 'Покупок не меньше', '1')}
                {field('minTotal', 'Сумма покупок от, ₽', '0')}
                {field('minRevenue', 'Выручка компании от, ₽', 'не важно')}
                <label className="flex items-center gap-2 text-sm text-gray-700">
                    <input type="checkbox" checked={filters.aliveOnly} onChange={(e) => setFilters((f) => ({ ...f, aliveOnly: e.target.checked }))} />
                    Только действующие компании
                </label>
                <button onClick={load} disabled={loading} className="rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                    {loading ? 'Считаю…' : 'Показать'}
                </button>
                <button onClick={() => { setFilters(FIRST_BATCH); setCategories([]); }} className="text-sm text-gray-500 underline">
                    Первая партия: 2+ покупки, 1–3 года
                </button>
            </div>

            {data && data.categories.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-gray-500">Что покупали (данные за 3 года):</span>
                    {data.categories.slice(0, 20).map((c) => (
                        <button
                            key={c.name}
                            onClick={() => setCategories((cur) => (cur.includes(c.name) ? cur.filter((x) => x !== c.name) : [...cur, c.name]))}
                            className={`rounded-full border px-3 py-1 ${categories.includes(c.name) ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-200 bg-white text-gray-700'}`}
                        >
                            {c.name} · {formatIntRu(c.count)}
                        </button>
                    ))}
                    {categories.length > 0 && <span className="text-xs text-gray-400">нажмите «Показать», чтобы применить</span>}
                </div>
            )}

            {error && <FormError>{error}</FormError>}
            {done && <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-2 text-sm text-green-800">{done}</div>}

            {data && (
                <div className="flex flex-wrap gap-4 text-sm">
                    <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
                        <div className="text-gray-500">Отобрано</div>
                        <div className="text-lg font-semibold">{formatIntRu(data.total)} клиентов · {formatRub(data.totalSumm)}</div>
                    </div>
                    <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
                        <div className="text-gray-500">Сейчас ведут</div>
                        <div className="flex flex-wrap gap-x-4">
                            {data.byManager.map((b) => (
                                <span key={String(b.managerId)}>{b.name}: {formatIntRu(b.count)}</span>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {data && (
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-white p-3 text-sm">
                    <span>Выбрано: <b>{formatIntRu(selected.size)}</b> на {formatRub(selectedSumm)}</span>
                    <select value={target ?? ''} onChange={(e) => setTarget(e.target.value ? Number(e.target.value) : null)} className="rounded-lg border border-gray-200 px-2 py-1.5">
                        <option value="">Кому передать…</option>
                        {data.devManagers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                    {data.devManagers.length === 0 && (
                        <span className="text-amber-700">Нет учётки с ролью «Менеджер по развитию клиентов» — назначьте роль в «Доступы и права».</span>
                    )}
                    <button onClick={() => send(false)} disabled={busy || !target || selected.size === 0} className="rounded-lg bg-gray-900 px-4 py-2 font-medium text-white disabled:opacity-50">
                        Перезакрепить выбранных…
                    </button>
                </div>
            )}

            {preview && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm">
                    <div className="font-semibold text-gray-900">Проверьте перед передачей</div>
                    <ul className="mt-2 list-disc pl-5 text-gray-800">
                        <li>Передаём {preview.toName}: <b>{formatIntRu(preview.moving)}</b> клиентов, покупали на {formatRub(preview.totalSumm)}.</li>
                        {preview.from.map((b) => (
                            <li key={String(b.managerId)}>Забираем у {b.name}: {formatIntRu(b.count)} клиентов на {formatRub(b.summ)}.</li>
                        ))}
                        {preview.already > 0 && <li>Уже у него: {formatIntRu(preview.already)} — не трогаем.</li>}
                        {preview.notFound > 0 && <li>Не найдено в базе: {formatIntRu(preview.notFound)}.</li>}
                        <li>Меняется менеджер карточки клиента. Заказы и их история остаются как есть. Сотрудникам и клиентам ничего не отправляется.</li>
                    </ul>
                    <div className="mt-3 flex gap-3">
                        <button onClick={() => send(true)} disabled={busy || preview.moving === 0} className="rounded-lg bg-gray-900 px-4 py-2 font-medium text-white disabled:opacity-50">
                            {busy ? 'Передаю…' : 'Да, перезакрепить'}
                        </button>
                        <button onClick={() => setPreview(null)} className="rounded-lg border border-gray-300 px-4 py-2">Отмена</button>
                    </div>
                </div>
            )}

            {data && (
                <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-gray-200 bg-white">
                    <table className="w-full text-sm">
                        <thead className="sticky top-0 bg-gray-50 text-left text-xs text-gray-500">
                            <tr>
                                <th className="px-3 py-2">
                                    <input
                                        type="checkbox"
                                        checked={rows.length > 0 && selected.size === rows.length}
                                        onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.clientKey)) : new Set())}
                                    />
                                </th>
                                <th className="px-3 py-2">Клиент</th>
                                <th className="px-3 py-2">Ведёт</th>
                                <th className="px-3 py-2 text-right">Покупок</th>
                                <th className="px-3 py-2 text-right">Купил на</th>
                                <th className="px-3 py-2">Последняя покупка</th>
                                <th className="px-3 py-2 text-right">Выручка компании</th>
                                <th className="px-3 py-2">Что брал</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((r) => (
                                <tr key={r.clientKey} className="border-t border-gray-100">
                                    <td className="px-3 py-2"><input type="checkbox" checked={selected.has(r.clientKey)} onChange={() => toggle(r.clientKey)} /></td>
                                    <td className="px-3 py-2">
                                        <div className="font-medium text-gray-900">{r.name || 'без названия'}</div>
                                        <div className="text-xs text-gray-400">
                                            {r.inn ? `ИНН ${r.inn}` : 'без ИНН'}
                                            {r.cards > 1 ? ` · карточек: ${r.cards}` : ''}
                                            {r.alive === false ? ' · компания не действует' : ''}
                                        </div>
                                    </td>
                                    <td className="px-3 py-2">{r.managerName || '—'}{r.isDev ? ' (развитие)' : ''}</td>
                                    <td className="px-3 py-2 text-right">{formatIntRu(r.purchases)}</td>
                                    <td className="px-3 py-2 text-right">{formatRub(r.totalSumm)}</td>
                                    <td className="px-3 py-2">
                                        {r.lastPurchaseAt ? new Date(r.lastPurchaseAt).toLocaleDateString('ru-RU') : '—'}
                                        <span className="text-xs text-gray-400"> · {years(r.monthsSilent)} назад</span>
                                    </td>
                                    <td className="px-3 py-2 text-right">{r.revenue === null ? '—' : formatRub(r.revenue)}</td>
                                    <td className="px-3 py-2 text-xs text-gray-600">{r.categories.filter((c) => c !== 'Прочее').join(', ') || '—'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {data.truncated && <div className="p-3 text-xs text-gray-500">Показаны первые 1 000 — сузьте отбор.</div>}
                </div>
            )}

            <div className="text-xs text-gray-400">
                <Link href="/clients" className="underline">Реестр клиентов</Link>
            </div>
        </div>
    );
}
