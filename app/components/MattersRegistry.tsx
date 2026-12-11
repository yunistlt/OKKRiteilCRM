'use client';

// Реестр «Суды»: строка = один спор, а не одна претензия.
// Наверху — шесть показателей и «что требует внимания»: руководитель открывает
// раздел и сразу видит, где нужно вмешаться, не листая весь реестр.
//
// Таблица — общая GoldTable по золотому стандарту (golds/GOLD_UI_TABLES.md):
// прокручивается только тело, шапка и колонка «Дело» прилипают, сортировка,
// ширина, колонки, масштаб, страницы — и всё помнится за человеком.
// Андрей 03.12.2026: «таблица не по голду».
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ATTENTION_LABELS,
  dictName,
  entityName,
  formatDate,
  formatDueHint,
  formatMoneyShort,
  type AttentionRow,
  type Dictionaries,
  type LegalEntityRow,
  type MatterRowUi,
} from './matters-shared';
import NewMatterForm from './NewMatterForm';
import RiskAmount from './RiskAmount';
import MatterStageSelect from './MatterStageSelect';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';
import GoldTable, { Dash, GoldSearch, type GoldColumn } from '@/components/ui/GoldTable';
import { formatIntRu } from '@/lib/format';
import { FormError } from '@/components/ui/FormError';

type Summary = {
  total: number;
  open: number;
  needAttention: number;
  inCourt: number;
  inEnforcement: number;
  riskKopecks: number;
};

/** Свёрнут ли блок «Что требует внимания» — помним за человеком (золото §7.1). */
const ATTENTION_VIEW_KEY = 'legal.matters.attention';

