'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { STATUS_ICONS } from '@/components/orders/StatusIcon';
import { mutedOnColor, textOnColor } from '@/lib/status-color';
import GoldTable, { Dash, GoldSearch, type GoldColumn } from '@/components/ui/GoldTable';

type Tab = 'transitions' | 'statuses' | 'groups';
const TABS: Array<[Tab, string]> = [['transitions', 'Переходы'], ['statuses', 'Статусы'], ['groups', 'Группы']];

interface CrmStatus {
    id: string;
    code: string;
    name: string;
    group_id: string | null;
    color: string | null;
    ordering: number;
    norm_days: number | null;
    is_working: boolean;
    /** Нельзя перевести заказ сюда, не написав причину словами. */
    requires_reason: boolean;
    /** Код шаблона письма клиенту при входе заказа в этот статус. */
    client_email_template: string | null;
    active: boolean;
    external_code: string | null;
    /** Галочки ИИ-агентов и ОКК (status_settings). */
    okk_watch: boolean;
    is_transcribable: boolean;
    is_ai_target: boolean;
    is_manager_load: boolean;
    /** Подсказка ИИ, когда выбирать этот статус. */
    ai_description: string | null;
}

interface CrmGroup {
    icon?: string | null;
    id: string;
    code: string;
    name: string;
    color: string | null;
    ordering: number;
    active: boolean;
}

/**
 * Экран статусов будущей внутренней CRM: матрица переходов, а вся настройка —
 * внутри неё. Клик по статусу открывает его карточку, клик по группе — состав группы.
 */
