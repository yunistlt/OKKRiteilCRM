'use client';

/**
 * Проверка заказа на дубль: похожие незакрытые заказы за 30 дней (правило — в
 * базе, `lib/orders/duplicates.ts`). Показывают «Работа по Моему дню» (над
 * новой заявкой) и карточка заказа. Запрос один раз на открытый заказ, без
 * таймера — нагрузки не добавляет.
 */
import { useCallback, useEffect, useState } from 'react';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import { FREE_SEARCH_LIMIT, KIND_LABEL, type DuplicateCandidate, type FreeSearchHit } from '@/lib/orders/duplicates';

export function useDuplicates(orderId: number | null): DuplicateCandidate[] {
    const [list, setList] = useState<DuplicateCandidate[]>([]);
    useEffect(() => {
        setList([]);
        if (!orderId) return;
        let alive = true;
        fetch(`/api/orders/duplicates?orderId=${orderId}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : { candidates: [] }))
            .then((d) => { if (alive) setList(Array.isArray(d?.candidates) ? d.candidates : []); })
            .catch(() => {});
        return () => { alive = false; };
    }, [orderId]);
    return list;
}

/**
 * «Возможный дубль»: похожие незакрытые заказы за 30 дней — номер (ссылка в
 * новой вкладке), что совпало, статус и менеджер. Решает человек.
 */
export function DuplicatesBar({ list }: { list: DuplicateCandidate[] }) {
    if (!list.length) return null;
    // Два вида дублей — отдельными блоками (владелец 11.12.2026): повтор заявки
    // клиента и тендер, где разные организации просят одно и то же.
    const groups = (['repeat', 'tender'] as const)
        .map((kind) => ({ kind, items: list.filter((d) => d.kind === kind) }))
        .filter((g) => g.items.length);
    return (
        <div className="min-w-0 flex-1 border-l-4 border-amber-500 bg-amber-50 px-3 py-1.5 text-sm text-amber-950">
            <p className="font-bold">Возможный дубль — проверьте, прежде чем браться за заявку</p>
            {groups.map((g) => {
                const shown = g.items.slice(0, 5);
                return (
                    <div key={g.kind} className="mt-0.5">
                        <p className="font-semibold">{KIND_LABEL[g.kind]}:</p>
                        <ul>
                            {shown.map((d) => {
                                const city = g.kind === 'tender'
                                    ? (d.cityMatch === 'same' ? ` · город: ${d.deliveryCity}` : ' · город доставки не указан — сверьте сами')
                                    : '';
                                const text = `${g.kind === 'tender' && d.matchedItems ? d.matchedItems : d.matchedText}${city} · ${d.statusName}${d.manager ? ` · ${d.manager}` : ''}${d.client ? ` · ${d.client}` : ''}`;
                                return (
                                    <li key={d.orderNumber} className="truncate" title={`№${d.orderNumber} — ${text}`}>
                                        №<OrderNumberLink number={d.orderNumber} newTab className="font-semibold text-blue-700 hover:underline" />
                                        {' '}— {text}
                                    </li>
                                );
                            })}
                        </ul>
                        {g.items.length > shown.length && (
                            <p className="text-xs">И ещё {g.items.length - shown.length} — спросите Семёна: «проверь на дубль».</p>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

export type DuplicateSearch = {
    state: 'idle' | 'loading' | 'done' | 'error';
    list: DuplicateCandidate[];
    run: () => void;
    close: () => void;
    /** Свободный поиск: строка, которую человек правит сам. */
    query: string;
    setQuery: (q: string) => void;
    freeState: 'idle' | 'loading' | 'done' | 'error';
    freeHits: FreeSearchHit[];
    /** Что искали в последний раз — для подписи «по запросу …». */
    freeAsked: string;
    runFree: () => void;
};

/**
 * Кнопка «Поиск дубля» в карточке заказа (владелец 14.12.2026): ищем только
 * по нажатию — ни при открытии карточки, ни по таймеру. Под итогом —
 * строка свободного поиска (Матвеева, Гордеева 14.12.2026): заготовка из
 * товара и города, человек правит и жмёт «Найти».
 */
export function useDuplicateSearch(orderId: number | null): DuplicateSearch {
    const [state, setState] = useState<DuplicateSearch['state']>('idle');
    const [list, setList] = useState<DuplicateCandidate[]>([]);
    const [query, setQuery] = useState('');
    const [freeState, setFreeState] = useState<DuplicateSearch['freeState']>('idle');
    const [freeHits, setFreeHits] = useState<FreeSearchHit[]>([]);
    const [freeAsked, setFreeAsked] = useState('');
    const reset = useCallback(() => {
        setState('idle'); setList([]); setQuery(''); setFreeState('idle'); setFreeHits([]); setFreeAsked('');
    }, []);
    useEffect(() => { reset(); }, [orderId, reset]);
    const run = useCallback(() => {
        if (!orderId) return;
        setState('loading');
        fetch(`/api/orders/duplicates?orderId=${orderId}&suggest=1`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error('fail'))))
            .then((d) => {
                setList(Array.isArray(d?.candidates) ? d.candidates : []);
                setQuery((prev) => prev || String(d?.suggestedQuery ?? ''));
                setState('done');
            })
            .catch(() => setState('error'));
    }, [orderId]);
    const runFree = useCallback(() => {
        const q = query.trim();
        if (q.length < 2) return;
        setFreeState('loading');
        setFreeAsked(q);
        const params = new URLSearchParams({ q });
        if (orderId) params.set('orderId', String(orderId));
        fetch(`/api/orders/duplicates/search?${params.toString()}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error('fail'))))
            .then((d) => { setFreeHits(Array.isArray(d?.hits) ? d.hits : []); setFreeState('done'); })
            .catch(() => setFreeState('error'));
    }, [orderId, query]);
    return { state, list, run, close: reset, query, setQuery, freeState, freeHits, freeAsked, runFree };
}