export default function MattersRegistry() {
  const router = useRouter();
  const [matters, setMatters] = useState<MatterRowUi[]>([]);
  const [attention, setAttention] = useState<AttentionRow[]>([]);
  const [attentionOpen, setAttentionOpen] = useState(true);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [dictionaries, setDictionaries] = useState<Dictionaries>({});
  const [entities, setEntities] = useState<LegalEntityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stageFilter, setStageFilter] = useState('');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`/api/legal/matters${stageFilter ? `?stage=${stageFilter}` : ''}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Не удалось получить реестр дел');
      setMatters(payload.matters || []);
      setAttention(payload.attention || []);
      setSummary(payload.summary || null);
      setError(null);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [stageFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch('/api/legal/matters/dictionaries');
        const payload = await response.json();
        if (response.ok) {
          setDictionaries(payload.dictionaries || {});
          setEntities(payload.entities || []);
        }
      } catch {
        // Справочник не загрузился — покажем коды, но раздел не уроним.
      }
    })();
  }, []);

  useEffect(() => {
    fetch(`/api/settings/view?viewKey=${ATTENTION_VIEW_KEY}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (typeof payload?.settings?.open === 'boolean') setAttentionOpen(payload.settings.open);
      })
      .catch(() => undefined);
  }, []);

  const toggleAttention = () => {
    const next = !attentionOpen;
    setAttentionOpen(next);
    fetch('/api/settings/view', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewKey: ATTENTION_VIEW_KEY, settings: { open: next } }),
    }).catch(() => undefined);
  };

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return matters;
    return matters.filter((row) =>
      [
        row.matter_no,
        row.counterparty_name,
        row.counterparty_inn,
        row.subject,
        row.contract_no,
        row.note,
        row.our_entity_inn ? entityName(entities, row.our_entity_inn) : null,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle)),
    );
  }, [matters, query, entities]);

  const stages = dictionaries.stage || [];
  const stageOrder = useMemo(() => {
    const order = new Map<string, number>();
    stages.forEach((item, index) => order.set(item.code, index));
    return order;
  }, [stages]);

  const columns: GoldColumn<MatterRowUi>[] = useMemo(() => [
    {
      key: 'matter_no', title: 'Дело', group: 'Основное', locked: true,
      render: (row) => <span className="font-semibold text-gray-900">{row.matter_no}</span>,
      sortValue: (row) => row.matter_no,
    },
    {
      key: 'entity', title: 'Юрлицо группы', group: 'Стороны',
      render: (row) => (row.our_entity_inn ? entityName(entities, row.our_entity_inn) : <Dash />),
      sortValue: (row) => (row.our_entity_inn ? entityName(entities, row.our_entity_inn) : null),
    },
    {
      key: 'counterparty', title: 'Контрагент', group: 'Стороны', locked: true,
      render: (row) => (
        <>
          {row.counterparty_name || <Dash />}
          {row.counterparty_inn && <div className="text-[11px] text-gray-400">ИНН {row.counterparty_inn}</div>}
        </>
      ),
      sortValue: (row) => row.counterparty_name,
    },
    {
      key: 'category', title: 'Категория', group: 'Основное',
      render: (row) => (row.category ? dictName(dictionaries, 'category', row.category) : <Dash />),
      sortValue: (row) => (row.category ? dictName(dictionaries, 'category', row.category) : null),
    },
    {
      key: 'subject', title: 'Суть', group: 'Основное',
      render: (row) => (row.subject ? <div className="line-clamp-2" title={row.subject}>{row.subject}</div> : <Dash />),
      sortValue: (row) => row.subject,
    },
    {
      key: 'side', title: 'Сторона', group: 'Стороны',
      render: (row) => dictName(dictionaries, 'matter_side', row.matter_side),
      sortValue: (row) => dictName(dictionaries, 'matter_side', row.matter_side),
    },
    {
      key: 'stage', title: 'Стадия', group: 'Ход дела',
      render: (row) => <MatterStageSelect matterId={row.id} stage={row.stage} dictionaries={dictionaries} onChanged={() => void load()} />,
      sortValue: (row) => stageOrder.get(row.stage) ?? 999,
    },
    {
      key: 'last_event', title: 'Последнее действие', group: 'Ход дела',
      render: (row) => (row.last_event ? (
        <>
          <div className="line-clamp-2" title={row.last_event.title}>{row.last_event.title}</div>
          <div className="text-[11px] text-gray-400">{formatDate(row.last_event.event_on)}</div>
        </>
      ) : <Dash />),
      sortValue: (row) => row.last_event?.event_on,
    },
    {
      key: 'next_action', title: 'Следующее действие', group: 'Ход дела',
      render: (row) => (row.next_action
        ? <div className="line-clamp-2" title={row.next_action}>{row.next_action}</div>
        : <span className="text-red-600">не задано</span>),
      sortValue: (row) => row.next_action,
    },
    {
      key: 'due', title: 'Срок', group: 'Ход дела',
      render: (row) => (
        <>
          {row.next_action_due ? formatDate(row.next_action_due) : <Dash />}
          {row.deadlines.actionOverdue && <div className="text-[11px] font-semibold text-red-600">просрочено</div>}
          {row.deadlines.limitationSoon && <div className="text-[11px] font-semibold text-amber-700">давность на исходе</div>}
          {row.deadlines.limitationExpired && <div className="text-[11px] font-semibold text-red-700">давность истекла</div>}
        </>
      ),
      sortValue: (row) => row.next_action_due,
    },
    {
      key: 'risk', title: 'На кону', group: 'Деньги', align: 'right',
      render: (row) => <RiskAmount risk={row.risk} dictionaries={dictionaries} />,
      sortValue: (row) => Number(row.risk?.totalKopecks ?? 0),
    },
    {
      key: 'note', title: 'Комментарий юриста', group: 'Основное',
      render: (row) => (row.note ? <div className="line-clamp-2" title={row.note}>{row.note}</div> : <Dash />),
      sortValue: (row) => row.note,
    },
  ], [dictionaries, entities, stageOrder, load]);

  const filtersOn = Boolean(stageFilter || query);

  return (
    <div className="flex h-screen flex-col bg-gray-50 p-4">
      <div className="mb-3 flex shrink-0 flex-wrap items-baseline justify-between gap-3 border-b border-gray-200 pb-2">
        <div className="flex items-baseline gap-3">
          <h1 className="text-xl font-bold text-gray-900">Суды</h1>
          <a href="/legal" className="text-xs font-semibold text-gray-500 hover:text-gray-900">
            Исполнительные производства →
          </a>
          <a href="/legal/helpdesk" className="text-xs font-semibold text-gray-500 hover:text-gray-900">
            Юридический помощник →
          </a>
        </div>
        <button
          onClick={() => setCreating((value) => !value)}
          className="bg-gray-900 px-3 py-1 text-xs font-semibold text-white hover:bg-gray-700"
        >
          {creating ? 'Отменить' : '+ Новое дело'}
        </button>
      </div>

      {summary && (
        <div className="mb-3 grid shrink-0 grid-cols-2 gap-px bg-gray-200 md:grid-cols-6">
          <Tile label="Всего дел" value={formatIntRu(summary.total)} />
          <Tile label="В работе" value={formatIntRu(summary.open)} />
          <Tile label="Требуют действия" value={formatIntRu(summary.needAttention)} tone={summary.needAttention > 0 ? 'warn' : undefined} />
          <Tile label="Суды" value={formatIntRu(summary.inCourt)} />
          <Tile label="Исполнение" value={formatIntRu(summary.inEnforcement)} />
          <Tile label="Финансовый риск" value={formatMoneyShort(summary.riskKopecks)} />
        </div>
      )}

      {creating && (
        <div className="max-h-[50vh] shrink-0 overflow-auto">
          <NewMatterForm
            dictionaries={dictionaries}
            entities={entities}
            onCreated={() => {
              setCreating(false);
              void load();
            }}
          />
        </div>
      )}

      {/* «Что требует внимания» сворачивается — и это помнится: иначе при
          длинном списке на основную таблицу не остаётся места. */}
      {attention.length > 0 && (
        <div className="mb-3 shrink-0 bg-white">
          <button
            type="button"
            onClick={toggleAttention}
            className="flex w-full items-center justify-between border-b border-gray-200 px-4 py-2 text-left text-xs font-bold uppercase tracking-wide text-gray-700 hover:bg-gray-50"
          >
            <span>Что требует внимания · {formatIntRu(attention.length)}</span>
            <span className="text-gray-400">{attentionOpen ? '▲' : '▼'}</span>
          </button>
          {attentionOpen && (
            <div className="max-h-48 overflow-auto">
              <table className="min-w-full text-xs">
                <thead className="sticky top-0 bg-gray-100 text-left text-gray-600">
                  <tr>
                    <th className="px-4 py-2 font-normal">Дело</th>
                    <th className="px-4 py-2 font-normal">Контрагент</th>
                    <th className="px-4 py-2 font-normal">Что нужно сделать</th>
                    <th className="px-4 py-2 font-normal">Срок</th>
                    <th className="px-4 py-2 font-normal">Почему здесь</th>
                    <th className="px-4 py-2 text-right font-normal">На кону</th>
                  </tr>
                </thead>
                <tbody>
                  {attention.map((item, index) => (
                    <tr
                      key={item.matter.id}
                      onClick={() => router.push(`/legal/matters/${item.matter.id}`)}
                      className={`cursor-pointer border-b border-gray-100 hover:bg-amber-50 ${index % 2 ? 'bg-gray-50' : ''}`}
                    >
                      <td className="px-4 py-2 font-semibold text-gray-900">{item.matter.matter_no}</td>
                      <td className="px-4 py-2">{item.matter.counterparty_name || <Dash />}</td>
                      <td className="px-4 py-2">{item.matter.next_action || <span className="text-red-600">не задано</span>}</td>
                      <td className="px-4 py-2">
                        {item.matter.next_action_due ? formatDate(item.matter.next_action_due) : <Dash />}
                        {item.matter.deadlines.actionDueInDays !== null && (
                          <span className={`ml-1 ${item.matter.deadlines.actionOverdue ? 'text-red-600' : 'text-gray-500'}`}>
                            {formatDueHint(item.matter.deadlines.actionDueInDays)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        {item.reasons.map((reason) => (
                          <span key={reason} className="mr-1 bg-amber-100 px-1 py-0.5 text-[11px] font-semibold text-amber-800">
                            {ATTENTION_LABELS[reason]}
                          </span>
                        ))}
                      </td>
                      <td className="px-4 py-2 text-right">
                        <RiskAmount risk={item.matter.risk} dictionaries={dictionaries} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {error && <FormError>{error}</FormError>}

      <GoldTable
        viewKey="legal.matters.table"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        onRowClick={(row) => router.push(`/legal/matters/${row.id}`)}
        defaultSort={{ key: 'matter_no', dir: 'desc' }}
        loading={loading}
        emptyText={filtersOn ? 'Ничего не нашлось' : 'Дел пока нет. Первое заводится кнопкой «Новое дело».'}
        toolbar={(
          <>
            <button
              onClick={() => setStageFilter('')}
              className={`px-3 py-1 text-xs font-semibold ${stageFilter === '' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
            >
              Все
            </button>
            {stages.map((stage) => (
              <button
                key={stage.code}
                onClick={() => setStageFilter(stage.code)}
                className={`px-3 py-1 text-xs font-semibold ${stageFilter === stage.code ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
              >
                {stage.name}
              </button>
            ))}
            <span className="ml-auto flex items-center gap-2">
              <GoldSearch
                value={query}
                onChange={setQuery}
                placeholder="Поиск: номер дела, контрагент, ИНН, суть, юрлицо, комментарий"
                width="w-80"
              />
              <ClearFiltersButton active={filtersOn} onClear={() => { setStageFilter(''); setQuery(''); }} />
            </span>
          </>
        )}
      />
    </div>
  );
}

function Tile({ label, value, tone }: { label: string; value: string; tone?: 'warn' }) {
  return (
    <div className="bg-white px-3 py-2">
      <div className="text-[11px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className={`text-lg font-bold ${tone === 'warn' ? 'text-amber-700' : 'text-gray-900'}`}>{value}</div>
    </div>
  );
}
