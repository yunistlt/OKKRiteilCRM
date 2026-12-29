'use client';

/**
 * Сводка Анны в карточке заказа: где сделка сейчас, кто решает, сроки,
 * конкуренты и следующий шаг. Решение владельца 13.12.2026 — менеджер видит
 * разбор, открыв заказ, а не ищет его по комментариям и звонкам сам.
 *
 * Сводку собирает Анна по нашей базе (`lib/insight-input.ts`); маршрут карточки
 * отдаёт только новые сводки, старые (по пустым данным) сюда не попадают.
 */
import type { ReactNode } from 'react';
import TextWithOrderLinks from '@/components/ui/TextWithOrderLinks';
import { lprLabel } from '@/lib/insight-source';

type Insights = {
    summary?: string;
    lpr?: { name?: string | null; role?: string | null; influence?: string | null } | null;
    budget?: { amount?: string | null; constraints?: string | null } | null;
    timeline?: { expected_delivery?: string | null; deadlines?: string | null; urgency?: string | null } | null;
    competitors?: string[] | null;
    pain_points?: string[] | null;
    recommendations?: string[] | null;
    last_contact_date?: string | null;
};

const URGENCY: Record<string, { label: string; cls: string }> = {
    hot: { label: 'Горит', cls: 'bg-red-50 text-red-700 border-red-200' },
    normal: { label: 'Обычная срочность', cls: 'bg-gray-50 text-gray-700 border-gray-200' },
    low: { label: 'Не горит', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
};

function ruDate(value?: string | null): string {
    const d = String(value ?? '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d.split('-').reverse().join('.') : String(value ?? '');
}

function Row({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="grid grid-cols-[140px_1fr] gap-3 text-sm">
            <div className="text-gray-500">{label}</div>
            <div className="text-gray-900">{children}</div>
        </div>
    );
}

function List({ items }: { items: string[] }) {
    return (
        <ul className="list-disc pl-4 space-y-0.5">
            {items.map((item, i) => (
                <li key={i}><TextWithOrderLinks text={item} /></li>
            ))}
        </ul>
    );
}

export default function AnnaSummary({ insights }: { insights: Insights | null | undefined }) {
    if (!insights?.summary) {
        return <p className="text-sm text-gray-500">Анна ещё не разобрала этот заказ.</p>;
    }
    const urgency = insights.timeline?.urgency ? URGENCY[insights.timeline.urgency] : null;
    const terms = [insights.timeline?.expected_delivery, insights.timeline?.deadlines].filter(Boolean).join('; ');
    const competitors = (insights.competitors ?? []).filter(Boolean);
    const pains = (insights.pain_points ?? []).filter(Boolean);
    const steps = (insights.recommendations ?? []).filter(Boolean);

    return (
        <div className="space-y-3">
            <div className="flex items-start gap-2">
                <p className="text-sm text-gray-900 leading-relaxed flex-1">
                    {/* Номера заказов в тексте — ссылки: «дубль заказа №900624»
                        должен открываться щелчком (закон 02.10.2026). */}
                    <TextWithOrderLinks text={insights.summary} />
                </p>
                {urgency && (
                    <span className={`shrink-0 text-xs px-2 py-0.5 border rounded ${urgency.cls}`}>{urgency.label}</span>
                )}
            </div>
            <div className="space-y-1.5">
                {insights.last_contact_date && <Row label="Последний контакт">{ruDate(insights.last_contact_date)}</Row>}
                {insights.lpr?.name && (
                    <Row label={lprLabel(insights.lpr)}>
                        {insights.lpr.name}
                        {insights.lpr.role ? <span className="text-gray-500">, {insights.lpr.role}</span> : null}
                    </Row>
                )}
                {terms && <Row label="Сроки"><TextWithOrderLinks text={terms} /></Row>}
                {insights.budget?.constraints && <Row label="Условия по деньгам"><TextWithOrderLinks text={insights.budget.constraints} /></Row>}
                {pains.length > 0 && <Row label="Что важно клиенту"><List items={pains.slice(0, 4)} /></Row>}
                {competitors.length > 0 && <Row label="Конкуренты"><List items={competitors.slice(0, 4)} /></Row>}
                {steps.length > 0 && <Row label="Следующий шаг"><List items={steps.slice(0, 3)} /></Row>}
            </div>
        </div>
    );
}
