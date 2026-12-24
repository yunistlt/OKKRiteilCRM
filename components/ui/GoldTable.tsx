'use client';

/**
 * Таблица по золотому стандарту (golds/GOLD_UI_TABLES.md) — одна на все
 * разделы, где данные целиком приходят на страницу.
 *
 * Что делает сама, чтобы разделы этого не повторяли:
 * - прокручивается только тело таблицы, шапка прилипает, первая колонка
 *   прилипает при горизонтальной прокрутке (§1, §2);
 * - «зебра», подсветка строки, отступы ячеек 12/16 px, прочерк вместо пустоты;
 * - порядок строк щелчком по заголовку (стрелка только у сортируемых колонок);
 * - ширина колонки мышью за правый край, перестановка перетаскиванием
 *   заголовка, окно «Колонки» (показать/скрыть/порядок, сброс раскладки);
 * - масштаб −/NN%/+ и Ctrl/Cmd + = − 0; строк на странице 20/50/100;
 * - всё это запоминается за человеком на сервере (/api/settings/view, §7).
 *
 * Поиск и вкладки-отборы остаются у раздела: их смысл свой у каждой таблицы.
 * Образец, с которого снято поведение, — app/files/FilesRegistry.tsx
 * (у него страницы считает сервер, поэтому он на этом компоненте не стоит).
 *
 * Сделано для юротдела 03.12.2026 — Андрей: «таблица не по голду», «в других
 * разделах юр отдела тоже должны быть таблицы по голду».
 */
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import ViewSettingsModal from '@/components/orders/ViewSettingsModal';
import { formatIntRu } from '@/lib/format';
import type { ViewItem } from '@/lib/orders-view';

export type GoldColumn<T> = {
  key: string;
  title: string;
  /** Группа в окне «Колонки». */
  group?: string;
  /** Снять нельзя — без неё таблица нечитаема. */
  locked?: boolean;
  /** Числа и суммы — вправо, значки — по центру (§2). */
  align?: 'left' | 'right' | 'center';
  /** По умолчанию колонка скрыта — человек включит её в «Колонках». */
  hiddenByDefault?: boolean;
  render: (row: T) => ReactNode;
  /** Значение для порядка строк. Нет функции — по колонке не сортируем. */
  sortValue?: (row: T) => string | number | null | undefined;
  /** Страницы считает сервер, и по этой колонке он умеет сортировать. */
  serverSort?: boolean;
};

export type SortState = { key: string; dir: 'asc' | 'desc' };

/**
 * Страницы считает сервер (данных больше, чем стоит везти на экран). Общего числа
 * строк не требуем: на большой таблице его подсчёт дороже самой страницы.
 */
export type GoldServer = {
  page: number;
  onPage: (page: number) => void;
  hasMore: boolean;
  /** Порядок и размер страницы: первый раз — когда прочитана личная раскладка. */
  onView: (view: { pageSize: number; sort: SortState | null }) => void;
};

/** Свой вид таблицы у экрана, где он уже сложился: поведение голда, а классы его. */
export type GoldLook = { frame?: string; table?: string; head?: string; th?: string; td?: string };

type Props<T> = {
  /** Ключ личной раскладки на сервере, например `legal.matters.table`. */
  viewKey: string;
  columns: GoldColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string | number;
  onRowClick?: (row: T) => void;
  /** Выделенная строка (например, открытая в боковой панели). */
  activeKey?: string | number | null;
  defaultSort?: SortState;
  loading?: boolean;
  /** Что сказать, когда строк нет. */
  emptyText?: string;
  /** Слева над таблицей: вкладки-отборы, поиск, кнопки раздела. */
  toolbar?: ReactNode;
  server?: GoldServer;
  look?: GoldLook;
  /** Подробности под строкой (проигрыватель, расшифровка). Пусто — ничего не раскрыто. */
  expanded?: (row: T) => ReactNode;
};

const PAGE_SIZES = [20, 50, 100];
const ZOOM_MIN = 50;
const ZOOM_MAX = 130;
const ZOOM_STEP = 10;

export function Dash() {
  return <span className="text-gray-300">—</span>;
}