/** Свободный поиск: строка, «Найти» и найденные заказы. */
function FreeDuplicateSearch({ search }: { search: DuplicateSearch }) {
    return (
        <div className="mt-1.5 text-sm">
            <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => { e.preventDefault(); search.runFree(); }}
            >
                <label htmlFor="free-duplicate-search" className="font-semibold text-gray-800">Искать своими словами:</label>
                <input
                    id="free-duplicate-search"
                    value={search.query}
                    onChange={(e) => search.setQuery(e.target.value)}
                    // Enter в карточке заказа сохраняет заказ (обработчик окна).
                    // Здесь Enter — «Найти», и до окна он доходить не должен.
                    onKeyDown={(e) => {
                        if (e.key !== 'Enter') return;
                        e.preventDefault();
                        e.stopPropagation();
                        search.runFree();
                    }}
                    placeholder="Товар, город, заказчик, ИНН, телефон — например: печь выкатным подом Омск"
                    className="min-w-[18rem] flex-1 border border-gray-300 bg-white px-2 py-1"
                />
                <button
                    type="submit"
                    disabled={search.query.trim().length < 2 || search.freeState === 'loading'}
                    className="shrink-0 border border-amber-500 bg-white px-3 py-1 font-semibold text-amber-900 hover:bg-amber-50 disabled:cursor-not-allowed disabled:border-gray-200 disabled:text-gray-400"
                >
                    {search.freeState === 'loading' ? 'Ищем…' : 'Найти'}
                </button>
            </form>
            {search.freeState === 'error' && <p className="mt-1 font-semibold text-red-700">Поиск не сработал. Попробуйте ещё раз.</p>}
            {search.freeState === 'done' && (search.freeHits.length ? (
                <div className="mt-1">
                    <p className="text-gray-700">
                        По запросу «{search.freeAsked}» — {search.freeHits.length === FREE_SEARCH_LIMIT ? `первые ${FREE_SEARCH_LIMIT}` : search.freeHits.length}, сверху самые похожие.
                        {' '}Ищем по товару, заказчику, ИНН, почте, телефону и городу доставки. Текст письма не просматривается.
                    </p>
                    <ul className="mt-0.5 max-h-64 overflow-y-auto">
                        {search.freeHits.map((h) => {
                            const text = [
                                h.createdAt.split('-').reverse().join('.'),
                                h.items,
                                h.deliveryCity ? `город: ${h.deliveryCity}` : null,
                                h.statusName,
                                h.manager,
                                h.client,
                            ].filter(Boolean).join(' · ');
                            return (
                                <li key={h.orderNumber} className="truncate" title={`№${h.orderNumber} — ${text}`}>
                                    №<OrderNumberLink number={h.orderNumber} newTab className="font-semibold text-blue-700 hover:underline" />
                                    {' '}— {text}
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ) : (
                <p className="mt-1 text-gray-700">По запросу «{search.freeAsked}» заказов не нашлось. Попробуйте меньше слов: только товар или только город.</p>
            ))}
        </div>
    );
}

/** Итог поиска под шапкой карточки: список, «не найдено» или ошибка, и свободный поиск. */
export function DuplicateSearchResult({ search }: { search: DuplicateSearch }) {
    if (search.state === 'idle') return null;
    return (
        <div className="flex items-start gap-2 border-b px-4 py-1 md:px-6">
            <div className="min-w-0 flex-1">
                {search.state === 'loading' && <p className="py-1 text-sm text-gray-700">Ищем похожие заказы…</p>}
                {search.state === 'error' && <p className="py-1 text-sm font-semibold text-red-700">Поиск дубля не сработал. Попробуйте ещё раз.</p>}
                {search.state === 'done' && (search.list.length
                    ? <DuplicatesBar list={search.list} />
                    : <p className="border-l-4 border-green-700 bg-green-50 px-3 py-1.5 text-sm text-green-900">Автопоиск дублей не нашёл: похожих незакрытых заказов за 30 дней нет (тот же клиент или тот же товар, количество и город).</p>)}
                {search.state !== 'loading' && <FreeDuplicateSearch search={search} />}
            </div>
            <button type="button" onClick={search.close} className="shrink-0 px-2 py-1 text-sm text-gray-700 hover:text-gray-900">Скрыть</button>
        </div>
    );
}
