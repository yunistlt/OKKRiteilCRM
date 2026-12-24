'use client';

// Все звонки компании: кто звонил, кому, по какому заказу, с записью и расшифровкой.
import { useCallback, useEffect, useRef, useState } from 'react';
import OrderNumberLink from '@/components/ui/OrderNumberLink';
import DialWithOrder from '@/components/calls/DialWithOrder';
import GoldTable, { Dash, type GoldColumn, type SortState } from '@/components/ui/GoldTable';
import { useAuth } from '@/components/auth/AuthProvider';
import ClearFiltersButton from '@/components/ui/ClearFiltersButton';
import { FormError } from '@/components/ui/FormError';

type Call = {
    id: string;
    date: string | null;
    direction: string;
    phone: string | null;
    managerName: string | null;
    orderNumber: string | null;
    /** Идентификатор звонка — по нему подтверждается подсказанный заказ. */
    callId?: string | null;
    /** Разбор разговора нашёл в тексте номер заказа; привязкой станет после подтверждения. */
    suggestedOrder?: { orderId: number; number: string } | null;
    /**
     * Номер есть в карточке клиента — только по таким звоним из реестра
     * (решение владельца 08.10.2026). null — кнопки не будет.
     */
    knownClientId?: number | null;
    /** Название клиента из карточки — колонка «Клиент», ссылка на карточку. */
    clientName?: string | null;
    /** Номер известен системе: есть в карточке или вписан в заказ. */
    knownPhone?: boolean;
    missed: boolean;
    durationSec: number;
    recordingUrl: string | null;
    hasTranscript: boolean;
    transcript: string | null;
};

const formatDate = (value: string | null) =>
    value ? new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '—';

const formatDuration = (sec: number) => {
    if (!sec) return '—';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
};

const DEFAULT_SORT: SortState = { key: 'date', dir: 'desc' };

/** Вид этого экрана сложился до голда — его не меняем (владелец 24.12.2026). */
const LOOK = {
    frame: 'border border-gray-200',
    table: 'w-full text-sm',
    head: 'text-left text-[10px] uppercase tracking-widest text-gray-500',
    th: 'border-b border-gray-200 bg-white px-3 py-2',
    td: 'px-3 py-2 align-top',
};

/** Календарь открывается щелчком по всему полю — голд §7.2. */
const openCalendar = (e: React.MouseEvent<HTMLInputElement>) => {
    try { e.currentTarget.showPicker(); } catch { /* браузер не умеет — остаётся значок */ }
};

