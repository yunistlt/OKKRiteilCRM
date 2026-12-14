'use client';

/**
 * Проверка заказа на дубль: похожие незакрытые заказы за 30 дней (правило — в
 * базе, `lib/orders/duplicates.ts`). Показывают «Работа по Моему дню» (над
 * новой заявкой) и карточка заказа. Запрос один раз на открытый заказ, без
 * таймера — нагрузки не добавляет.
 */
import { useEffect, useState } from 'react';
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
                                const text = `${g.kind === 'tender' && d.matchedItems ? d.matchedItems : d.matchedText} · ${d.statusName}${d.manager ? ` · ${d.manager}` : ''}${d.client ? ` · ${d.client}` : ''}`;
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