export default function StatusBoardClient() {
    const [statuses, setStatuses] = useState<CrmStatus[]>([]);
    const [groups, setGroups] = useState<CrmGroup[]>([]);
    const [pairs, setPairs] = useState<Set<string>>(new Set());
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [message, setMessage] = useState<string | null>(null);

    const [editStatus, setEditStatus] = useState<Partial<CrmStatus> | null>(null);
    const [editGroup, setEditGroup] = useState<Partial<CrmGroup> | null>(null);
    const [tab, setTab] = useState<Tab>('transitions');

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const res = await fetch('/api/crm-statuses');
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Не удалось загрузить статусы');
            setStatuses(data.statuses || []);
            setGroups(data.groups || []);
            setPairs(new Set(data.transitions || []));
            setDirty(false);
        } catch (e) {
            setMessage(e instanceof Error ? e.message : 'Не удалось загрузить статусы');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { load(); }, [load]);

    const ordered = useMemo(() => {
        const groupOrder = new Map(groups.map((g) => [g.id, g.ordering]));
        return statuses
            .filter((s) => s.active)
            .sort((a, b) => {
                const ga = a.group_id ? groupOrder.get(a.group_id) ?? 999 : 999;
                const gb = b.group_id ? groupOrder.get(b.group_id) ?? 999 : 999;
                return ga - gb || a.ordering - b.ordering || a.name.localeCompare(b.name);
            });
    }, [statuses, groups]);

    const groupOf = (s: CrmStatus) => groups.find((g) => g.id === s.group_id);

    /**
     * Статусы уже отсортированы по группам, поэтому полосу собираем отрезками подряд
     * идущих: сколько статусов группы идёт подряд — на столько ячеек она растянется.
     */
    const bands = useMemo(() => {
        const out: Array<{ id: string | null; name: string; color: string; span: number }> = [];
        for (const s of ordered) {
            const g = groups.find((x) => x.id === s.group_id);
            const id = g?.id ?? null;
            const last = out[out.length - 1];
            if (last && last.id === id) {
                last.span += 1;
            } else {
                out.push({ id, name: g?.name ?? 'Без группы', color: g?.color || '#f1f5f9', span: 1 });
            }
        }
        return out;
    }, [ordered, groups]);

    const toggle = (from: string, to: string) => {
        if (from === to) return;
        setPairs((prev) => {
            const next = new Set(prev);
            const key = `${from}>${to}`;
            if (next.has(key)) next.delete(key); else next.add(key);
            return next;
        });
        setDirty(true);
    };

    const saveTransitions = async () => {
        setSaving(true);
        setMessage(null);
        try {
            const res = await fetch('/api/crm-statuses', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind: 'transitions', pairs: Array.from(pairs) }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.details || data.error || 'Не удалось сохранить');
            setDirty(false);
            setMessage(`Переходы сохранены: ${data.saved}`);
        } catch (e) {
            setMessage(e instanceof Error ? e.message : 'Не удалось сохранить');
        } finally {
            setSaving(false);
        }
    };

    if (loading) return <div className="p-6 text-sm text-gray-500">Загружаем статусы…</div>;

    return (
        <div className="flex flex-col bg-white">
            <div className="px-6 pt-5">
                {/* Название раздела — в шапке приложения, здесь только пояснение. */}
                <p className="max-w-3xl text-sm text-gray-500">
                    Это статусы нашей будущей CRM — отдельные от RetailCRM. Клик по статусу открывает его
                    настройку, клик по группе — её настройку и состав.
                </p>

                {/* Три вкладки: матрица переходов и два списка — всех статусов и всех групп. */}
                <div className="mt-4 flex items-center gap-1 border-b border-gray-200">
                    {TABS.map(([code, label]) => (
                        <button
                            key={code}
                            type="button"
                            onClick={() => setTab(code)}
                            className={`border-b-2 px-4 py-2 text-sm font-black ${
                                tab === code ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800'
                            }`}
                        >
                            {label}
                            <span className="ml-1.5 font-normal text-gray-400">
                                {code === 'statuses' ? statuses.length : code === 'groups' ? groups.length : ''}
                            </span>
                        </button>
                    ))}
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-3">
                    <button
                        onClick={() => setEditStatus({ name: '', ordering: 100, is_working: true, active: true })}
                        className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                    >
                        + Статус
                    </button>
                    <button
                        onClick={() => setEditGroup({ name: '', ordering: 100, active: true })}
                        className="rounded-md border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
                    >
                        + Группа
                    </button>

                    {tab === 'transitions' && ordered.length > 1 && (
                        <>
                            <button
                                onClick={() => {
                                    const next = new Set<string>();
                                    for (const a of ordered) for (const b of ordered) if (a.id !== b.id) next.add(`${a.id}>${b.id}`);
                                    setPairs(next);
                                    setDirty(true);
                                }}
                                className="text-sm text-green-700 hover:underline"
                            >
                                ✓ Заполнить все
                            </button>
                            <button onClick={() => { setPairs(new Set()); setDirty(true); }} className="text-sm text-red-600 hover:underline">
                                ✕ Сбросить все
                            </button>
                            <button
                                onClick={saveTransitions}
                                disabled={saving || !dirty}
                                className="rounded-md bg-green-600 px-5 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:bg-gray-200 disabled:text-gray-500"
                            >
                                {saving ? 'Сохраняем…' : 'Сохранить переходы'}
                            </button>
                        </>
                    )}

                    {dirty && <span className="text-sm text-amber-700">Есть несохранённые изменения</span>}
                    {message && <span className="text-sm text-gray-600">{message}</span>}
                </div>
            </div>

            {tab === 'statuses' && (
                <StatusesList statuses={statuses} groups={groups} onOpen={setEditStatus} />
            )}

            {tab === 'groups' && (
                <GroupsList statuses={statuses} groups={groups} onOpen={setEditGroup} />
            )}

            {tab === 'transitions' && groups.length > 0 && (
                <div className="mt-4 px-6">
                    <p className="mb-2 text-sm text-gray-500">Группы статусов — клик открывает настройку и состав</p>
                    <div className="flex flex-wrap gap-2">
                        {groups.map((g) => (
                            <button
                                key={g.id}
                                onClick={() => setEditGroup(g)}
                                style={{ backgroundColor: g.color || '#f1f5f9', color: textOnColor(g.color || '#f1f5f9') }}
                                className="rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:border-blue-500"
                            >
                                {g.name} <span style={{ color: mutedOnColor(g.color || '#f1f5f9') }}>{statuses.filter((s) => s.group_id === g.id).length}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {tab === 'transitions' && (
            <div className="mt-4 overflow-x-auto px-6 pb-6">
                {ordered.length === 0 ? (
                    <p className="rounded-md border border-gray-200 bg-gray-50 px-4 py-6 text-sm text-gray-600">
                        Статусов пока нет. Заведите первый кнопкой «+ Статус» — или перенесите текущий набор
                        из RetailCRM разовым скриптом <code className="font-mono">scripts/seed-own-statuses.mjs</code>:
                        он скопирует статусы и проставит метку соответствия, но живой связи с их синком не создаст.
                    </p>
                ) : (
                    <table className="border-collapse text-sm">
                        <thead>
                            <tr>
                                <th className="sticky left-0 z-20 border border-gray-200 bg-gray-50" colSpan={2} />
                                {bands.map((b, i) => (
                                    <th
                                        key={`top-${b.id ?? 'none'}-${i}`}
                                        colSpan={b.span}
                                        style={{ backgroundColor: b.color, color: textOnColor(b.color) }}
                                        className="border border-gray-200 px-2 py-1 text-center text-[11px] font-semibold"
                                    >
                                        <button
                                            onClick={() => { const g = groups.find((x) => x.id === b.id); if (g) setEditGroup(g); }}
                                            disabled={!b.id}
                                            className="w-full truncate hover:underline disabled:cursor-default"
                                            title={b.id ? 'Настроить группу' : undefined}
                                        >
                                            {b.name}
                                        </button>
                                    </th>
                                ))}
                            </tr>
                            <tr>
                                <th className="sticky left-0 z-20 border border-gray-200 bg-gray-50 px-2 py-2 text-left text-xs font-normal text-gray-500" colSpan={2}>
                                    Начальный \ Конечный
                                </th>
                                {ordered.map((s) => (
                                    <th
                                        key={s.id}
                                        className="border border-gray-200 p-0 align-bottom"
                                        style={{ backgroundColor: groupOf(s)?.color || '#f8fafc', color: textOnColor(groupOf(s)?.color || '#f8fafc'), minWidth: 112, maxWidth: 112 }}
                                    >
                                        <button
                                            onClick={() => setEditStatus(s)}
                                            title="Настроить статус"
                                            className="block h-full w-full px-2 py-2 text-left text-xs font-medium leading-snug hover:underline"
                                        >
                                            {s.name}
                                        </button>
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {ordered.map((from, rowIndex) => {
                                // Полоса группы слева рисуется один раз на весь отрезок.
                                let band: { name: string; color: string; span: number; id: string | null } | null = null;
                                let seen = 0;
                                for (const b of bands) {
                                    if (rowIndex === seen) { band = b; break; }
                                    seen += b.span;
                                }
                                return (
                                <tr key={from.id}>
                                    {band && (
                                        <th
                                            rowSpan={band.span}
                                            style={{ backgroundColor: band.color, color: textOnColor(band.color) }}
                                            className="sticky left-0 z-20 border border-gray-200 px-1 py-2 align-top"
                                        >
                                            <button
                                                onClick={() => { const g = groups.find((x) => x.id === band!.id); if (g) setEditGroup(g); }}
                                                disabled={!band.id}
                                                title={band.id ? 'Настроить группу' : undefined}
                                                className="text-[11px] font-semibold hover:underline disabled:cursor-default"
                                                style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)', whiteSpace: 'nowrap' }}
                                            >
                                                {band.name}
                                            </button>
                                        </th>
                                    )}
                                    <th
                                        className="sticky left-8 z-10 border border-gray-200 p-0 text-left"
                                        style={{ backgroundColor: groupOf(from)?.color || '#f8fafc', color: textOnColor(groupOf(from)?.color || '#f8fafc'), minWidth: 220, maxWidth: 220 }}
                                    >
                                        <div className="px-3 py-2">
                                            <button
                                                onClick={() => setEditStatus(from)}
                                                title="Настроить статус"
                                                className="block w-full text-left text-xs font-medium leading-snug hover:underline"
                                            >
                                                {from.name}
                                            </button>
                                            <span className="mt-0.5 block text-[10px] font-normal" style={{ color: mutedOnColor(groupOf(from)?.color || '#f8fafc') }}>
                                                {groupOf(from) ? (
                                                    <button
                                                        onClick={() => setEditGroup(groupOf(from)!)}
                                                        title="Настроить группу"
                                                        className="underline decoration-dotted"
                                                        style={{ color: mutedOnColor(groupOf(from)?.color || '#f8fafc') }}
                                                    >
                                                        {groupOf(from)!.name}
                                                    </button>
                                                ) : 'Без группы'}
                                                {from.norm_days != null ? ` · норматив ${from.norm_days} дн.` : ''}
                                            </span>
                                        </div>
                                    </th>
                                    {ordered.map((to) => (
                                        <td key={to.id} className={`border border-gray-200 text-center ${from.id === to.id ? 'bg-gray-100' : ''}`}>
                                            {from.id !== to.id && (
                                                <input
                                                    type="checkbox"
                                                    checked={pairs.has(`${from.id}>${to.id}`)}
                                                    onChange={() => toggle(from.id, to.id)}
                                                    className="h-4 w-4 cursor-pointer rounded border-gray-300 text-blue-600"
                                                />
                                            )}
                                        </td>
                                    ))}
                                </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}

            </div>
            )}

            {editStatus && (
                <StatusModal
                    status={editStatus}
                    groups={groups}
                    onClose={() => setEditStatus(null)}
                    onSaved={() => { setEditStatus(null); load(); }}
                />
            )}

            {editGroup && (
                <GroupModal
                    group={editGroup}
                    statuses={statuses}
                    onClose={() => setEditGroup(null)}
                    onSaved={() => { setEditGroup(null); load(); }}
                />
            )}
        </div>
    );
}

const yes = (v: boolean | null | undefined) => (v ? <span className="font-semibold text-green-700">✓</span> : <Dash />);
const flag = (v: boolean | null | undefined) => (v ? 1 : 0);

function GroupChip({ group }: { group: CrmGroup | undefined }) {
    if (!group) return <span className="text-gray-500">Без группы</span>;
    const bg = group.color || '#f1f5f9';
    return <span className="px-2 py-0.5" style={{ backgroundColor: bg, color: textOnColor(bg) }}>{group.name}</span>;
}

/** Все статусы списком — и используемые, и выключенные (в матрице выключенных нет). */
function StatusesList({ statuses, groups, onOpen }: {
    statuses: CrmStatus[];
    groups: CrmGroup[];
    onOpen: (s: CrmStatus) => void;
}) {
    const [filter, setFilter] = useState<'all' | 'active' | 'off'>('active');
    const [query, setQuery] = useState('');
    const groupById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

    const rows = useMemo(() => {
        const q = query.trim().toLowerCase();
        return statuses
            .filter((s) => filter === 'all' || (filter === 'active' ? s.active : !s.active))
            .filter((s) => !q || s.name.toLowerCase().includes(q) || (groupById.get(s.group_id ?? '')?.name ?? '').toLowerCase().includes(q));
    }, [statuses, filter, query, groupById]);

    const groupOrder = (s: CrmStatus) => (s.group_id ? groupById.get(s.group_id)?.ordering ?? 999 : 999);

    const columns: GoldColumn<CrmStatus>[] = [
        { key: 'name', title: 'Статус', locked: true, render: (s) => <span className="font-medium text-gray-900">{s.name}</span>, sortValue: (s) => s.name },
        { key: 'group', title: 'Группа', render: (s) => <GroupChip group={groupById.get(s.group_id ?? '')} />, sortValue: (s) => groupOrder(s) * 10000 + s.ordering },
        { key: 'ordering', title: 'Порядок', align: 'right', render: (s) => s.ordering, sortValue: (s) => s.ordering },
        { key: 'norm', title: 'Норматив, дн.', align: 'right', render: (s) => s.norm_days ?? <Dash />, sortValue: (s) => s.norm_days },
        { key: 'active', title: 'Используется', align: 'center', render: (s) => yes(s.active), sortValue: (s) => flag(s.active) },
        { key: 'working', title: 'Рабочий', group: 'Работа', align: 'center', render: (s) => yes(s.is_working), sortValue: (s) => flag(s.is_working) },
        { key: 'reason', title: 'Причина словами', group: 'Работа', align: 'center', render: (s) => yes(s.requires_reason), sortValue: (s) => flag(s.requires_reason) },
        { key: 'letter', title: 'Письмо клиенту', group: 'Работа', align: 'center', render: (s) => yes(!!s.client_email_template), sortValue: (s) => flag(!!s.client_email_template) },
        { key: 'okk', title: 'Контроль зависания', group: 'ИИ и ОКК', align: 'center', render: (s) => yes(s.okk_watch), sortValue: (s) => flag(s.okk_watch) },
        { key: 'transcribe', title: 'Звонки в текст', group: 'ИИ и ОКК', align: 'center', render: (s) => yes(s.is_transcribable), sortValue: (s) => flag(s.is_transcribable) },
        { key: 'ai', title: 'ИИ может перевести', group: 'ИИ и ОКК', align: 'center', render: (s) => yes(s.is_ai_target), sortValue: (s) => flag(s.is_ai_target) },
        { key: 'load', title: 'Нагрузка менеджера', group: 'ИИ и ОКК', align: 'center', render: (s) => yes(s.is_manager_load), sortValue: (s) => flag(s.is_manager_load) },
        { key: 'ai_description', title: 'Описание для ИИ', group: 'ИИ и ОКК', hiddenByDefault: true, render: (s) => s.ai_description || <Dash /> },
    ];

    const btn = (code: typeof filter, label: string, count: number) => (
        <button
            onClick={() => setFilter(code)}
            className={`px-3 py-1 text-xs font-semibold ${filter === code ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
        >
            {label} <span className="font-normal opacity-70">{count}</span>
        </button>
    );

    return (
        <div className="mt-4 flex h-[calc(100vh-260px)] min-h-[420px] flex-col px-6 pb-4">
            <GoldTable
                viewKey="settings.statuses.list"
                columns={columns}
                rows={rows}
                rowKey={(s) => s.id}
                onRowClick={onOpen}
                defaultSort={{ key: 'group', dir: 'asc' }}
                emptyText="Статусов не нашлось"
                toolbar={(
                    <>
                        {btn('active', 'Используются', statuses.filter((s) => s.active).length)}
                        {btn('off', 'Выключены', statuses.filter((s) => !s.active).length)}
                        {btn('all', 'Все', statuses.length)}
                        <span className="ml-2"><GoldSearch value={query} onChange={setQuery} placeholder="Поиск: статус или группа" /></span>
                    </>
                )}
            />
        </div>
    );
}

/** Все группы списком: порядок, сколько статусов, используется ли. */
function GroupsList({ statuses, groups, onOpen }: {
    statuses: CrmStatus[];
    groups: CrmGroup[];
    onOpen: (g: CrmGroup) => void;
}) {
    const members = (g: CrmGroup) => statuses.filter((s) => s.group_id === g.id);
    const columns: GoldColumn<CrmGroup>[] = [
        { key: 'name', title: 'Группа', locked: true, render: (g) => <GroupChip group={g} />, sortValue: (g) => g.name },
        { key: 'ordering', title: 'Порядок', align: 'right', render: (g) => g.ordering, sortValue: (g) => g.ordering },
        { key: 'count', title: 'Используются', align: 'right', render: (g) => members(g).filter((s) => s.active).length, sortValue: (g) => members(g).filter((s) => s.active).length },
        { key: 'total', title: 'Всего статусов', align: 'right', render: (g) => members(g).length, sortValue: (g) => members(g).length },
        {
            key: 'statuses',
            title: 'Состав',
            // Выключенные статусы — серым: в работе их нет, но в группе они числятся.
            render: (g) => {
                const list = members(g).sort((a, b) => Number(b.active) - Number(a.active) || a.ordering - b.ordering);
                if (!list.length) return <Dash />;
                return list.map((s, i) => (
                    <span key={s.id} className={s.active ? 'text-gray-900' : 'text-gray-400'}>
                        {s.name}{i < list.length - 1 ? ', ' : ''}
                    </span>
                ));
            },
        },
        { key: 'active', title: 'Группа включена', align: 'center', render: (g) => yes(g.active), sortValue: (g) => flag(g.active) },
    ];
    const noGroup = statuses.filter((s) => !s.group_id).length;

    return (
        <div className="mt-4 flex h-[calc(100vh-260px)] min-h-[420px] flex-col px-6 pb-4">
            <GoldTable
                viewKey="settings.status-groups.list"
                columns={columns}
                rows={groups}
                rowKey={(g) => g.id}
                onRowClick={onOpen}
                defaultSort={{ key: 'ordering', dir: 'asc' }}
                emptyText="Групп пока нет. Первая заводится кнопкой «+ Группа»."
                toolbar={noGroup > 0 ? <span className="text-xs text-amber-700">Без группы: {noGroup} стат.</span> : undefined}
            />
        </div>
    );
}

function StatusModal({ status, groups, onClose, onSaved }: {
    status: Partial<CrmStatus>;
    groups: CrmGroup[];
    onClose: () => void;
    onSaved: () => void;
}) {
    const [draft, setDraft] = useState<Partial<CrmStatus>>(status);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const isNew = !status.id;
    // Шаблоны писем для выбора «что отправить клиенту». Берём только готовые
    // тексты: письмо от ИИ уходит без человека, вычитать его некому.
    const [letterTemplates, setLetterTemplates] = useState<Array<{ code: string; name: string }>>([]);

    useEffect(() => {
        fetch('/api/settings/templates?kind=email&active=true')
            .then((r) => r.json())
            .then((d) => setLetterTemplates(
                ((d?.email ?? []) as any[])
                    .filter((t) => t.mode !== 'ai')
                    .map((t) => ({ code: String(t.code), name: String(t.name) })),
            ))
            .catch(() => setLetterTemplates([]));
    }, []);

    const save = async () => {
        if (!draft.name?.trim()) { setError('Название обязательно.'); return; }
        setSaving(true);
        setError(null);
        try {
            const res = await fetch('/api/crm-statuses', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    kind: 'status',
                    id: draft.id,
                    name: draft.name.trim(),
                    groupId: draft.group_id ?? null,
                    // Цвет статуса не храним — он всегда цвет его группы.
                    color: null,
                    ordering: draft.ordering ?? 100,
                    normDays: draft.norm_days ?? null,
                    isWorking: draft.is_working ?? true,
                    requiresReason: draft.requires_reason ?? false,
                    clientEmailTemplate: draft.client_email_template || null,
                    active: draft.active ?? true,
                    agent: {
                        okkWatch: draft.okk_watch ?? false,
                        transcribable: draft.is_transcribable ?? false,
                        aiTarget: draft.is_ai_target ?? false,
                        managerLoad: draft.is_manager_load ?? false,
                    },
                    aiDescription: draft.ai_description ?? null,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error === 'code_taken' ? 'Статус с таким кодом уже есть' : (data.details || data.error || 'Не удалось сохранить'));
            onSaved();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Не удалось сохранить');
        } finally {
            setSaving(false);
        }
    };

    const remove = async () => {
        if (!draft.id || !confirm(`Удалить статус «${draft.name}»? Его переходы тоже исчезнут.`)) return;
        await fetch(`/api/crm-statuses?kind=status&id=${draft.id}`, { method: 'DELETE' });
        onSaved();
    };

    return (
        <Modal title={isNew ? 'Новый статус' : draft.name || 'Статус'} onClose={onClose}>
            <div className="grid gap-4 md:grid-cols-2">
                <Labeled label="Название">
                    <input
                        value={draft.name ?? ''}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                </Labeled>
                <Labeled label="Группа">
                    <select
                        value={draft.group_id ?? ''}
                        onChange={(e) => setDraft({ ...draft, group_id: e.target.value || null })}
                        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    >
                        <option value="">Без группы</option>
                        {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                    </select>
                </Labeled>
                <Labeled label="Порядок в группе">
                    <input
                        type="number"
                        value={draft.ordering ?? 100}
                        onChange={(e) => setDraft({ ...draft, ordering: Number(e.target.value) })}
                        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                </Labeled>
                <Labeled label="Норматив времени в статусе, дней">
                    <input
                        type="number"
                        min={0}
                        placeholder="не задан"
                        value={draft.norm_days ?? ''}
                        onChange={(e) => setDraft({ ...draft, norm_days: e.target.value === '' ? null : Number(e.target.value) })}
                        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                </Labeled>
                <Labeled label="Цвет">
                    {/* Цвет назначается группе, у статуса своего цвета нет
                        (решение владельца 01.10.2026): иначе доска и список
                        заказов расходились в цвете одного и того же этапа. */}
                    <div className="flex items-center gap-2 text-sm text-gray-600">
                        <span
                            className="h-6 w-6 border border-gray-300"
                            style={{ backgroundColor: groups.find((g) => g.id === draft.group_id)?.color || '#f1f5f9' }}
                        />
                        <span>
                            {draft.group_id
                                ? `Берётся у группы «${groups.find((g) => g.id === draft.group_id)?.name ?? 'Без группы'}»`
                                : 'Группа не выбрана — цвета не будет'}
                        </span>
                    </div>
                </Labeled>
            </div>

            <div className="mt-4 space-y-2">
                <Check label="Рабочий статус — заказ считается в работе" checked={draft.is_working ?? true} onChange={(v) => setDraft({ ...draft, is_working: v })} />
                {/* Решение владельца 05.10.2026: как в RetailCRM — при смене
                    статуса спрашиваем причину окном. Где спрашивать, решает
                    галочка, а не зашитый в код список статусов. */}
                <Check label="Спрашивать причину словами — без неё в статус не пустим" checked={draft.requires_reason ?? false} onChange={(v) => setDraft({ ...draft, requires_reason: v })} />
                <Check label="Используется" checked={draft.active ?? true} onChange={(v) => setDraft({ ...draft, active: v })} />
            </div>

            {/* Перенесено с экрана «Статусы заказов»: настройка статуса — в одном окне. */}
            <div className="mt-5 border-t border-gray-200 pt-4">
                <div className="mb-2 text-sm font-semibold text-gray-900">ИИ-агенты и контроль качества</div>
                <div className="space-y-2">
                    <Check label="Контроль зависания — подсвечиваем заказ, если он застрял в статусе" checked={draft.okk_watch ?? false} onChange={(v) => setDraft({ ...draft, okk_watch: v })} />
                    <Check label="Переводить звонки в текст по заказам в этом статусе" checked={draft.is_transcribable ?? false} onChange={(v) => setDraft({ ...draft, is_transcribable: v })} />
                    <Check label="ИИ может перевести заказ в этот статус" checked={draft.is_ai_target ?? false} onChange={(v) => setDraft({ ...draft, is_ai_target: v })} />
                    <Check label="Считать в нагрузке менеджера при раздаче заявок" checked={draft.is_manager_load ?? false} onChange={(v) => setDraft({ ...draft, is_manager_load: v })} />
                </div>
                <div className="mt-3">
                    <Labeled label="Описание для ИИ — когда выбирать этот статус">
                        <textarea
                            rows={3}
                            value={draft.ai_description ?? ''}
                            onChange={(e) => setDraft({ ...draft, ai_description: e.target.value })}
                            placeholder="Например: клиент отказался из-за высокой цены"
                            className="w-full border border-gray-300 px-3 py-2 text-sm"
                        />
                    </Labeled>
                </div>
            </div>

            {/* Доработка №94 (Лена Парфёнова): в RetailCRM письмо «оплата
                поступила, передали в производство» слал триггер. У себя это
                настройка статуса, а не список в коде. */}
            <div className="mt-4">
                <Labeled label="Письмо клиенту при входе в статус">
                    <select
                        value={draft.client_email_template ?? ''}
                        onChange={(e) => setDraft({ ...draft, client_email_template: e.target.value || null })}
                        className="w-full border border-gray-300 px-3 py-2 text-sm"
                    >
                        <option value="">Не отправлять</option>
                        {letterTemplates.map((t) => (
                            <option key={t.code} value={t.code}>{t.name}</option>
                        ))}
                    </select>
                </Labeled>
                <p className="mt-1.5 text-xs text-gray-500">
                    Письмо уходит само, без менеджера: на почту, по которой уже переписывались
                    по заказу, с подписью менеджера заказа. По одному заказу — один раз.
                </p>
            </div>

            {draft.external_code && (
                <p className="mt-3 text-xs text-gray-500">Соответствует статусу RetailCRM: <code className="font-mono">{draft.external_code}</code></p>
            )}

            {error && <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

            <div className="mt-5 flex items-center gap-3">
                <button onClick={save} disabled={saving} className="rounded-md bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:bg-gray-200 disabled:text-gray-500">
                    {saving ? 'Сохраняем…' : 'Сохранить'}
                </button>
                <button onClick={onClose} className="rounded-md border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50">Отменить</button>
                {!isNew && <button onClick={remove} className="ml-auto text-sm text-red-600 hover:underline">Удалить статус</button>}
            </div>
        </Modal>
    );
}

function GroupModal({ group, statuses, onClose, onSaved }: {
    group: Partial<CrmGroup>;
    statuses: CrmStatus[];
    onClose: () => void;
    onSaved: () => void;
}) {
    const [draft, setDraft] = useState<Partial<CrmGroup>>(group);
    const [members, setMembers] = useState<string[]>(statuses.filter((s) => s.group_id === group.id).map((s) => s.id));
    // Поиск по составу: статусов под шестьдесят, нужный глазами не находится
    // (просьба владельца 05.10.2026 — искал «Дубль заявки» и не нашёл).
    const [query, setQuery] = useState('');
    const needle = query.trim().toLowerCase();
    // Отметки хранятся в members, поэтому скрытые поиском статусы не теряются.
    const shown = needle ? statuses.filter((s) => s.name.toLowerCase().includes(needle)) : statuses;
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const isNew = !group.id;

    const save = async () => {
        if (!draft.name?.trim()) { setError('Название обязательно.'); return; }
        setSaving(true);
        setError(null);
        try {
            const res = await fetch('/api/crm-statuses', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    kind: 'group',
                    id: draft.id,
                    name: draft.name.trim(),
                    color: draft.color ?? null,
                    icon: draft.icon ?? null,
                    ordering: draft.ordering ?? 100,
                    active: draft.active ?? true,
                    members,
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.details || data.error || 'Не удалось сохранить');
            onSaved();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Не удалось сохранить');
        } finally {
            setSaving(false);
        }
    };

    const remove = async () => {
        if (!draft.id || !confirm(`Удалить группу «${draft.name}»? Статусы останутся, но без группы.`)) return;
        await fetch(`/api/crm-statuses?kind=group&id=${draft.id}`, { method: 'DELETE' });
        onSaved();
    };

    return (
        <Modal title={isNew ? 'Новая группа' : `Группа «${draft.name}»`} onClose={onClose}>
            <div className="grid gap-4 md:grid-cols-3">
                <Labeled label="Название">
                    <input
                        value={draft.name ?? ''}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                </Labeled>
                <Labeled label="Порядок">
                    <input
                        type="number"
                        value={draft.ordering ?? 100}
                        onChange={(e) => setDraft({ ...draft, ordering: Number(e.target.value) })}
                        className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                    />
                </Labeled>
                <Labeled label="Цвет">
                    <input
                        type="color"
                        value={draft.color || '#eef2f7'}
                        onChange={(e) => setDraft({ ...draft, color: e.target.value })}
                        className="h-9 w-full cursor-pointer rounded border border-gray-300"
                    />
                </Labeled>
                {/* Иконка этапа: по ней менеджер узнаёт этап быстрее, чем читает
                    название. В RetailCRM так же, но по API они её не отдают. */}
                <Labeled label="Иконка">
                    <div className="flex flex-wrap gap-1">
                        <button
                            type="button"
                            onClick={() => setDraft({ ...draft, icon: null })}
                            title="Без иконки"
                            className={`flex h-8 w-8 items-center justify-center border text-xs ${!draft.icon ? 'border-blue-600 bg-blue-50' : 'border-gray-300'}`}
                        >
                            —
                        </button>
                        {STATUS_ICONS.map((item) => (
                            <button
                                key={item.code}
                                type="button"
                                onClick={() => setDraft({ ...draft, icon: item.code })}
                                title={item.label}
                                className={`flex h-8 w-8 items-center justify-center border ${draft.icon === item.code ? 'border-blue-600 bg-blue-50' : 'border-gray-300 hover:bg-gray-50'}`}
                            >
                                <item.Icon size={16} strokeWidth={2.5} />
                            </button>
                        ))}
                    </div>
                </Labeled>
            </div>

            <div className="mb-2 mt-4 flex items-center gap-3">
                <p className="text-sm text-gray-500">Состав группы — снятые останутся без группы</p>
                <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Поиск статуса"
                    className="ml-auto w-56 rounded-md border border-gray-300 px-3 py-1.5 text-sm"
                />
            </div>
            <div className="max-h-[40vh] overflow-y-auto rounded-md border border-gray-200">
                {statuses.length === 0 && <p className="px-3 py-3 text-sm text-gray-500">Статусов пока нет.</p>}
                {statuses.length > 0 && shown.length === 0 && (
                    <p className="px-3 py-3 text-sm text-gray-500">Такого статуса нет — проверьте написание.</p>
                )}
                {shown.map((s) => (
                    <label key={s.id} className="flex cursor-pointer items-center gap-2 border-b border-gray-100 px-3 py-2 text-sm last:border-b-0 hover:bg-gray-50">
                        <input
                            type="checkbox"
                            checked={members.includes(s.id)}
                            onChange={() => setMembers((prev) => prev.includes(s.id) ? prev.filter((c) => c !== s.id) : [...prev, s.id])}
                            className="h-4 w-4 rounded border-gray-300 text-blue-600"
                        />
                        {/* Цвет — всегда цвет группы: у статуса своего нет. */}
                        <span className="h-3 w-3" style={{ backgroundColor: members.includes(s.id) ? (draft.color || '#eef2f7') : '#e5e7eb' }} />
                        <span className="flex-1">{s.name}</span>
                        {s.group_id && s.group_id !== group.id && <span className="text-xs text-gray-400">сейчас в другой группе</span>}
                    </label>
                ))}
            </div>

            {error && <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

            <div className="mt-5 flex items-center gap-3">
                <button onClick={save} disabled={saving} className="rounded-md bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:bg-gray-200 disabled:text-gray-500">
                    {saving ? 'Сохраняем…' : 'Сохранить'}
                </button>
                <button onClick={onClose} className="rounded-md border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50">Отменить</button>
                {!isNew && <button onClick={remove} className="ml-auto text-sm text-red-600 hover:underline">Удалить группу</button>}
            </div>
        </Modal>
    );
}

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
            <div onClick={(e) => e.stopPropagation()} className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-6 shadow-xl">
                <div className="mb-4 flex items-center justify-between">
                    <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
                    <button onClick={onClose} className="text-2xl leading-none text-gray-400 hover:text-gray-700">×</button>
                </div>
                {children}
            </div>
        </div>
    );
}

function Labeled({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div>
            <label className="mb-1.5 block text-sm text-gray-500">{label}</label>
            {children}
        </div>
    );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
    return (
        <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-800">
            <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 rounded border-gray-300 text-blue-600" />
            {label}
        </label>
    );
}
