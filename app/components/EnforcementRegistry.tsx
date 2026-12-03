'use client';

// Реестр исполнительных производств — по сути CRM по ИП: строка = производство.
// Новое производство заводится формой над таблицей, файлы грузятся и из строки,
// и из карточки. Клик по строке открывает карточку.
//
// Таблица — общая GoldTable по золотому стандарту (golds/GOLD_UI_TABLES.md).
// Андрей 03.12.2026: «в других разделах юр отдела тоже должны быть таблицы по голду».
// Раньше новая строка вводилась прямо в таблице; при настраиваемых колонках
// такая строка разъезжается, поэтому она стала формой над таблицей.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ENFORCEMENT_STATUSES, ENFORCEMENT_STATUS_LABELS } from '@/lib/legal-enforcement/types';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';
import GoldTable, { Dash, GoldSearch, type GoldColumn } from '@/components/ui/GoldTable';
import { formatIntRu } from '@/lib/format';
import {
  ENFORCEMENT_STATUS_STYLES,
  PROJECT_LABELS,
  formatDate,
  formatMoney,
  humanFieldValue,
  type EnforcementCase,
} from './enforcement-shared';

export default function EnforcementRegistry() {
  const router = useRouter();
  const [cases, setCases] = useState<EnforcementCase[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`/api/legal/enforcement${statusFilter ? `?status=${statusFilter}` : ''}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Не удалось получить реестр');
      setCases(payload.cases || []);
      setError(null);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return cases;
    return cases.filter((row) =>
      [row.case_number, row.debtor_name, row.debtor_inn, row.claimant_name, row.court_case_number]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle)),
    );
  }, [cases, query]);

  const totals = useMemo(() => {
    const real = rows.filter((row) => !row.is_sample);
    return {
      debt: real.reduce((sum, row) => sum + (Number(row.debt_amount_kopecks) || 0), 0),
      review: real.filter((row) => (row.pending_facts || 0) > 0).length,
      samples: rows.length - real.length,
    };
  }, [rows]);

  const statusLabel = (status: string) =>
    ENFORCEMENT_STATUS_LABELS[status as keyof typeof ENFORCEMENT_STATUS_LABELS] || status;

  const columns: GoldColumn<EnforcementCase>[] = useMemo(() => [
    {
      key: 'case_number', title: 'Номер ИП', group: 'Основное', locked: true,
      render: (row) => (
        <span className="font-semibold text-gray-900">
          {row.is_sample && (
            <span className="mr-1 bg-violet-600 px-1 py-[1px] text-[10px] font-black uppercase text-white">образец</span>
          )}
          {row.case_number || <Dash />}
        </span>
      ),
      sortValue: (row) => row.case_number,
    },
    {
      key: 'debtor', title: 'Должник', group: 'Стороны', locked: true,
      render: (row) => (
        <>
          {row.debtor_name || <Dash />}
          {row.project && <span className="ml-1 text-gray-400">· {PROJECT_LABELS[row.project] || row.project}</span>}
        </>
      ),
      sortValue: (row) => row.debtor_name,
    },
    {
      key: 'claimant', title: 'Взыскатель', group: 'Стороны',
      render: (row) => row.claimant_name || <Dash />,
      sortValue: (row) => row.claimant_name,
    },
    {
      key: 'ground', title: 'Основание', group: 'Основное',
      render: (row) => humanFieldValue('ground', row.ground),
      sortValue: (row) => (row.ground ? String(humanFieldValue('ground', row.ground)) : null),
    },
    {
      key: 'debt', title: 'Долг', group: 'Деньги', align: 'right',
      render: (row) => <span className="tabular-nums">{formatMoney(row.debt_amount_kopecks)}</span>,
      sortValue: (row) => (row.debt_amount_kopecks === null || row.debt_amount_kopecks === undefined ? null : Number(row.debt_amount_kopecks)),
    },
    {
      key: 'started_on', title: 'Возбуждено', group: 'Основное',
      render: (row) => (row.started_on ? formatDate(row.started_on) : <Dash />),
      sortValue: (row) => row.started_on,
    },
    {
      key: 'status', title: 'Статус', group: 'Основное',
      render: (row) => (
        <span className={`px-2 py-1 text-[10px] font-bold uppercase ${ENFORCEMENT_STATUS_STYLES[row.status] || 'bg-gray-100 text-gray-700'}`}>
          {statusLabel(row.status)}
        </span>
      ),
      sortValue: (row) => statusLabel(row.status),
    },
    {
      key: 'pending', title: 'На проверке', group: 'Разбор', align: 'right',
      render: (row) => ((row.pending_facts || 0) > 0
        ? <span className="bg-amber-100 px-2 py-1 font-bold text-amber-800">{formatIntRu(row.pending_facts)}</span>
        : <Dash />),
      sortValue: (row) => row.pending_facts || 0,
    },
    {
      key: 'documents', title: 'Документы', group: 'Разбор',
      render: (row) => (
        <div className="flex items-center gap-2">
          <span className={(row.documents_count || 0) > 0 ? 'text-gray-700' : 'text-gray-300'}>
            {(row.documents_count || 0) > 0 ? `${formatIntRu(row.documents_count)} шт.` : '—'}
          </span>
          <RowUpload caseId={row.id} onUploaded={load} />
        </div>
      ),
      sortValue: (row) => row.documents_count || 0,
    },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [load]);

  const filtersOn = Boolean(statusFilter || query);

  return (
    <div className="flex h-screen flex-col bg-gray-50 p-4">
      <div className="mb-3 flex shrink-0 flex-wrap items-baseline justify-between gap-3 border-b border-gray-200 pb-2">
        <div className="flex items-baseline gap-3">
          <h1 className="text-xl font-bold text-gray-900">Исполнительные производства</h1>
          <a href="/legal/helpdesk" className="text-xs font-semibold text-gray-500 hover:text-gray-900">
            Юридический помощник и договоры →
          </a>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs text-gray-600">
          <span>
            Производств: <span className="font-semibold text-gray-900">{formatIntRu(rows.length)}</span>
          </span>
          <span>
            Долг всего: <span className="font-semibold text-gray-900">{formatMoney(totals.debt)}</span>
          </span>
          <span>
            Требуют проверки: <span className="font-semibold text-amber-700">{formatIntRu(totals.review)}</span>
          </span>
          {totals.samples > 0 && (
            <span>
              Из них образцов: <span className="font-semibold text-violet-700">{formatIntRu(totals.samples)}</span>{' '}
              <span className="text-gray-400">(в суммы не входят)</span>
            </span>
          )}
          <button
            onClick={() => setCreating((value) => !value)}
            className="bg-gray-900 px-3 py-1 text-xs font-semibold text-white hover:bg-gray-700"
          >
            {creating ? 'Отменить' : '+ Новое производство'}
          </button>
        </div>
      </div>

      {creating && (
        <NewCaseForm
          onCreated={() => {
            setCreating(false);
            void load();
          }}
        />
      )}

      {error && <div className="mb-2 shrink-0 bg-red-50 p-2 text-xs text-red-700">{error}</div>}

      <GoldTable
        viewKey="legal.enforcement.table"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        onRowClick={(row) => router.push(`/legal/enforcement/${row.id}`)}
        defaultSort={{ key: 'started_on', dir: 'desc' }}
        loading={loading}
        emptyText={filtersOn
          ? 'По этому отбору производств нет. Снимите фильтр или очистите поиск.'
          : 'Производств нет. Заведите его кнопкой «Новое производство» и загрузите документы — остальное заполнит бот.'}
        toolbar={(
          <>
            <button
              onClick={() => setStatusFilter('')}
              className={`px-3 py-1 text-xs font-semibold ${statusFilter === '' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
            >
              Все
            </button>
            {ENFORCEMENT_STATUSES.map((status) => (
              <button
                key={status}
                onClick={() => setStatusFilter(status)}
                className={`px-3 py-1 text-xs font-semibold ${statusFilter === status ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
              >
                {ENFORCEMENT_STATUS_LABELS[status]}
              </button>
            ))}
            <span className="ml-auto flex items-center gap-2">
              <GoldSearch value={query} onChange={setQuery} placeholder="Поиск: номер, должник, ИНН, взыскатель" />
              <ClearFiltersButton active={filtersOn} onClear={() => { setStatusFilter(''); setQuery(''); }} />
            </span>
          </>
        )}
      />

      <p className="mt-2 shrink-0 text-xs text-gray-500">
        Строка открывается по клику. Файлы принимаются в любом виде: PDF, Word, картинка или скан, а также архивы ZIP и RAR —
        архив бот распакует сам. После загрузки разбор ставится в очередь автоматически.
      </p>
    </div>
  );
}

/** Заведение производства: минимум полей, остальное достанет бот из документов. */
function NewCaseForm({ onCreated }: { onCreated: () => void }) {
  const [form, setForm] = useState({ debtor_name: '', debtor_inn: '', project: '', case_number: '', is_sample: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/legal/enforcement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          debtor_name: form.debtor_name || null,
          debtor_inn: form.debtor_inn || null,
          project: form.project || null,
          case_number: form.case_number || null,
          is_sample: form.is_sample,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Не удалось создать строку');
      setForm({ debtor_name: '', debtor_inn: '', project: '', case_number: '', is_sample: false });
      onCreated();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full border border-gray-300 px-2 py-1 text-xs';
  const label = 'mb-0.5 block text-[11px] uppercase tracking-wide text-gray-500';

  return (
    <div className="mb-3 shrink-0 bg-white p-3">
      <div className="mb-2 text-xs font-bold uppercase tracking-wide text-gray-700">Новое производство</div>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-5">
        <label className="block">
          <span className={label}>Номер ИП</span>
          <input value={form.case_number} onChange={(e) => setForm({ ...form, case_number: e.target.value })} placeholder="если есть" className={field} />
        </label>
        <label className="block">
          <span className={label}>Юрлицо группы</span>
          <input value={form.debtor_name} onChange={(e) => setForm({ ...form, debtor_name: e.target.value })} className={field} />
        </label>
        <label className="block">
          <span className={label}>ИНН</span>
          <input value={form.debtor_inn} onChange={(e) => setForm({ ...form, debtor_inn: e.target.value })} className={field} />
        </label>
        <label className="block">
          <span className={label}>Проект</span>
          <select value={form.project} onChange={(e) => setForm({ ...form, project: e.target.value })} className={field}>
            <option value="">не выбран</option>
            {Object.entries(PROJECT_LABELS).map(([key, value]) => (
              <option key={key} value={key}>{value}</option>
            ))}
          </select>
        </label>
        <label className="flex items-end gap-1 pb-1 text-xs text-gray-600">
          <input type="checkbox" checked={form.is_sample} onChange={(e) => setForm({ ...form, is_sample: e.target.checked })} />
          это образец / тест
        </label>
      </div>
      {error && <div className="mt-2 bg-red-50 p-2 text-xs text-red-700">{error}</div>}
      <button onClick={create} disabled={busy} className="mt-2 bg-gray-900 px-3 py-1 text-xs font-semibold text-white hover:bg-gray-700 disabled:opacity-50">
        {busy ? 'Заводим…' : 'Завести производство'}
      </button>
    </div>
  );
}

/** Загрузка файла из строки реестра — не открывая карточку. */
function RowUpload({ caseId, onUploaded }: { caseId: number; onUploaded: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const upload = async (files: FileList) => {
    setBusy(true);
    setNote(null);
    try {
      for (const file of Array.from(files)) {
        await uploadEnforcementFile(caseId, file);
      }
      setNote('загружено');
      onUploaded();
    } catch (err: any) {
      setNote(err.message);
    } finally {
      setBusy(false);
      setTimeout(() => setNote(null), 4000);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <button
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        className="bg-gray-200 px-2 py-1 text-xs font-semibold text-gray-700 disabled:opacity-50"
      >
        {busy ? 'Гружу…' : '+ файл'}
      </button>
      {note && <span className="text-xs text-gray-500">{note}</span>}
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          if (event.target.files?.length) void upload(event.target.files);
          event.target.value = '';
        }}
      />
    </div>
  );
}

/** Общий порядок загрузки: подписанная ссылка → файл в хранилище → отметка о загрузке. */
export async function uploadEnforcementFile(caseId: number, file: File) {
  const prepare = await fetch('/api/legal/enforcement/documents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      case_id: caseId,
      file_name: file.name,
      file_type: file.type || guessTypeByName(file.name),
      file_size: file.size,
    }),
  });
  const prepared = await prepare.json();
  if (!prepare.ok) throw new Error(prepared.error || 'Не удалось подготовить загрузку');

  const put = await fetch(prepared.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });

  await fetch('/api/legal/enforcement/documents', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      document_id: prepared.document.id,
      upload_status: put.ok ? 'uploaded' : 'failed',
      error: put.ok ? null : `Хранилище вернуло ${put.status}`,
    }),
  });

  if (!put.ok) throw new Error('Файл не загрузился в хранилище');
}

/** Браузер не всегда знает тип файла (особенно у .zip из архиватора). */
function guessTypeByName(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.rar')) return 'application/vnd.rar';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.doc')) return 'application/msword';
  if (lower.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}
