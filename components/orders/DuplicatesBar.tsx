'use client';

/**
 * Проверка заказа на дубль: похожие незакрытые заказы за 30 дней (правило — в
 * базе, `lib/orders/duplicates.ts`). Показывают «Работа по Моему дню» (над
 * новой заявкой) и карточка заказа. Запрос один раз на открытый заказ, без
 * таймера — нагрузки не добавляет.
 */
import { useCallback, useEffect, useState } from 'react';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import { KIND_LABEL, type DuplicateCandidate } from '@/lib/orders/duplicates';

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
};

/**
 * Кнопка «Поиск дубля» в карточке заказа (владелец 14.12.2026): ищем только
 * по нажатию — ни при открытии карточки, ни по таймеру.
 */
export function useDuplicateSearch(orderId: number | null): DuplicateSearch {
    const [state, setState] = useState<DuplicateSearch['state']>('idle');
    const [list, setList] = useState<DuplicateCandidate[]>([]);
    useEffect(() => { setState('idle'); setList([]); }, [orderId]);
    const run = useCallback(() => {
        if (!orderId) return;
        setState('loading');
        fetch(`/api/orders/duplicates?orderId=${orderId}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error('fail'))))
            .then((d) => { setList(Array.isArray(d?.candidates) ? d.candidates : []); setState('done'); })
            .catch(() => setState('error'));
    }, [orderId]);
    const close = useCallback(() => { setState('idle'); setList([]); }, []);
    return { state, list, run, close };
}

/** Итог поиска под шапкой карточки: список, «не найдено» или ошибка. */
export function DuplicateSearchResult({ search }: { search: DuplicateSearch }) {
    if (search.state === 'idle') return null;
    return (
        <div className="flex items-start gap-2 border-b px-4 py-1 md:px-6">
            {search.state === 'loading' && <p className="flex-1 py-1 text-sm text-gray-700">Ищем похожие заказы…</p>}
            {search.state === 'error' && <p className="flex-1 py-1 text-sm font-semibold text-red-700">Поиск дубля не сработал. Попробуйте ещё раз.</p>}
            {search.state === 'done' && (search.list.length
                ? <DuplicatesBar list={search.list} />
                : <p className="flex-1 border-l-4 border-green-700 bg-green-50 px-3 py-1.5 text-sm text-green-900">Дублей не найдено: похожих незакрытых заказов за 30 дней нет.</p>)}
            <button type="button" onClick={search.close} className="shrink-0 px-2 py-1 text-sm text-gray-700 hover:text-gray-900">Скрыть</button>
        </div>
    );
}