export default function CallsClient() {
    const { user } = useAuth();
    const [calls, setCalls] = useState<Call[]>([]);
    // Кому сейчас звоним: по номеру телефона, чтобы не дать нажать дважды.
    const [dialNote, setDialNote] = useState<string | null>(null);
    const [direction, setDirection] = useState('all');
    const [missed, setMissed] = useState(false);
    const [search, setSearch] = useState('');
    const [query, setQuery] = useState('');
    // Дата и длительность: звонок не всегда привязан к заказу, и его ищут по дате.
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const [minSec, setMinSec] = useState('');
    /** Добавочный выбранного менеджера. */
    const [manager, setManager] = useState('');
    const [managers, setManagers] = useState<Array<{ extension: string; name: string }>>([]);
    const [page, setPage] = useState(1);
    const [hasMore, setHasMore] = useState(false);
    /** Порядок и размер страницы отдаёт таблица, прочитав личную раскладку. */
    const [view, setView] = useState<{ pageSize: number; sort: SortState | null } | null>(null);
    /** Ответы приходят не по порядку: показываем только последний запрос. */
    const requestNo = useRef(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [openId, setOpenId] = useState<string | null>(null);
    /**
     * Какую запись слушаем. Раньше «слушать» было ссылкой в новую вкладку:
     * браузер её скачивал, и из реестра звонок было не послушать (вопрос
     * Евгении Матвеевой 13.10.2026 — «как прослушать тут звонок??»). Играем на
     * месте тем же проигрывателем, что в ОКК.
     */
    const [playingId, setPlayingId] = useState<string | null>(null);

    // Подтверждение подсказанного заказа: после него звонок привязан к заказу
    // способом «указал менеджер».
    const [bindingId, setBindingId] = useState<string | null>(null);
    const confirmOrder = async (callId: string, orderId: number) => {
        setBindingId(callId);
        try {
            const res = await fetch(`/api/calls/${encodeURIComponent(callId)}/order`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId }),
            });
            if (!res.ok) throw new Error((await res.json()).error || 'Не удалось привязать');
            await load();
        } catch (e: any) {
            setError(e.message);
        } finally {
            setBindingId(null);
        }
    };

    const load = useCallback(async () => {
        if (!view) return;
        const mine = ++requestNo.current;
        setLoading(true);
        try {
            const params = new URLSearchParams({
                direction,
                page: String(page),
                pageSize: String(view.pageSize),
                dir: view.sort?.dir ?? 'desc',
            });
            if (manager) params.set('manager', manager);
            if (missed) params.set('missed', '1');
            if (query) params.set('search', query);
            if (from) params.set('from', from);
            if (to) params.set('to', to);
            if (minSec) params.set('minSec', minSec);
            const res = await fetch(`/api/calls/list?${params.toString()}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Не удалось получить звонки');
            if (mine !== requestNo.current) return;
            setCalls(data.calls || []);
            setHasMore(Boolean(data.hasMore));
            setManagers(data.managers || []);
            setError(null);
        } catch (e: any) {
            if (mine === requestNo.current) setError(e.message);
        } finally {
            if (mine === requestNo.current) setLoading(false);
        }
    }, [direction, missed, query, from, to, minSec, manager, page, view]);

    /** Любой отбор открывает список с первой страницы. */
    const filter = <T,>(set: (value: T) => void) => (value: T) => {
        set(value);
        setPage(1);
    };

    const clearSearch = () => {
        setSearch('');
        filter(setQuery)('');
    };

    useEffect(() => {
        void load();
    }, [load]);

    const columns: GoldColumn<Call>[] = [
        {
            key: 'date',
            title: 'Когда',
            locked: true,
            serverSort: true,
            render: (call) => (
                <div className="whitespace-nowrap text-gray-700">
                    {formatDate(call.date)}
                </div>
            ),
        },
        {
            key: 'direction',
            title: 'Направление',
            render: (call) => (
                <div>
                    <span className={call.direction === 'Входящий' ? 'text-green-700' : 'text-blue-700'}>
                        {call.direction}
                    </span>
                    {call.missed && <span className="ml-2 text-red-700">без ответа</span>}
                </div>
            ),
        },
        {
            key: 'phone',
            title: 'Телефон',
            render: (call) => (
                <div className="whitespace-nowrap text-gray-800">
                    {call.phone || '—'}
                    {/* Кнопка только у номеров из карточки клиента.
                        В реестре полно автоответчиков, переадресаций
                        и чужих номеров — набирать их нельзя. */}
                    {call.phone && call.knownPhone && (
                        /* Перед гудком спрашиваем заказ: привязка приходит
                           вместе с набором, после разговора её взять
                           неоткуда (решение владельца 15.10.2026). */
                        <span className="ml-2">
                            <DialWithOrder
                                phone={call.phone}
                                managerId={user?.retail_crm_manager_id ?? null}
                                onDialed={setDialNote}
                            />
                        </span>
                    )}
                </div>
            ),
        },
        {
            key: 'client',
            title: 'Клиент',
            render: (call) => (
                <div>
                    {call.knownClientId ? (
                        <a
                            href={`/clients/${call.knownClientId}`}
                            className="font-semibold text-blue-700 hover:underline"
                        >
                            {call.clientName || `Карточка №${call.knownClientId}`}
                        </a>
                    ) : call.knownPhone ? (
                        // Номер взят из заказа, карточки у него нет.
                        <span className="text-gray-500">номер из заказа</span>
                    ) : (
                        <span className="text-gray-400">—</span>
                    )}
                </div>
            ),
        },
        {
            key: 'manager',
            title: 'Менеджер',
            render: (call) => (
                <div className="text-gray-700">
                    {call.managerName || <Dash />}
                </div>
            ),
        },
        {
            key: 'order',
            title: 'Заказ',
            render: (call) => (
                <div>
                    {call.orderNumber ? (
                        <OrderNumberLink number={call.orderNumber} />
                    ) : call.suggestedOrder && call.callId ? (
                        // Подсказка разбора: номер прозвучал в разговоре.
                        // Привязкой становится только после подтверждения
                        // человеком (решение владельца 05.10.2026).
                        <button
                            type="button"
                            disabled={bindingId === call.callId}
                            onClick={() => void confirmOrder(call.callId!, call.suggestedOrder!.orderId)}
                            className="border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                            title="Номер прозвучал в разговоре — подтвердите, что звонок по этому заказу"
                        >
                            №{call.suggestedOrder.number}? подтвердить
                        </button>
                    ) : (
                        <OrderNumberLink number={call.orderNumber} />
                    )}
                </div>
            ),
        },
        {
            key: 'duration',
            title: 'Длительность',
            render: (call) => (
                <div className="whitespace-nowrap text-gray-700">
                    {formatDuration(call.durationSec)}
                </div>
            ),
        },
        {
            key: 'record',
            title: 'Запись',
            render: (call) => (
                <div className="whitespace-nowrap">
                    {call.recordingUrl ? (
                        <button
                            type="button"
                            onClick={() => setPlayingId(playingId === call.id ? null : call.id)}
                            className="font-semibold text-blue-700 hover:underline"
                        >
                            {playingId === call.id ? 'свернуть' : 'слушать'}
                        </button>
                    ) : (
                        <span className="text-gray-400">нет</span>
                    )}
                    {call.hasTranscript && (
                        <button
                            type="button"
                            onClick={() => setOpenId(openId === call.id ? null : call.id)}
                            className="ml-3 font-semibold text-blue-700"
                        >
                            расшифровка
                        </button>
                    )}
                </div>
            ),
        },
    ];

    return (
        <div className="flex h-full min-h-[900px] flex-col p-6 md:min-h-[480px]">
            <div className="mb-4">
                <h1 className="text-xl font-semibold text-gray-900">Звонки</h1>
                <p className="mt-1 text-sm text-gray-500">
                    Разговоры отдела продаж: кто звонил, по какому заказу, с записью и расшифровкой.
                    Привязка к заказу — из нашей базы; у старых звонков она осталась из RetailCRM.
                </p>
            </div>

            <div className="mb-3 flex flex-wrap items-center gap-2">
                {[
                    { code: 'all', label: 'Все' },
                    { code: 'in', label: 'Входящие' },
                    { code: 'out', label: 'Исходящие' },
                ].map((d) => (
                    <button
                        key={d.code}
                        type="button"
                        onClick={() => filter(setDirection)(d.code)}
                        className={`px-3 py-1.5 text-sm font-semibold ${
                            direction === d.code ? 'bg-gray-900 text-white' : 'border border-gray-200 bg-white text-gray-700'
                        }`}
                    >
                        {d.label}
                    </button>
                ))}
                <button
                    type="button"
                    onClick={() => filter(setMissed)(!missed)}
                    className={`px-3 py-1.5 text-sm font-semibold ${
                        missed ? 'bg-gray-900 text-white' : 'border border-gray-200 bg-white text-gray-700'
                    }`}
                >
                    Только без ответа
                </button>
                <label className="flex items-center gap-1 text-sm text-gray-600">
                    с
                    <input type="date" value={from} onClick={openCalendar} onChange={(e) => filter(setFrom)(e.target.value)} className="cursor-pointer border border-gray-200 px-2 py-1.5 text-sm" />
                </label>
                <label className="flex items-center gap-1 text-sm text-gray-600">
                    по
                    <input type="date" value={to} onClick={openCalendar} onChange={(e) => filter(setTo)(e.target.value)} className="cursor-pointer border border-gray-200 px-2 py-1.5 text-sm" />
                </label>
                <select value={minSec} onChange={(e) => filter(setMinSec)(e.target.value)} className="border border-gray-200 px-3 py-1.5 text-sm text-gray-700">
                    <option value="">Любая длительность</option>
                    <option value="1">Состоявшиеся (от 1 сек)</option>
                    <option value="30">От 30 секунд</option>
                    <option value="60">От 1 минуты</option>
                    <option value="180">От 3 минут</option>
                    <option value="600">От 10 минут</option>
                </select>
                <select
                    value={manager}
                    onChange={(e) => filter(setManager)(e.target.value)}
                    aria-label="Менеджер"
                    className="border border-gray-200 px-3 py-1.5 text-sm text-gray-700"
                >
                    <option value="">Все менеджеры</option>
                    {managers.map((m) => (
                        <option key={m.extension} value={m.extension}>{m.name}</option>
                    ))}
                </select>
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        filter(setQuery)(search.trim());
                    }}
                    className="flex items-center gap-2"
                >
                    <span className="relative">
                        <input
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Escape') clearSearch(); }}
                            placeholder="Клиент, телефон, заказ или менеджер"
                            className="w-60 border border-gray-200 py-1.5 pl-3 pr-7 text-sm"
                        />
                        {search && (
                            <button
                                type="button"
                                onClick={clearSearch}
                                aria-label="Очистить поиск"
                                className="absolute right-1 top-1/2 -translate-y-1/2 px-1 text-gray-400 hover:text-gray-900"
                            >
                                ×
                            </button>
                        )}
                    </span>
                    <button type="submit" className="border border-gray-300 bg-white px-3 py-1.5 text-sm font-semibold text-gray-700">
                        Найти
                    </button>
                </form>
                <ClearFiltersButton
                    active={direction !== 'all' || missed || Boolean(search || query || from || to || minSec || manager)}
                    onClear={() => {
                        setDirection('all');
                        setMissed(false);
                        setSearch('');
                        setQuery('');
                        setFrom('');
                        setTo('');
                        setMinSec('');
                        setManager('');
                        setPage(1);
                    }}
                    className="py-1.5 text-sm"
                />
            </div>

            {error && <FormError>{error}</FormError>}
            {dialNote && <p className="mb-3 border-l-[3px] border-l-blue-600 bg-blue-50 px-3 py-2 text-sm text-blue-900">{dialNote}</p>}
            <GoldTable
                viewKey="calls.table"
                columns={columns}
                rows={calls}
                rowKey={(call) => call.id}
                defaultSort={DEFAULT_SORT}
                loading={loading}
                emptyText="Звонков не найдено."
                look={LOOK}
                server={{ page, onPage: setPage, hasMore, onView: setView }}
                expanded={(call) => {
                    const playing = playingId === call.id && call.recordingUrl;
                    const reading = openId === call.id && call.transcript;
                    if (!playing && !reading) return null;
                    return (
                        <>
                            {playing && call.recordingUrl && (
                                <>
                                    {/* Запись лежит в хранилище Телфина: отдаём её
                                        через свой прокси — напрямую браузер её
                                        скачивает, а не играет. */}
                                    <audio
                                        controls
                                        autoPlay
                                        preload="none"
                                        src={`/api/proxy/audio?url=${encodeURIComponent(call.recordingUrl)}`}
                                        className="w-full"
                                    />
                                    <a
                                        href={call.recordingUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="mt-1 inline-block text-xs text-gray-500 hover:underline"
                                    >
                                        скачать файл
                                    </a>
                                </>
                            )}
                            {reading && <p className="whitespace-pre-line text-sm text-gray-800">{call.transcript}</p>}
                        </>
                    );
                }}
            />
        </div>
    );
}
