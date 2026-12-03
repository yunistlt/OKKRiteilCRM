'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import GoldTable, { Dash, GoldSearch, type GoldColumn } from '@/components/ui/GoldTable';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';

/**
 * Правила юротдела — то, по чему ИИ-юрисконсульт проверяет договор.
 *
 * Выведены из разбора наших же договоров, поэтому у каждого правила показано
 * основание: на чём оно замечено. Правило можно поправить, выключить или
 * добавить своё — без выкатки, прямо отсюда.
 *
 * Список — общая таблица GoldTable по золотому стандарту (раздел договора —
 * колонкой, а не заголовками-группами). Андрей 03.12.2026: «в других разделах
 * юр отдела тоже должны быть таблицы по голду».
 */
type Rule = {
    id: number;
    topic: string;
    rule: string;
    severity: 'red' | 'watch' | 'norm';
    evidence: string | null;
    isActive: boolean;
    createdBy: string | null;
    updatedAt: string | null;
};

const SEVERITY: Record<Rule['severity'], { label: string; cls: string }> = {
    red: { label: 'Красная линия', cls: 'border-red-600 text-red-700' },
    watch: { label: 'Насторожиться', cls: 'border-amber-600 text-amber-700' },
    norm: { label: 'Наша норма', cls: 'border-emerald-600 text-emerald-700' },
};

const EMPTY: Omit<Rule, 'id' | 'createdBy' | 'updatedAt'> = {
    topic: '', rule: '', severity: 'watch', evidence: null, isActive: true,
};

