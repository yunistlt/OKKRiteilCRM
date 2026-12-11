'use client';

// Документы на согласовании: юрист читает договор, правит текст и решает —
// согласовать или вернуть менеджеру. Строка = один договор по заказу.
//
// Таблица — общая GoldTable по золотому стандарту (golds/GOLD_UI_TABLES.md),
// документ открывается боковой панелью (быстрый просмотр, золото §6): список
// с отбором остаётся на месте. Андрей 03.12.2026: «в других разделах юр отдела
// тоже должны быть таблицы по голду».
import { useCallback, useEffect, useMemo, useState } from 'react';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import GoldTable, { Dash, GoldSearch, type GoldColumn } from '@/components/ui/GoldTable';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';
import { FormError } from '@/components/ui/FormError';

type Contract = {
    id: number;
    order_number: string;
    /** `klient` — форму договора прислал клиент, остальное — наши договоры. */
    kind: string | null;
    title: string;
    status: string;
    statusLabel: string;
    version: number;
    terms_text: string | null;
    body_text: string | null;
    created_by: string | null;
    created_at: string;
    reviewed_by: string | null;
    review_comment: string | null;
};

/** Форма договора пришла от клиента: её текст мы не правим, только решаем. */
const isClientForm = (row: Contract) => row.kind === 'klient';

const formatDate = (value: string | null) =>
    value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '—';