export default function GoldTable<T>({
  viewKey,
  columns: allColumns,
  rows,
  rowKey,
  onRowClick,
  activeKey,
  defaultSort,
  loading,
  emptyText = 'Ничего не нашлось',
  toolbar,
  server,
  look,
  expanded,
}: Props<T>) {
  const byKey = useMemo(() => new Map(allColumns.map((column) => [column.key, column])), [allColumns]);
  const defaultColumns = useMemo(
    () => allColumns.filter((column) => !column.hiddenByDefault).map((column) => column.key),
    [allColumns],
  );
  const registry: ViewItem[] = useMemo(
    () => allColumns.map((column) => ({ key: column.key, label: column.title, group: column.group || 'Колонки', locked: column.locked })),
    [allColumns],
  );
  const baseSort: SortState | null = defaultSort ?? null;

  const [columns, setColumns] = useState<string[]>(defaultColumns);
  const [sort, setSort] = useState<SortState | null>(baseSort);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [zoom, setZoom] = useState(100);
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(1);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const [layoutReady, setLayoutReady] = useState(false);
  const sortable = (column?: GoldColumn<T>) => Boolean(server ? column?.serverSort : column?.sortValue);

  // Раскладка — за человеком на сервере, закон §7.
  useEffect(() => {
    fetch(`/api/settings/view?viewKey=${encodeURIComponent(viewKey)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        const saved = payload?.settings;
        if (!saved) return;
        if (saved.widths && typeof saved.widths === 'object') setWidths(saved.widths);
        if (saved.sort?.key && sortable(byKey.get(saved.sort.key))) {
          setSort({ key: saved.sort.key, dir: saved.sort.dir === 'asc' ? 'asc' : 'desc' });
        }
        if (PAGE_SIZES.includes(Number(saved.pageSize))) setPageSize(Number(saved.pageSize));
        if (Array.isArray(saved.columns) && saved.columns.length) {
          const known = saved.columns.filter((key: string) => byKey.has(key));
          // Новые обязательные колонки появляются и у тех, кто раскладку уже сохранил.
          const locked = allColumns.filter((c) => c.locked && !known.includes(c.key)).map((c) => c.key);
          if (known.length) setColumns([...locked, ...known]);
        }
        if (Number.isFinite(Number(saved.zoom))) setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(saved.zoom))));
      })
      .catch(() => undefined)
      .finally(() => setLayoutReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  const onView = server?.onView;
  useEffect(() => {
    if (layoutReady) onView?.({ pageSize, sort });
  }, [layoutReady, pageSize, sort, onView]);

  const goTo = (next: number) => (server ? server.onPage(next) : setPage(next));

  type Layout = { widths?: Record<string, number>; sort?: SortState | null; pageSize?: number; columns?: string[]; zoom?: number };

  const saveLayout = useCallback((next: Layout) => {
    fetch('/api/settings/view', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        viewKey,
        settings: {
          widths: next.widths ?? widths,
          sort: next.sort !== undefined ? next.sort : sort,
          pageSize: next.pageSize ?? pageSize,
          columns: next.columns ?? columns,
          zoom: next.zoom ?? zoom,
        },
      }),
    }).catch(() => undefined);
  }, [viewKey, widths, sort, pageSize, columns, zoom]);

  const toggleSort = (key: string) => {
    if (!sortable(byKey.get(key))) return;
    const next: SortState = sort?.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
    setSort(next);
    goTo(1);
    saveLayout({ sort: next });
  };

  /** Тянем правый край заголовка — меняем ширину (минимум 80 px, §7.0). */
  const startResize = (event: React.MouseEvent, key: string) => {
    event.preventDefault();
    event.stopPropagation();
    const th = (event.currentTarget as HTMLElement).closest('th');
    if (!th) return;
    const startX = event.clientX;
    const startWidth = th.getBoundingClientRect().width;
    const move = (e: MouseEvent) => {
      const width = Math.max(80, Math.round(startWidth + e.clientX - startX));
      setWidths((current) => ({ ...current, [key]: width }));
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      setWidths((current) => {
        saveLayout({ widths: current });
        return current;
      });
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };

  /** Перетащили заголовок — колонка встала на место того, над которым отпустили. */
  const dropColumn = (target: string) => {
    if (!dragKey || dragKey === target) {
      setDragKey(null);
      setOverKey(null);
      return;
    }
    const next = columns.filter((key) => key !== dragKey);
    next.splice(next.indexOf(target), 0, dragKey);
    setColumns(next);
    saveLayout({ columns: next });
    setDragKey(null);
    setOverKey(null);
  };

  const changeZoom = useCallback((value: number) => {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
    setZoom(next);
    saveLayout({ zoom: next });
  }, [saveLayout]);

  // Ctrl/Cmd + «=» / «−» / «0» — как в Google Таблицах; системный зум перехватываем.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (e.key === '=' || e.key === '+') { e.preventDefault(); changeZoom(zoom + ZOOM_STEP); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); changeZoom(zoom - ZOOM_STEP); }
      else if (e.key === '0') { e.preventDefault(); changeZoom(100); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoom, changeZoom]);

  // Отбор сменился и строк стало меньше — не оставляем человека на пустой странице.
  useEffect(() => { setPage(1); }, [rows.length]);

  const sorted = useMemo(() => {
    const getter = sort && !server ? byKey.get(sort.key)?.sortValue : undefined;
    if (!sort || !getter) return rows;
    // Пустые значения — всегда в конце, в какую сторону ни сортируй.
    return [...rows].sort((a, b) => {
      const va = getter(a);
      const vb = getter(b);
      const emptyA = va === null || va === undefined || va === '';
      const emptyB = vb === null || vb === undefined || vb === '';
      if (emptyA && emptyB) return 0;
      if (emptyA) return 1;
      if (emptyB) return -1;
      const diff = typeof va === 'number' && typeof vb === 'number'
        ? va - vb
        : String(va).localeCompare(String(vb), 'ru', { numeric: true });
      return sort.dir === 'asc' ? diff : -diff;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort, byKey, Boolean(server)]);

  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = server ? server.page : Math.min(page, pages);
  const pageRows = server ? rows : sorted.slice((current - 1) * pageSize, current * pageSize);
  const isLast = server ? !server.hasMore : current >= pages;
  const visible = columns.map((key) => byKey.get(key)).filter(Boolean) as GoldColumn<T>[];
  const alignClass = (column: GoldColumn<T>) =>
    column.align === 'right' ? 'text-right' : column.align === 'center' ? 'text-center' : '';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-2 flex shrink-0 flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">{toolbar}</div>
        {/* Масштаб таблицы — §6. */}
        <span className="flex items-center border border-gray-300 bg-white text-xs">
          <button type="button" onClick={() => changeZoom(zoom - ZOOM_STEP)} disabled={zoom <= ZOOM_MIN} className="px-2 py-1 font-semibold hover:bg-gray-200 disabled:text-gray-300">−</button>
          <button type="button" onClick={() => changeZoom(100)} className="px-1 py-1 tabular-nums" title="Вернуть 100%">{zoom}%</button>
          <button type="button" onClick={() => changeZoom(zoom + ZOOM_STEP)} disabled={zoom >= ZOOM_MAX} className="px-2 py-1 font-semibold hover:bg-gray-200 disabled:text-gray-300">+</button>
        </span>
      </div>

      {/* Единственный прокручиваемый блок экрана — тело таблицы (§1). */}
      <div className={`min-h-0 flex-1 overflow-auto bg-white ${look?.frame ?? ''}`}>
        {/* Масштаб — на самой таблице: иначе ломается прилипшая шапка. */}
        <table className={look?.table ?? 'min-w-full text-xs'} style={{ zoom: `${zoom}%` }}>
          <thead className={`sticky top-0 z-20 ${look?.head ?? 'bg-gray-100 text-left text-gray-600'}`}>
            <tr>
              {visible.map((column, index) => (
                <th
                  key={column.key}
                  draggable
                  onDragStart={() => setDragKey(column.key)}
                  onDragOver={(e) => { e.preventDefault(); setOverKey(column.key); }}
                  onDrop={() => dropColumn(column.key)}
                  onDragEnd={() => { setDragKey(null); setOverKey(null); }}
                  className={`relative cursor-move ${look?.th ?? 'bg-gray-100 px-4 py-2 align-top font-normal'} ${index === 0 ? 'sticky left-0 z-30' : ''} ${overKey === column.key && dragKey && dragKey !== column.key ? 'border-l-2 border-blue-500' : ''}`}
                  style={widths[column.key] ? { width: widths[column.key], minWidth: widths[column.key] } : undefined}
                >
                  <span className="flex items-start justify-between gap-2">
                    {sortable(column) ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(column.key)}
                        className={`flex min-w-0 items-center gap-1 text-left hover:text-gray-900 ${look ? 'uppercase tracking-widest' : ''} ${column.align === 'right' ? 'ml-auto' : ''}`}
                        title="Упорядочить по этой колонке"
                      >
                        <span className="min-w-0">{column.title}</span>
                        <span className="shrink-0 text-gray-400">{sort?.key === column.key ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
                      </button>
                    ) : (
                      <span className={`min-w-0 ${column.align === 'right' ? 'ml-auto' : ''}`}>{column.title}</span>
                    )}
                    {index === visible.length - 1 && (
                      <button
                        type="button"
                        onClick={() => setColumnsOpen(true)}
                        title="Настроить колонки"
                        aria-label="Настроить колонки"
                        className="shrink-0 text-gray-500 hover:text-gray-900"
                      >
                        ⚙
                      </button>
                    )}
                  </span>
                  {/* Ширину тянут за правый край заголовка — §7.0. */}
                  <span
                    onMouseDown={(e) => startResize(e, column.key)}
                    className="absolute right-0 top-0 h-full w-1 cursor-col-resize select-none hover:bg-blue-400"
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={visible.length} className="px-4 py-6 text-center text-gray-500">Загружаем…</td></tr>
            )}
            {!loading && sorted.length === 0 && (
              <tr><td colSpan={visible.length} className="px-4 py-6 text-center text-gray-500">{emptyText}</td></tr>
            )}
            {!loading && pageRows.map((row, rowIndex) => {
              const key = rowKey(row);
              const active = activeKey !== undefined && activeKey !== null && key === activeKey;
              const background = active ? 'bg-amber-100' : rowIndex % 2 ? 'bg-gray-50' : 'bg-white';
              const details = expanded?.(row);
              return (
                <Fragment key={key}>
                <tr
                  onClick={(e) => {
                    if (!onRowClick) return;
                    // Щелчок по ссылке, кнопке или полю — это их действие, а не открытие строки.
                    if ((e.target as HTMLElement).closest('a, button, select, input, textarea, label')) return;
                    onRowClick(row);
                  }}
                  className={`group border-b border-gray-100 ${background} hover:bg-amber-50 ${onRowClick ? 'cursor-pointer' : ''}`}
                >
                  {visible.map((column, index) => (
                    <td
                      key={column.key}
                      className={`${look?.td ?? 'px-4 py-3 align-top'} ${alignClass(column)} ${index === 0 ? `sticky left-0 z-10 ${background} group-hover:bg-amber-50` : ''}`}
                      style={widths[column.key] ? { width: widths[column.key], minWidth: widths[column.key], maxWidth: widths[column.key] } : undefined}
                    >
                      {column.render(row)}
                    </td>
                  ))}
                </tr>
                {details && (
                  <tr>
                    <td colSpan={visible.length} className="bg-gray-50 px-3 py-3">{details}</td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-2 flex shrink-0 items-center justify-between border-t border-gray-200 pt-2 text-xs text-gray-600">
        <div className="flex items-center gap-2">
          {!server && <span>строк {formatIntRu(sorted.length)}</span>}
          <span className={server ? '' : 'ml-3'}>Строк на странице</span>
          {PAGE_SIZES.map((size) => (
            <button
              key={size}
              type="button"
              onClick={() => { setPageSize(size); goTo(1); saveLayout({ pageSize: size }); }}
              className={`px-2 py-1 font-semibold ${pageSize === size ? 'bg-gray-900 text-white' : 'hover:bg-gray-200'}`}
            >
              {size}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" disabled={current <= 1} onClick={() => goTo(current - 1)} className="px-2 py-1 font-semibold hover:bg-gray-200 disabled:text-gray-300">
            ← Назад
          </button>
          <span>страница {formatIntRu(current)}{server ? '' : ` из ${formatIntRu(pages)}`}</span>
          <button type="button" disabled={isLast} onClick={() => goTo(current + 1)} className="px-2 py-1 font-semibold hover:bg-gray-200 disabled:text-gray-300">
            Вперёд →
          </button>
        </div>
      </div>

      {columnsOpen && (
        <ViewSettingsModal
          title="Колонки"
          registry={registry}
          selected={columns}
          defaults={defaultColumns}
          onSave={(next) => {
            const known = next.filter((key) => byKey.has(key));
            setColumns(known);
            saveLayout({ columns: known });
            setColumnsOpen(false);
          }}
          onResetLayout={() => {
            setSort(baseSort);
            setWidths({});
            setColumns(defaultColumns);
            setZoom(100);
            saveLayout({ sort: baseSort, widths: {}, columns: defaultColumns, zoom: 100 });
          }}
          onClose={() => setColumnsOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Поиск по таблице: крестик в поле и Esc очищают его (§5, просьба Елены
 * Парфёновой 14.10.2026).
 */
export function GoldSearch({
  value,
  onChange,
  placeholder,
  width = 'w-72',
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  width?: string;
}) {
  return (
    <span className="relative">
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') onChange(''); }}
        // Поиск — не форма: журнал действий не считает его «брошенным» (lib/ui-events/tracker.ts).
        data-ui-events="ignore"
        placeholder={placeholder}
        className={`${width} border border-gray-300 bg-white py-1 pl-2 pr-6 text-xs`}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Очистить поиск"
          className="absolute right-1 top-1/2 -translate-y-1/2 px-1 text-gray-400 hover:text-gray-900"
        >
          ×
        </button>
      )}
    </span>
  );
}
