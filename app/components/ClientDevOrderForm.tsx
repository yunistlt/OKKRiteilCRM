'use client';

/**
 * Новый заказ менеджера по развитию клиентов (владелец 15.12.2026): клиент по
 * телефону назвал потребность — заказ заводится из его карточки, все данные и
 * менеджер уже стоят, статус «Новый». Ярослав пишет только потребность; заказ
 * сразу уходит в «Мой день» менеджера клиента.
 *
 * Данные показываем те же, что запишет сервер (devOrderDraft), — не своя копия.
 */
import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { FormError } from '@/components/ui/FormError';

type Draft = {
    clientId: number;
    companyName: string | null;
    inn: string | null;
    contactName: string | null;
    phone: string | null;
    email: string | null;
    managerName: string | null;
};

type Created = { number: string; manager: string; warning: string | null };

export default function ClientDevOrderForm() {
    const clientId = Number(useSearchParams().get('client') ?? 0) || null;
    const [draft, setDraft] = useState<Draft | null>(null);
    const [need, setNeed] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [created, setCreated] = useState<Created | null>(null);

    useEffect(() => {
        if (!clientId) return;
        let alive = true;
        fetch(`/api/orders/create?client=${clientId}`)
            .then(async (r) => {
                const payload = await r.json();
                if (!r.ok) throw new Error(payload.error || 'Карточка клиента не загрузилась');
                if (alive) setDraft(payload.draft);
            })
            .catch((e: any) => { if (alive) setError(e?.message || 'Карточка клиента не загрузилась — обновите страницу'); });
        return () => { alive = false; };
    }, [clientId]);

    const submit = async () => {
        setSaving(true);
        setError(null);
        try {
            const r = await fetch('/api/orders/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ customerId: clientId, customerComment: need, items: [] }),
            });
            const payload = await r.json();
            if (!r.ok) throw new Error(payload.error || 'Не удалось создать заказ');
            setCreated({ number: String(payload.number), manager: payload.manager, warning: payload.warning ?? null });
        } catch (e: any) {
            setError(e?.message || 'Не удалось создать заказ');
        } finally {
            setSaving(false);
        }
    };

    if (!clientId) {
        return (
            <div className="bg-gray-50 p-4 text-sm text-gray-800">
                Новый заказ заводится из карточки клиента — кнопка «+ Новый заказ».{' '}
                <a href="/clients" className="font-semibold text-blue-700 hover:underline">Открыть клиентов</a>
            </div>
        );
    }

    if (created) {
        return (
            <div className="max-w-3xl space-y-3 bg-gray-50 p-4 text-sm text-gray-900">
                <h1 className="text-xl font-bold">
                    Заказ <a href={`/orders?order=${encodeURIComponent(created.number)}`} className="text-blue-700 hover:underline">№{created.number}</a> создан
                </h1>
                <p>Он ушёл менеджеру: <b>{created.manager}</b>. Менеджер увидит его в «Моём дне».</p>
                {created.warning && <FormError>{created.warning}</FormError>}
                <a href={`/clients/${clientId}`} className="inline-block bg-gray-900 px-4 py-2 font-semibold text-white hover:bg-gray-700">
                    Вернуться в карточку клиента
                </a>
            </div>
        );
    }

    const rows: Array<[string, string]> = draft
        ? [
            ['Компания', draft.companyName || 'в карточке не указана'],
            ['ИНН', draft.inn || 'в карточке не указан'],
            ['Контактное лицо', draft.contactName || 'в карточке не указано'],
            ['Телефон', draft.phone || 'в карточке не указан'],
            ['Почта', draft.email || 'в карточке не указана'],
            ['Менеджер', draft.managerName || 'назначит система: у клиента нет работающего менеджера'],
            ['Статус', 'Новый'],
        ]
        : [];

    return (
        <div className="max-w-3xl space-y-4 bg-gray-50 p-4">
            <h1 className="border-b border-gray-200 pb-2 text-xl font-bold text-gray-900">Новый заказ</h1>

            <div data-train="order-new-client" className="bg-white p-4 text-sm">
                <div className="mb-3 text-xs font-bold uppercase tracking-wide text-gray-700">Из карточки клиента</div>
                {!draft && !error && <p className="text-gray-500">Загружаю…</p>}
                <dl className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
                    {rows.map(([label, value]) => (
                        <div key={label} className="contents">
                            <dt className="text-gray-500">{label}</dt>
                            <dd className="break-words font-semibold text-gray-900">{value}</dd>
                        </div>
                    ))}
                </dl>
            </div>

            <label data-train="order-new-need" className="block bg-white p-4">
                <span className="mb-1 block text-xs font-bold uppercase tracking-wide text-gray-700">Что нужно клиенту</span>
                <textarea
                    value={need}
                    onChange={(e) => setNeed(e.target.value)}
                    rows={5}
                    maxLength={2000}
                    autoFocus
                    placeholder="Что нужно клиенту, своими словами"
                    className="w-full border border-gray-300 px-2 py-1.5 text-sm"
                />
            </label>

            {error && <FormError>{error}</FormError>}

            <button
                data-train="order-new-create"
                onClick={submit}
                disabled={saving || !draft || !need.trim()}
                className="bg-gray-900 px-5 py-2 text-sm font-semibold text-white hover:bg-gray-700 disabled:bg-gray-300"
            >
                {saving ? 'Сохраняю…' : 'Сохранить'}
            </button>
        </div>
    );
}