export default function LegalKnowledgeClient() {
    const [rules, setRules] = useState<Rule[]>([]);
    const [loading, setLoading] = useState(true);
    const [note, setNote] = useState<string | null>(null);
    const [editId, setEditId] = useState<number | 'new' | null>(null);
    const [draft, setDraft] = useState(EMPTY);
    const [saving, setSaving] = useState(false);
    const [query, setQuery] = useState('');
    const [severity, setSeverity] = useState<'' | Rule['severity']>('');

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const res = await fetch('/api/legal/knowledge');
            const json = await res.json();
            if (!res.ok) throw new Error(json.error || 'Не удалось загрузить');
            setRules(json.rules || []);
        } catch (e: any) {
            setNote(e.message);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { void load(); }, [load]);

    const save = async () => {
        setSaving(true);
        setNote(null);
        try {
            const res = await fetch('/api/legal/knowledge', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...draft, id: editId === 'new' ? undefined : editId }),
            });
            const json = await res.json();
            if (!res.ok) throw new Error(json.error || 'Не сохранилось');
            setEditId(null);
            setDraft(EMPTY);
            await load();
            setNote('Сохранено. Следующая проверка договора пойдёт уже по новому правилу.');
        } catch (e: any) {
            setNote(e.message);
        } finally {
            setSaving(false);
        }
    };

    const toggle = async (row: Rule) => {
        await fetch('/api/legal/knowledge', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...row, isActive: !row.isActive }),
        });
        await load();
    };

    const rows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return rules.filter((row) =>
            (!severity || row.severity === severity)
            && (!needle || [row.topic, row.rule, row.evidence].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle))));
    }, [rules, query, severity]);

    const columns: GoldColumn<Rule>[] = useMemo(() => [
        {
            key: 'topic', title: 'Раздел договора', group: 'Основное', locked: true,
            render: (row) => <span className="font-semibold text-gray-900">{row.topic}</span>,
            sortValue: (row) => row.topic,
        },
        {
            key: 'severity', title: 'Насколько строго', group: 'Основное',
            render: (row) => (
                <span className={`border px-2 py-0.5 text-[11px] font-semibold uppercase ${SEVERITY[row.severity].cls}`}>
                    {SEVERITY[row.severity].label}
                </span>
            ),
            sortValue: (row) => ({ red: 0, watch: 1, norm: 2 }[row.severity]),
        },
        {
            key: 'rule', title: 'Правило', group: 'Основное', locked: true,
            render: (row) => <div className={row.isActive ? 'text-gray-900' : 'text-gray-400'}>{row.rule}</div>,
            sortValue: (row) => row.rule,
        },
        {
            key: 'evidence', title: 'Основание', group: 'Основное',
            render: (row) => (row.evidence ? <div className="line-clamp-3" title={row.evidence}>{row.evidence}</div> : <Dash />),
            sortValue: (row) => row.evidence,
        },
        {
            key: 'active', title: 'В проверке', group: 'Состояние',
            render: (row) => (row.isActive
                ? <span className="font-semibold text-green-700">да</span>
                : <span className="font-semibold text-amber-700">выключено</span>),
            sortValue: (row) => (row.isActive ? 0 : 1),
        },
        {
            key: 'updated', title: 'Изменено', group: 'Состояние', hiddenByDefault: true,
            render: (row) => (row.updatedAt ? new Date(row.updatedAt).toLocaleDateString('ru-RU') : <Dash />),
            sortValue: (row) => row.updatedAt,
        },
        {
            key: 'actions', title: 'Действия', group: 'Состояние', locked: true,
            render: (row) => (
                <div className="flex items-center gap-3 whitespace-nowrap">
                    <button
                        onClick={() => { setEditId(row.id); setDraft({ topic: row.topic, rule: row.rule, severity: row.severity, evidence: row.evidence, isActive: row.isActive }); }}
                        className="text-[11px] font-bold text-blue-700 hover:underline"
                    >
                        Править
                    </button>
                    <button onClick={() => void toggle(row)} className="text-[11px] font-bold text-gray-500 hover:underline">
                        {row.isActive ? 'Выключить' : 'Включить'}
                    </button>
                </div>
            ),
        },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    ], []);

    const filtersOn = Boolean(severity || query);

    return (
        <div className="flex h-screen flex-col bg-gray-50 p-4">
            <div className="mb-3 flex shrink-0 flex-wrap items-baseline justify-between gap-3 border-b border-gray-200 pb-2">
                <div>
                    <h1 className="text-xl font-black">Правила юротдела</h1>
                    <p className="mt-1 text-sm text-gray-600">
                        По ним ИИ-юрисконсульт проверяет каждый договор. Правило выключается, правится и
                        добавляется прямо здесь — выкатка не нужна.
                    </p>
                </div>
                <button
                    onClick={() => { setEditId('new'); setDraft(EMPTY); }}
                    className="border border-gray-900 bg-gray-900 px-3 py-1.5 text-sm font-semibold text-white"
                >
                    Добавить правило
                </button>
            </div>

            {note && <div className="mb-3 shrink-0 border-l-[3px] border-l-blue-600 bg-blue-50 px-3 py-2 text-sm text-blue-900">{note}</div>}

            {editId !== null && (
                <div className="mb-3 max-h-[50vh] shrink-0 overflow-auto border border-gray-300 bg-white p-3">
                    <div className="grid gap-2 md:grid-cols-[1fr_1fr]">
                        <label className="text-sm">
                            <span className="mb-1 block text-gray-600">Раздел договора</span>
                            <input
                                value={draft.topic}
                                onChange={(e) => setDraft({ ...draft, topic: e.target.value })}
                                placeholder="Оплата, Неустойка, Подсудность…"
                                className="w-full border border-gray-300 px-2 py-1"
                            />
                        </label>
                        <label className="text-sm">
                            <span className="mb-1 block text-gray-600">Насколько строго</span>
                            <select
                                value={draft.severity}
                                onChange={(e) => setDraft({ ...draft, severity: e.target.value as Rule['severity'] })}
                                className="w-full border border-gray-300 px-2 py-1"
                            >
                                <option value="red">Красная линия — так подписывать нельзя</option>
                                <option value="watch">Повод насторожиться — показать юристу</option>
                                <option value="norm">Наша норма — отклонение стоит объяснить</option>
                            </select>
                        </label>
                    </div>
                    <label className="mt-2 block text-sm">
                        <span className="mb-1 block text-gray-600">Правило — человеческим языком</span>
                        <textarea
                            value={draft.rule}
                            onChange={(e) => setDraft({ ...draft, rule: e.target.value })}
                            rows={3}
                            placeholder="Неустойка без потолка — красная линия. Потолок должен быть в тексте, обычный для нас — 10%."
                            className="w-full border border-gray-300 px-2 py-1"
                        />
                    </label>
                    <label className="mt-2 block text-sm">
                        <span className="mb-1 block text-gray-600">Основание — откуда правило (необязательно)</span>
                        <input
                            value={draft.evidence ?? ''}
                            onChange={(e) => setDraft({ ...draft, evidence: e.target.value })}
                            placeholder="Потолок 10% встречается в 23 наших договорах"
                            className="w-full border border-gray-300 px-2 py-1"
                        />
                    </label>
                    <div className="mt-2 flex items-center gap-3">
                        <button onClick={save} disabled={saving} className="border border-gray-900 bg-gray-900 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
                            {saving ? 'Сохраняю…' : 'Сохранить'}
                        </button>
                        <button onClick={() => { setEditId(null); setDraft(EMPTY); }} className="text-sm font-semibold text-gray-600 hover:underline">
                            Отменить
                        </button>
                    </div>
                </div>
            )}

            <GoldTable
                viewKey="legal.knowledge.table"
                columns={columns}
                rows={rows}
                rowKey={(row) => row.id}
                defaultSort={{ key: 'topic', dir: 'asc' }}
                loading={loading}
                emptyText={filtersOn ? 'Ничего не нашлось' : 'Правил пока нет.'}
                toolbar={(
                    <>
                        {([['', 'Все'], ['red', SEVERITY.red.label], ['watch', SEVERITY.watch.label], ['norm', SEVERITY.norm.label]] as const).map(([code, label]) => (
                            <button
                                key={code || 'all'}
                                onClick={() => setSeverity(code)}
                                className={`px-3 py-1 text-xs font-semibold ${severity === code ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
                            >
                                {label}
                            </button>
                        ))}
                        <span className="ml-auto flex items-center gap-2">
                            <GoldSearch value={query} onChange={setQuery} placeholder="Поиск: раздел, правило, основание" />
                            <ClearFiltersButton active={filtersOn} onClear={() => { setSeverity(''); setQuery(''); }} />
                        </span>
                    </>
                )}
            />
        </div>
    );
}