export default function ApprovalsClient() {
    const [contracts, setContracts] = useState<Contract[]>([]);
    const [statuses, setStatuses] = useState<Array<{ code: string; label: string }>>([]);
    /**
     * Реестр открывается на ВСЕХ договорах: стандартные ложатся сюда сами и
     * согласования не требуют, но видеть их юрист должен (решение владельца
     * 12.10.2026). Нужен только разбор — фильтр «На согласовании» рядом.
     */
    const [status, setStatus] = useState('all');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [openId, setOpenId] = useState<number | null>(null);
    const [draft, setDraft] = useState('');
    const [comment, setComment] = useState('');
    const [saving, setSaving] = useState(false);
    const [note, setNote] = useState<string | null>(null);
    const [query, setQuery] = useState('');

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/legal/contracts/approvals?status=${status}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Не удалось получить список');
            setContracts(data.contracts || []);
            setStatuses(data.statuses || []);
            setError(null);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }, [status]);

    useEffect(() => {
        void load();
    }, [load]);

    const open = (row: Contract) => {
        setOpenId(row.id);
        setDraft(row.body_text || '');
        setComment('');
        setNote(null);
    };

    const act = async (action: 'approve' | 'rework' | 'revise') => {
        if (openId == null) return;
        setSaving(true);
        setNote(null);
        try {
            const res = await fetch('/api/legal/contracts/approvals', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contractId: openId,
                    action,
                    comment: comment.trim() || null,
                    bodyText: action === 'revise' ? draft : null,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Не получилось');
            setNote(data.note || 'Готово');
            if (action !== 'revise') setOpenId(null);
            await load();
        } catch (e: any) {
            setNote(e.message);
        } finally {
            setSaving(false);
        }
    };

    const current = contracts.find((c) => c.id === openId) || null;

    // Панель документа закрывается клавишей Esc — как все наши окна.
    useEffect(() => {
        if (openId === null) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenId(null); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [openId]);

    const rows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return contracts;
        return contracts.filter((row) =>
            [row.title, row.order_number, row.created_by, row.terms_text, row.review_comment]
                .filter(Boolean)
                .some((value) => String(value).toLowerCase().includes(needle)));
    }, [contracts, query]);

    const columns: GoldColumn<Contract>[] = useMemo(() => [
        {
            key: 'title', title: 'Документ', group: 'Основное', locked: true,
            render: (row) => <span className="font-semibold text-gray-900">{row.title}</span>,
            sortValue: (row) => row.title,
        },
        {
            key: 'order', title: 'Заказ', group: 'Основное', locked: true,
            render: (row) => <OrderNumberLink number={row.order_number} />,
            sortValue: (row) => row.order_number,
        },
        {
            key: 'status', title: 'Статус', group: 'Основное',
            render: (row) => row.statusLabel,
            sortValue: (row) => row.statusLabel,
        },
        {
            key: 'version', title: 'Редакция', group: 'Основное', align: 'right',
            render: (row) => row.version,
            sortValue: (row) => row.version,
        },
        {
            key: 'kind', title: 'Чья форма', group: 'Основное',
            render: (row) => (isClientForm(row) ? 'клиента' : 'наша'),
            sortValue: (row) => (isClientForm(row) ? 'клиента' : 'наша'),
        },
        {
            key: 'created_by', title: 'Составил', group: 'Кто и когда',
            render: (row) => row.created_by || <Dash />,
            sortValue: (row) => row.created_by,
        },
        {
            key: 'created_at', title: 'Когда', group: 'Кто и когда',
            render: (row) => formatDate(row.created_at),
            sortValue: (row) => row.created_at,
        },
        {
            key: 'terms', title: 'Условия / что проверить', group: 'Суть',
            render: (row) => (row.terms_text ? <div className="line-clamp-2" title={row.terms_text}>{row.terms_text}</div> : <Dash />),
            sortValue: (row) => row.terms_text,
        },
        {
            key: 'review', title: 'Замечание юриста', group: 'Суть',
            render: (row) => (row.review_comment ? <div className="line-clamp-2" title={row.review_comment}>{row.review_comment}</div> : <Dash />),
            sortValue: (row) => row.review_comment,
        },
        {
            key: 'file', title: 'Файл', group: 'Основное',
            render: (row) => (
                <a
                    href={`/api/legal/contracts/file?id=${row.id}`}
                    target="_blank"
                    rel="noopener"
                    className="font-semibold text-blue-700 hover:underline"
                >
                    {isClientForm(row) ? 'файл клиента' : 'PDF'}
                </a>
            ),
        },
    ], []);

    const filtersOn = status !== 'all' || Boolean(query);

    return (
        <div className="flex h-screen flex-col bg-gray-50 p-4">
            <div className="mb-3 shrink-0 border-b border-gray-200 pb-2">
                <h1 className="text-xl font-bold text-gray-900">Документы на согласовании</h1>
                <p className="mt-1 text-xs text-gray-500">
                    Договоры по заказам: менеджер составил — юрист читает, правит и согласовывает. Документ открывается по щелчку на строке.
                </p>
            </div>

            {error && <FormError>{error}</FormError>}

            <GoldTable
                viewKey="legal.approvals.table"
                columns={columns}
                rows={rows}
                rowKey={(row) => row.id}
                activeKey={openId}
                onRowClick={(row) => (openId === row.id ? setOpenId(null) : open(row))}
                defaultSort={{ key: 'created_at', dir: 'desc' }}
                loading={loading}
                emptyText={filtersOn ? 'Ничего не нашлось' : 'Документов здесь пока нет.'}
                toolbar={(
                    <>
                        {statuses.map((s) => (
                            <button
                                key={s.code}
                                type="button"
                                onClick={() => setStatus(s.code)}
                                className={`px-3 py-1 text-xs font-semibold ${status === s.code ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
                            >
                                {s.label}
                            </button>
                        ))}
                        <button
                            type="button"
                            onClick={() => setStatus('all')}
                            className={`px-3 py-1 text-xs font-semibold ${status === 'all' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
                        >
                            Все
                        </button>
                        <span className="ml-auto flex items-center gap-2">
                            <GoldSearch value={query} onChange={setQuery} placeholder="Поиск: документ, заказ, кто составил, условия" />
                            <ClearFiltersButton active={filtersOn} onClear={() => { setStatus('all'); setQuery(''); }} />
                        </span>
                    </>
                )}
            />

            {current && (
                <aside className="fixed right-0 top-0 z-[120] flex h-screen w-[640px] max-w-full flex-col border-l border-gray-300 bg-white text-xs">
                    <div className="flex items-start justify-between gap-3 border-b border-gray-200 bg-gray-100 px-4 py-3">
                        <div className="min-w-0">
                            <div className="text-[11px] uppercase tracking-wide text-gray-500">
                                {current.statusLabel} · редакция {current.version} · заказ <OrderNumberLink number={current.order_number} />
                            </div>
                            <div className="break-words text-sm font-semibold text-gray-900">{current.title}</div>
                            <div className="mt-0.5 text-gray-500">составил {current.created_by || '—'} · {formatDate(current.created_at)}</div>
                        </div>
                        <button type="button" onClick={() => setOpenId(null)} aria-label="Закрыть" className="px-2 text-xl leading-none text-gray-400 hover:text-gray-900">×</button>
                    </div>

                    <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
                        {/* Сам документ, а не только его текст: файл нужен и юристу,
                            и чтобы отправить клиенту (вопрос менеджера 08.10.2026). */}
                        <a
                            href={`/api/legal/contracts/file?id=${current.id}`}
                            target="_blank"
                            rel="noopener"
                            className="mb-2 inline-block font-semibold text-blue-700 hover:underline"
                        >
                            {isClientForm(current) ? 'Открыть файл клиента' : 'Открыть договор (PDF)'}
                        </a>
                        {current.terms_text && (
                            <div className="mb-2 text-gray-600">
                                {isClientForm(current) ? 'Менеджер просит проверить' : 'Условия от менеджера'}: {current.terms_text}
                            </div>
                        )}
                        {current.review_comment && <div className="mb-2 text-gray-600">Замечание юриста: {current.review_comment}</div>}
                        {/* Форму клиента правим не здесь: текст на экране — это то,
                            что прочитано из его файла, а сам файл у клиента. */}
                        {isClientForm(current) && (
                            <p className="mb-2 bg-amber-50 px-3 py-2 text-amber-900">
                                Договор на форме клиента. Ниже — текст, прочитанный из его файла:
                                поправить его здесь нельзя, решение пишите комментарием.
                                {!current.body_text && ' Текст из файла не прочитался — откройте сам файл.'}
                            </p>
                        )}
                        <textarea
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            readOnly={isClientForm(current)}
                            rows={24}
                            className={`w-full border border-gray-200 px-3 py-2 font-mono text-xs leading-relaxed ${isClientForm(current) ? 'bg-gray-50 text-gray-700' : ''}`}
                        />
                        <input
                            value={comment}
                            onChange={(e) => setComment(e.target.value)}
                            placeholder="Комментарий: что поправили или почему возвращаете"
                            className="mt-2 w-full border border-gray-200 px-3 py-2 text-xs"
                        />
                    </div>

                    <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 px-4 py-3">
                        {!isClientForm(current) && (
                            <button type="button" disabled={saving} onClick={() => act('revise')} className="border border-gray-300 bg-white px-3 py-1.5 font-semibold text-gray-800 disabled:opacity-50">
                                Сохранить правку
                            </button>
                        )}
                        <button type="button" disabled={saving} onClick={() => act('approve')} className="bg-green-700 px-3 py-1.5 font-semibold text-white disabled:opacity-50">
                            Согласовать
                        </button>
                        <button type="button" disabled={saving} onClick={() => act('rework')} className="bg-amber-600 px-3 py-1.5 font-semibold text-white disabled:opacity-50">
                            Вернуть на доработку
                        </button>
                        {note && <span className="text-gray-600">{note}</span>}
                    </div>
                </aside>
            )}
        </div>
    );
}
