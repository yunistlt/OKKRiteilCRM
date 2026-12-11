'use client';

/**
 * «Где спотыкаются» — отчёт по журналу действий в интерфейсе.
 *
 * Решение владельца 09.12.2026: видеть, где люди спотыкаются, где им непонятно
 * и какие клики лишние. Данные — таблица ui_events (пишет lib/ui-events/tracker.ts),
 * сводки — /api/settings/ui-events. Таблицы — общая GoldTable (golds/GOLD_UI_TABLES.md).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import GoldTable, { Dash, GoldSearch, type GoldColumn } from '@/components/ui/GoldTable';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';
import { formatIntRu } from '@/lib/format';
import { UI_AUDIT_SCREENS } from '@/lib/ui-audit/screens';
import type { UiReport } from '@/lib/ui-events/report';
import { FormError } from '@/components/ui/FormError';

type TabKey = 'screens' | 'rage' | 'dead' | 'abandons' | 'errors' | 'buttons' | 'people';

const TABS: Array<{ key: TabKey; label: string; hint: string }> = [
    { key: 'screens', label: 'Экраны', hint: 'Сверху — экраны, где больше всего проблем. Медиана — сколько обычно человек проводит на экране; клики на заход — сколько нажатий делает за один заход.' },
    { key: 'rage', label: 'Злые клики', hint: 'Три и больше щелчков в одно место за секунду: кнопка не отвечает, тормозит или непонятно, нажалась ли.' },
    { key: 'dead', label: 'Мёртвые клики', hint: 'Щелчок, после которого на экране ничего не изменилось: человек принял надпись за кнопку или кнопка не работает. «С рукой» — доля щелчков, где курсор был «рукой».' },
    { key: 'abandons', label: 'Брошенные формы', hint: 'Человек начал вводить текст и ушёл с экрана, ничего не сохранив. В колонке — поля, которые он заполнял.' },
    { key: 'errors', label: 'Ошибки', hint: 'Ошибки страницы и ответы нашего сервера с ошибкой, которые видел человек.' },
    { key: 'buttons', label: 'Кнопки', hint: 'Самые нажимаемые элементы. Частое нажатие одной и той же кнопки подряд — повод убрать лишний шаг.' },
    { key: 'people', label: 'Люди', hint: 'Кто сколько работал в системе и сколько раз спотыкался. Активное время — пока вкладка была на экране.' },
];

const PERIODS = [
    { days: 1, label: 'Сутки' },
    { days: 7, label: '7 дней' },
    { days: 30, label: '30 дней' },
    { days: 90, label: '90 дней' },
];

const ROLE_LABELS: Record<string, string> = {
    admin: 'Администратор', okk: 'ОКК', rop: 'РОП', manager: 'Менеджер', jurist: 'Юрист',
    logistics: 'Логист', logistics_view: 'Логист (просмотр)', buhgalter: 'Бухгалтер', demo: 'Демо',
};

/** Шаблон маршрута из реестра экранов → вид, в каком журнал пишет адрес ([id]). */
const SCREEN_TITLES = new Map(
    UI_AUDIT_SCREENS.map((s) => [s.route.replace(/\[[^\]]+\]/g, '[id]'), s.title] as const),
);

function ScreenCell({ path }: { path: string }) {
    const title = SCREEN_TITLES.get(path);
    return (
        <div className="min-w-0">
            <div className="truncate font-semibold text-gray-900">{title || path}</div>
            {title && <div className="truncate text-[11px] text-gray-500">{path}</div>}
        </div>
    );
}

const formatDate = (value: string) =>
    value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '—';

const num = (v: number) => (v ? formatIntRu(v) : <Dash />);
/** Проблемные цифры — красным, чтобы глаз сразу их находил. */
const bad = (v: number) => (v ? <span className="font-semibold text-red-700">{formatIntRu(v)}</span> : <Dash />);

const screenCol = <T extends { path: string }>(): GoldColumn<T> => ({
    key: 'path', title: 'Экран', locked: true,
    render: (r) => <ScreenCell path={r.path} />, sortValue: (r) => SCREEN_TITLES.get(r.path) || r.path,
});
const targetCol = <T extends { target: string | null }>(title: string): GoldColumn<T> => ({
    key: 'target', title, render: (r) => (r.target ? <span title={r.target}>{r.target}</span> : <Dash />), sortValue: (r) => r.target,
});
const countCol = <T extends { count: number }>(title = 'Раз'): GoldColumn<T> => ({
    key: 'count', title, align: 'right', render: (r) => formatIntRu(r.count), sortValue: (r) => r.count,
});
const peopleCol = <T extends { people: number }>(): GoldColumn<T> => ({
    key: 'people', title: 'Людей', align: 'right', render: (r) => formatIntRu(r.people), sortValue: (r) => r.people,
});
const lastCol = <T extends { lastAt: string }>(): GoldColumn<T> => ({
    key: 'lastAt', title: 'Последний раз', render: (r) => formatDate(r.lastAt), sortValue: (r) => r.lastAt,
});

export default function UiEventsReport() {
    const [days, setDays] = useState(7);
    const [userId, setUserId] = useState('');
    const [tab, setTab] = useState<TabKey>('screens');
    const [query, setQuery] = useState('');
    const [report, setReport] = useState<UiReport | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const params = new URLSearchParams({ days: String(days) });
            if (userId) params.set('user', userId);
            const res = await fetch(`/api/settings/ui-events?${params}`);
            const body = await res.json();
            if (!res.ok || body.error) throw new Error(body.error?.message || 'Не удалось получить отчёт');
            setReport(body.data);
            setError(null);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }, [days, userId]);

    useEffect(() => { void load(); }, [load]);

    /** Поиск по экрану и подписи элемента — во всех вкладках одинаково. */
    const match = useCallback((...values: Array<string | null | undefined>) => {
        const needle = query.trim().toLowerCase();
        if (!needle) return true;
        return values.some((v) => v && v.toLowerCase().includes(needle));
    }, [query]);

    const s = report?.summary;
    const kpis: Array<{ label: string; value: number; tab?: TabKey; bad?: boolean }> = s ? [
        { label: 'Людей', value: s.people, tab: 'people' },
        { label: 'Заходов', value: s.sessions },
        { label: 'Открытий экранов', value: s.pageViews, tab: 'screens' },
        { label: 'Злых кликов', value: s.rageClicks, tab: 'rage', bad: true },
        { label: 'Мёртвых кликов', value: s.deadClicks, tab: 'dead', bad: true },
        { label: 'Брошенных форм', value: s.formAbandons, tab: 'abandons', bad: true },
        { label: 'Ошибок', value: s.errors, tab: 'errors', bad: true },
    ] : [];

    const table = useMemo((): ReactNode => {
        if (!report) return null;
        const common = { loading, emptyText: query ? 'Ничего не нашлось' : 'За период таких событий нет.' };
        switch (tab) {
            case 'screens': {
                const columns: GoldColumn<UiReport['screens'][number]>[] = [
                    screenCol(),
                    { key: 'views', title: 'Открытий', align: 'right', render: (r) => num(r.views), sortValue: (r) => r.views },
                    peopleCol(),
                    { key: 'median', title: 'Медиана, с', align: 'right', render: (r) => (r.medianSec === null ? <Dash /> : formatIntRu(r.medianSec)), sortValue: (r) => r.medianSec },
                    { key: 'cpv', title: 'Кликов на заход', align: 'right', render: (r) => (r.clicksPerView === null ? <Dash /> : r.clicksPerView.toLocaleString('ru-RU')), sortValue: (r) => r.clicksPerView },
                    { key: 'rage', title: 'Злых', align: 'right', render: (r) => bad(r.rage), sortValue: (r) => r.rage },
                    { key: 'dead', title: 'Мёртвых', align: 'right', render: (r) => bad(r.dead), sortValue: (r) => r.dead },
                    { key: 'abandons', title: 'Брошенных форм', align: 'right', render: (r) => bad(r.abandons), sortValue: (r) => r.abandons },
                    { key: 'errors', title: 'Ошибок', align: 'right', render: (r) => bad(r.errors), sortValue: (r) => r.errors },
                ];
                const rows = report.screens.filter((r) => match(r.path, SCREEN_TITLES.get(r.path)));
                return <GoldTable viewKey="settings.ui-events.screens" columns={columns} rows={rows} rowKey={(r) => r.path} {...common} />;
            }
            case 'rage':
            case 'abandons': {
                const columns: GoldColumn<UiReport['rage'][number]>[] = [
                    screenCol(), targetCol(tab === 'rage' ? 'Куда щёлкали' : 'Что заполняли'), countCol(), peopleCol(), lastCol(),
                ];
                const rows = report[tab].filter((r) => match(r.path, SCREEN_TITLES.get(r.path), r.target));
                return <GoldTable viewKey={`settings.ui-events.${tab}`} columns={columns} rows={rows} rowKey={(r) => `${r.path}|${r.target}`} {...common} />;
            }
            case 'dead': {
                const columns: GoldColumn<UiReport['dead'][number]>[] = [
                    screenCol(), targetCol('Куда щёлкали'), countCol(), peopleCol(),
                    { key: 'pointer', title: 'С рукой, %', align: 'right', render: (r) => r.pointerShare, sortValue: (r) => r.pointerShare },
                    lastCol(),
                ];
                const rows = report.dead.filter((r) => match(r.path, SCREEN_TITLES.get(r.path), r.target));
                return <GoldTable viewKey="settings.ui-events.dead" columns={columns} rows={rows} rowKey={(r) => `${r.path}|${r.target}`} {...common} />;
            }
            case 'errors': {
                const columns: GoldColumn<UiReport['errors'][number]>[] = [
                    screenCol(),
                    { key: 'kind', title: 'Где', render: (r) => (r.event === 'api_error' ? 'Сервер' : 'Страница'), sortValue: (r) => r.event },
                    targetCol('Что'),
                    { key: 'status', title: 'Код ответа', align: 'right', render: (r) => (r.status === null ? <Dash /> : r.status), sortValue: (r) => r.status },
                    countCol(), peopleCol(), lastCol(),
                ];
                const rows = report.errors.filter((r) => match(r.path, SCREEN_TITLES.get(r.path), r.target));
                return <GoldTable viewKey="settings.ui-events.errors" columns={columns} rows={rows} rowKey={(r) => `${r.path}|${r.event}|${r.target}|${r.status}`} {...common} />;
            }
            case 'buttons': {
                const columns: GoldColumn<UiReport['buttons'][number]>[] = [
                    screenCol(), targetCol('Элемент'), countCol('Нажатий'), peopleCol(),
                ];
                const rows = report.buttons.filter((r) => match(r.path, SCREEN_TITLES.get(r.path), r.target));
                return <GoldTable viewKey="settings.ui-events.buttons" columns={columns} rows={rows} rowKey={(r) => `${r.path}|${r.target}`} {...common} />;
            }
            case 'people': {
                const columns: GoldColumn<UiReport['people'][number]>[] = [
                    { key: 'name', title: 'Сотрудник', locked: true, render: (r) => <span className="font-semibold text-gray-900">{r.name}</span>, sortValue: (r) => r.name },
                    { key: 'role', title: 'Роль', render: (r) => (r.role ? ROLE_LABELS[r.role] || r.role : <Dash />), sortValue: (r) => r.role },
                    { key: 'sessions', title: 'Заходов', align: 'right', render: (r) => num(r.sessions), sortValue: (r) => r.sessions },
                    { key: 'active', title: 'Активно, мин', align: 'right', render: (r) => num(r.activeMin), sortValue: (r) => r.activeMin },
                    { key: 'clicks', title: 'Кликов', align: 'right', render: (r) => num(r.clicks), sortValue: (r) => r.clicks },
                    { key: 'rage', title: 'Злых', align: 'right', render: (r) => bad(r.rage), sortValue: (r) => r.rage },
                    { key: 'dead', title: 'Мёртвых', align: 'right', render: (r) => bad(r.dead), sortValue: (r) => r.dead },
                    { key: 'abandons', title: 'Брошенных форм', align: 'right', render: (r) => bad(r.abandons), sortValue: (r) => r.abandons },
                    { key: 'errors', title: 'Ошибок', align: 'right', render: (r) => bad(r.errors), sortValue: (r) => r.errors },
                    lastCol(),
                ];
                const rows = report.people.filter((r) => match(r.name));
                return (
                    <GoldTable
                        viewKey="settings.ui-events.people" columns={columns} rows={rows} rowKey={(r) => r.userId}
                        onRowClick={(r) => { setUserId(r.userId); setTab('screens'); }}
                        {...common}
                    />
                );
            }
        }
    }, [report, tab, loading, query, match]);

    const filtersOn = Boolean(userId) || Boolean(query);
    const hint = TABS.find((t) => t.key === tab)?.hint;

    return (
        <div className="flex h-screen flex-col bg-gray-50 p-4">
            <div className="mb-3 shrink-0 border-b border-gray-200 pb-2">
                <h1 className="text-xl font-bold text-gray-900">Где спотыкаются</h1>
                <p className="mt-1 text-xs text-gray-500">
                    Журнал действий в системе: что нажимают, где кнопка не отвечает, где бросают заполнение и где видят ошибки. Значения полей не записываются.
                </p>
            </div>

            <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2 text-xs">
                {PERIODS.map((p) => (
                    <button
                        key={p.days}
                        type="button"
                        onClick={() => setDays(p.days)}
                        className={`px-3 py-1 font-semibold ${days === p.days ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
                    >
                        {p.label}
                    </button>
                ))}
                <select
                    value={userId}
                    onChange={(e) => setUserId(e.target.value)}
                    className="border border-gray-300 bg-white px-2 py-1"
                    aria-label="Сотрудник"
                >
                    <option value="">Все сотрудники</option>
                    {(report?.users || []).map((u) => <option key={u.userId} value={u.userId}>{u.name}</option>)}
                </select>
                {error && <FormError>{error}</FormError>}
            </div>

            <div className="mb-3 grid shrink-0 grid-cols-2 gap-px bg-gray-200 sm:grid-cols-4 xl:grid-cols-7">
                {kpis.map((k) => (
                    <button
                        key={k.label}
                        type="button"
                        disabled={!k.tab}
                        onClick={() => k.tab && setTab(k.tab)}
                        className={`bg-white px-3 py-2 text-left ${k.tab ? 'hover:bg-gray-50' : 'cursor-default'} ${k.tab === tab ? 'outline outline-2 -outline-offset-2 outline-gray-900' : ''}`}
                    >
                        <div className="text-[11px] uppercase tracking-wide text-gray-500">{k.label}</div>
                        <div className={`text-lg font-bold ${k.bad && k.value ? 'text-red-700' : 'text-gray-900'}`}>{formatIntRu(k.value)}</div>
                    </button>
                ))}
            </div>

            <div className="mb-2 flex shrink-0 flex-wrap items-center gap-1 text-xs">
                {TABS.map((t) => (
                    <button
                        key={t.key}
                        type="button"
                        onClick={() => setTab(t.key)}
                        className={`px-3 py-1 font-semibold ${tab === t.key ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
                    >
                        {t.label}
                    </button>
                ))}
                <span className="ml-auto flex items-center gap-2">
                    <GoldSearch value={query} onChange={setQuery} placeholder="Поиск: экран, кнопка, поле, сотрудник" />
                    <ClearFiltersButton active={filtersOn} onClear={() => { setUserId(''); setQuery(''); }} />
                </span>
            </div>
            {hint && <p className="mb-2 shrink-0 text-xs text-gray-500">{hint}</p>}

            {/* key: у каждой вкладки своя таблица со своей раскладкой колонок —
                иначе React переиспользует таблицу прошлой вкладки вместе с её колонками. */}
            <div key={tab} className="flex min-h-0 flex-1 flex-col">{table}</div>
        </div>
    );
}
