'use client';

/**
 * Раздел «Переписка» в карточке заказа.
 *
 * Постановка — `docs/order-mail/TZ.md` §4. Две колонки, edge-to-edge, без
 * карточек и теней (`golds/`): слева разговоры заказа, справа открытый.
 * Цитата свёрнута — иначе лента превращается в кашу из «>».
 *
 * Ответ пишется прямо в треде, не модалкой (ТЗ §4): адресат, тема и цитата
 * берутся из письма, на которое отвечают. Отложенная отправка — следующий шаг,
 * и об этом сказано в интерфейсе.
 */
import { useAuth } from '@/components/auth/AuthProvider';
import LetterMarksLine from '@/components/LetterMarksLine';
import type { LetterMarks } from '@/lib/email/letter-marks';
import { isClientDevRole } from '@/lib/sales-roles';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import OrderReplyForm from '@/components/orders/OrderReplyForm';
import { othersInConversation } from '@/lib/order-mail/recipients';
import { orderFileHref } from '@/lib/orders/file-href';
import TextWithOrderLinks from '@/components/ui/TextWithOrderLinks';

type Attachment = { name: string; size: number | null };

type Message = {
    key: string;
    direction: 'in' | 'out';
    subject: string | null;
    from: string | null;
    fromName: string | null;
    to: string | null;
    toAll: string[];
    cc: string[];
    at: string | null;
    text: string;
    quoted: string | null;
    attachments: Attachment[];
    emailId: string | null;
    read: boolean;
    /** Ушло клиенту, но копии в «Отправленных» ящика нет. */
    sentCopyMissing?: boolean;
    marks?: LetterMarks | null;
};

type Thread = {
    key: string;
    subject: string;
    state: 'awaiting_us' | 'awaiting_client' | 'closed';
    stateLabel: string;
    lastAt: string | null;
    unread: number;
    participants: string[];
    messages: Message[];
};

const when = (value: string | null): string => {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return sameDay
        ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
        : date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
};

const size = (bytes: number | null): string => {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
};

/** Цвет состояния: ждём нас — это долг, он должен быть заметен. */
const stateClass = (state: Thread['state']): string => {
    if (state === 'awaiting_us') return 'text-red-700';
    if (state === 'closed') return 'text-gray-400';
    return 'text-gray-500';
};

export default function OrderMailPanel({ orderNumber, onUnread }: { orderNumber: string; onUnread?: (count: number) => void }) {
    const viewOnly = isClientDevRole(useAuth().user?.role);
    const [threads, setThreads] = useState<Thread[] | null>(null);
    const [openKey, setOpenKey] = useState<string | null>(null);
    const [expanded, setExpanded] = useState<Set<string>>(new Set());
    const [query, setQuery] = useState('');
    const marked = useRef<Set<string>>(new Set());
    /** На какое письмо отвечаем. null — композер закрыт. */
    const [replyTo, setReplyTo] = useState<{
        to?: string | null;
        subject?: string | null;
        quote?: string | null;
        cc?: string[];
    } | null>(null);
    const [composing, setComposing] = useState(false);
    /** Подсказка по клавишам: вызывается знаком вопроса (ТЗ §4). */
    const [helpOpen, setHelpOpen] = useState(false);
    /**
     * «О чём договорились» — изложение разговора. Помощник: собирает и
     * показывает, сам ничего не отправляет (ТЗ §6).
     */
    const [summary, setSummary] = useState<{ agreed: string[]; weOwe: string[]; nextStep: string | null } | null>(null);
    const [summaryBusy, setSummaryBusy] = useState(false);
    const [summaryNote, setSummaryNote] = useState<string | null>(null);

    /** Письма, назначенные на будущее: их видно и можно отменить до срока. */
    const [scheduled, setScheduled] = useState<Array<{ jobId: string; sendAt: string; to: string | null; subject: string | null }>>([]);
    /** Пересылка — из обработчика клавиш, поэтому держим свежую ссылку. */
    const forwardRef = useRef<((message: Message) => void) | null>(null);
    /** Поле поиска и открытый тред — чтобы горячие клавиши видели свежее состояние. */
    const searchRef = useRef<HTMLInputElement | null>(null);
    const openRef = useRef<Thread | null>(null);
    const toggleClosedRef = useRef<((thread: Thread) => Promise<void>) | null>(null);

    const load = useCallback(async () => {
        const res = await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/mail`);
        const data = await res.json().catch(() => null);
        const list = (data?.threads || []) as Thread[];
        setThreads(list);
        setScheduled(data?.scheduled || []);
        onUnread?.(Number(data?.unread ?? 0));
        setOpenKey((current) => current ?? (list.length ? list[0].key : null));
    }, [orderNumber, onUnread]);

    useEffect(() => { void load(); }, [load]);

    /**
     * «Загрузить историю»: переписка старше нашего архива (он начинается с
     * 28.06.2026) лежит только в почтовом ящике. Менеджер поднимает её по
     * своей сделке — точечно, по адресам клиента (решение владельца
     * 22.10.2026, доработка №34).
     */
    const [historyBusy, setHistoryBusy] = useState(false);
    const [historyNote, setHistoryNote] = useState<string | null>(null);

    const loadHistory = async () => {
        setHistoryBusy(true);
        setHistoryNote(null);
        try {
            const res = await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/mail/history`, { method: 'POST' });
            const data = await res.json().catch(() => null);
            setHistoryNote(data?.message || data?.error || 'Историю поднять не удалось');
            if (res.ok) await load();
        } catch {
            setHistoryNote('Почтовый ящик не ответил — попробуйте ещё раз');
        } finally {
            setHistoryBusy(false);
        }
    };

    const historyBlock = (
        <div data-action className="mb-2 flex items-center gap-3">
            <button
                type="button"
                onClick={() => void loadHistory()}
                disabled={historyBusy}
                className="border border-gray-300 px-3 py-1 text-xs font-semibold text-gray-700 hover:bg-gray-100 disabled:opacity-50"
                title="Поднять из почтового ящика переписку с этим клиентом, которой ещё нет в заказе"
            >
                {historyBusy ? 'Поднимаю историю…' : 'Загрузить историю'}
            </button>
            {historyNote && <span className="text-xs text-gray-600">{historyNote}</span>}
        </div>
    );

    const open = useMemo(
        () => (threads || []).find((thread) => thread.key === openKey) || null,
        [threads, openKey],
    );

    useEffect(() => { openRef.current = open; }, [open]);

    /**
     * Открытый тред считается прочитанным. Отмечаем в ОКК, флаг `\Seen` в
     * ящике не трогаем — на нём держится автоприём Катерины.
     */
    useEffect(() => {
        if (!open) return;
        const keys = open.messages.filter((m) => m.direction === 'in' && !m.read && !marked.current.has(m.key)).map((m) => m.key);
        if (!keys.length) return;
        for (const key of keys) marked.current.add(key);

        void fetch(`/api/orders/${encodeURIComponent(orderNumber)}/mail`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'read', messageKeys: keys }),
        }).then(() => load());
    }, [open, orderNumber, load]);

    /**
     * Сочетания клавиш (ТЗ §4): для тридцати писем в день это разница в разы.
     * `r` — ответить, `e` — закрыть тред, `u` — к списку, `/` — поиск.
     * Пока человек печатает в поле, клавиши не перехватываем.
     */
    useEffect(() => {
        const typing = (el: EventTarget | null): boolean => {
            const node = el as HTMLElement | null;
            const tag = node?.tagName?.toLowerCase();
            return tag === 'input' || tag === 'textarea' || Boolean(node?.isContentEditable);
        };

        const onKey = (event: KeyboardEvent) => {
            if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
            const thread = openRef.current;

            if (event.key === '/') {
                event.preventDefault();
                searchRef.current?.focus();
                return;
            }
            if (event.key === '?') {
                event.preventDefault();
                setHelpOpen((was) => !was);
                return;
            }
            if (event.key === 'Escape') {
                setHelpOpen(false);
                return;
            }
            // Менеджер по развитию переписку только читает: клавиши «ответить»,
            // «переслать», «закрыть тред» для него не работают.
            if (!thread || viewOnly) return;

            if (event.key === 'r' || event.key === 'к') {
                event.preventDefault();
                const last = [...thread.messages].reverse().find((m) => m.direction === 'in') || thread.messages[thread.messages.length - 1];
                setReplyTo({ to: last.from || thread.participants[0] || null, subject: last.subject, quote: last.text });
                setComposing(true);
            } else if (event.key === 'f' || event.key === 'а') {
                event.preventDefault();
                const last = [...thread.messages].reverse().find((m) => m.direction === 'in') || thread.messages[thread.messages.length - 1];
                forwardRef.current?.(last);
            } else if (event.key === 'e' || event.key === 'у') {
                event.preventDefault();
                void toggleClosedRef.current?.(thread);
            } else if (event.key === 'u' || event.key === 'г') {
                event.preventDefault();
                setComposing(false);
            }
        };

        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [viewOnly]);

    /**
     * Переслать письмо (ТЗ §4).
     *
     * Открываем тот же композер: адресата вписывает человек, тема получает
     * «Fwd:», в тело уходит исходное письмо с шапкой «от кого и когда» — как
     * в любой почте. Вложения исходного письма лежат во вкладке «Файлы»
     * заказа, их прикладывают галочкой; об этом прямо сказано в подсказке
     * под полем, а не предполагается.
     */
    const forward = (message: Message) => {
        const head = [
            '---------- Пересылаемое письмо ----------',
            `От кого: ${message.fromName ? `${message.fromName} <${message.from ?? ''}>` : message.from ?? 'неизвестно'}`,
            `Когда: ${message.at ? new Date(message.at).toLocaleString('ru-RU') : 'не указано'}`,
            `Тема: ${message.subject ?? 'без темы'}`,
            message.attachments.length
                ? `Вложения: ${message.attachments.map((a) => a.name).join(', ')} — приложите их из файлов заказа`
                : '',
            '',
        ].filter(Boolean).join('\n');

        setReplyTo({
            to: null,
            subject: `Fwd: ${String(message.subject ?? '').replace(/^Fwd:\s*/i, '')}`,
            quote: `${head}${message.text}`,
        });
        setComposing(true);
    };

    /** Собрать изложение разговора. */
    const askSummary = async (thread: Thread) => {
        setSummaryBusy(true);
        setSummary(null);
        setSummaryNote(null);
        try {
            const res = await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/mail`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'summary', threadKey: thread.key }),
            });
            const payload = await res.json();
            if (!res.ok) throw new Error(payload.error || 'Изложение не собралось');
            setSummary(payload.summary);
        } catch (e: any) {
            setSummaryNote(e.message);
        } finally {
            setSummaryBusy(false);
        }
    };

    /** Отменить отложенное письмо, пока оно не ушло. */
    const cancelScheduled = async (jobId: string) => {
        await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/mail`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'cancel-scheduled', jobId }),
        });
        await load();
    };

    const toggleClosed = async (thread: Thread) => {
        await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/mail`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: thread.state === 'closed' ? 'reopen' : 'close', threadKey: thread.key }),
        });
        await load();
    };

    useEffect(() => { toggleClosedRef.current = toggleClosed; });
    useEffect(() => { forwardRef.current = forward; });

    const found = useMemo(() => {
        const text = query.trim().toLowerCase();
        if (!text) return threads || [];
        return (threads || []).filter((thread) =>
            thread.subject.toLowerCase().includes(text)
            || thread.participants.some((p) => p.toLowerCase().includes(text))
            || thread.messages.some((m) =>
                (m.text || '').toLowerCase().includes(text)
                || m.attachments.some((a) => a.name.toLowerCase().includes(text))),
        );
    }, [threads, query]);

    /* Назначенные письма видно и без переписки: они уже существуют. */
    const scheduledBlock = scheduled.length ? (
        <div className="mb-2 border border-blue-300 bg-blue-50 px-3 py-2">
            <p className="text-[11px] font-bold uppercase tracking-wide text-blue-900">Письма уйдут позже</p>
            <ul className="mt-1 space-y-1">
                {scheduled.map((letter) => (
                    <li key={letter.jobId} className="flex items-baseline justify-between gap-3 text-xs text-blue-900">
                        <span className="truncate">
                            {new Date(letter.sendAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}
                            {' · '}
                            {letter.to || 'без адреса'}
                            {letter.subject ? ` · ${letter.subject}` : ''}
                        </span>
                        <button
                            onClick={() => void cancelScheduled(letter.jobId)}
                            className="shrink-0 font-semibold text-blue-700 hover:underline"
                        >
                            отменить
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    ) : null;

    if (threads === null) return <p className="text-sm text-gray-500">Загружаем переписку…</p>;
    if (!threads.length) {
        return (
            <>
                {scheduledBlock}
                <p className="text-sm text-gray-500">Писем по заказу нет.</p>
            </>
        );
    }

    return (
        <>
        {scheduledBlock}
        {historyBlock}
        <div className="flex gap-0 border border-gray-200" data-ui-audit="order-mail-panel">
            {/* Один разговор — списка нет: он занимал бы четверть экрана ради
                одной строки (ТЗ §4). Появился второй — список вернулся. */}
            <div className={`w-64 shrink-0 border-r border-gray-200 ${threads.length < 2 ? 'hidden' : ''}`}>
                <input data-view
                    ref={searchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Поиск по переписке (/)"
                    className="w-full border-b border-gray-200 px-2 py-1.5 text-xs focus:border-blue-600 focus:outline-none"
                />
                {/* Подсказка по клавишам: вызывается «?» (ТЗ §4). Без неё о
                    сочетаниях знает только тот, кто их делал. */}
                <button
                    type="button"
                    onClick={() => setHelpOpen((was) => !was)}
                    className="w-full border-b border-gray-200 px-2 py-1 text-left text-[10px] text-gray-400 hover:text-gray-700"
                >
                    Клавиши: ?
                </button>
                {helpOpen && (
                    <dl className="border-b border-gray-200 bg-gray-50 px-2 py-1.5 text-[11px] text-gray-600">
                        {[
                            ['r', 'ответить'],
                            ['f', 'переслать'],
                            ['e', 'закрыть или вернуть тред'],
                            ['u', 'свернуть ответ'],
                            ['/', 'поиск по переписке'],
                            ['?', 'эта подсказка'],
                        ].map(([key, what]) => (
                            <div key={key} className="flex gap-2">
                                <dt className="w-6 shrink-0 font-bold text-gray-900">{key}</dt>
                                <dd>{what}</dd>
                            </div>
                        ))}
                    </dl>
                )}
                <ul className="max-h-[360px] overflow-y-auto">
                    {found.map((thread) => (
                        <li key={thread.key}>
                            <button data-view
                                onClick={() => setOpenKey(thread.key)}
                                className={`w-full border-b border-gray-100 px-2 py-2 text-left hover:bg-gray-50 ${thread.key === openKey ? 'bg-gray-100' : ''}`}
                            >
                                <div className="flex items-baseline justify-between gap-2">
                                    <span className={`truncate text-[13px] ${thread.unread ? 'font-bold text-gray-900' : 'text-gray-800'}`}>
                                        {thread.subject}
                                    </span>
                                    <span className="shrink-0 text-[10px] text-gray-400">{when(thread.lastAt)}</span>
                                </div>
                                <div className="mt-0.5 flex items-center justify-between gap-2">
                                    <span className="truncate text-[11px] text-gray-500">
                                        {thread.participants[0] || 'переписка по заказу'}
                                    </span>
                                    <span className={`shrink-0 text-[10px] font-semibold ${stateClass(thread.state)}`}>
                                        {thread.unread ? `${thread.unread} новых` : thread.stateLabel}
                                    </span>
                                </div>
                            </button>
                        </li>
                    ))}
                    {!found.length && <li className="px-2 py-3 text-xs text-gray-500">Ничего не нашли.</li>}
                </ul>
            </div>

            <div className="min-w-0 flex-1">
                {open && (
                    <>
                        <div className="flex items-center justify-between gap-3 border-b border-gray-200 px-3 py-2">
                            <div className="min-w-0">
                                <p className="truncate text-sm font-semibold text-gray-900">{open.subject}</p>
                                <p className="text-[11px] text-gray-500">
                                    {open.stateLabel}
                                    {open.participants.length ? ` · ${open.participants.join(', ')}` : ''}
                                </p>
                            </div>
                            <button
                                onClick={() => {
                                    const last = [...open.messages].reverse().find((m) => m.direction === 'in') || open.messages[open.messages.length - 1];
                                    setReplyTo({ to: last.from || open.participants[0] || null, subject: last.subject, quote: last.text });
                                    setComposing(true);
                                }}
                                className="shrink-0 border border-blue-600 px-2 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                            >
                                Ответить
                            </button>
                            {/* Помощник: пересказ разговора. Ничего не отправляет
                                и в заказе не меняет (ТЗ §6). */}
                            <button
                                onClick={() => void askSummary(open)}
                                disabled={summaryBusy}
                                className="shrink-0 border border-gray-300 px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:text-gray-400"
                            >
                                {summaryBusy ? 'Читаю переписку…' : 'О чём договорились'}
                            </button>
                            <button
                                onClick={() => toggleClosed(open)}
                                className="shrink-0 border border-gray-300 px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50"
                            >
                                {open.state === 'closed' ? 'Вернуть в работу' : 'Закрыть тред'}
                            </button>
                        </div>

                        {(summary || summaryNote) && (
                            <div className="border-b border-gray-200 bg-amber-50 px-3 py-2 text-[12px] text-gray-800">
                                {summaryNote && <p className="text-amber-900">{summaryNote}</p>}
                                {summary && (
                                    <>
                                        <p className="text-[10px] font-black uppercase tracking-wide text-amber-800">
                                            Пересказ помощника — проверьте по письмам
                                        </p>
                                        {summary.agreed.length > 0 && (
                                            <div className="mt-1">
                                                <span className="font-semibold">Договорились:</span>
                                                <ul className="ml-4 list-disc">
                                                    {summary.agreed.map((line) => <li key={line}>{line}</li>)}
                                                </ul>
                                            </div>
                                        )}
                                        {summary.weOwe.length > 0 && (
                                            <div className="mt-1">
                                                <span className="font-semibold">Мы обещали:</span>
                                                <ul className="ml-4 list-disc">
                                                    {summary.weOwe.map((line) => <li key={line}>{line}</li>)}
                                                </ul>
                                            </div>
                                        )}
                                        {summary.nextStep && (
                                            <p className="mt-1"><span className="font-semibold">Дальше:</span> {summary.nextStep}</p>
                                        )}
                                    </>
                                )}
                            </div>
                        )}

                        <div className="max-h-[360px] overflow-y-auto">
                            {open.messages.map((message) => (
                                <article
                                    key={message.key}
                                    className={`border-b border-gray-100 px-3 py-2 ${message.direction === 'out' ? 'bg-blue-50/40' : ''}`}
                                >
                                    <header className="flex items-baseline justify-between gap-2">
                                        <span className="truncate text-xs font-semibold text-gray-900">
                                            {message.direction === 'in'
                                                ? (message.fromName || message.from || 'Клиент')
                                                : `Мы → ${message.to || 'клиенту'}`}
                                        </span>
                                        <span className="shrink-0 text-[10px] text-gray-400">{when(message.at)}</span>
                                    </header>

                                    {/* Кто ещё в письме: без этой строки менеджер не
                                        знает, что переписку читают бухгалтер и
                                        начальник клиента. */}
                                    {message.cc?.length > 0 && (
                                        <p className="text-[10px] text-gray-500">Копия: {message.cc.join(', ')}</p>
                                    )}

                                    {message.marks && <LetterMarksLine marks={message.marks} />}

                                    {/* Письмо клиент получил, но в самой почте его
                                        не видно: копия в «Отправленные» ещё не легла.
                                        Молча это держать нельзя — человек решит, что
                                        письмо не ушло, и отправит второе. */}
                                    {message.sentCopyMissing && (
                                        <p className="mt-1 border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-900">
                                            Клиенту отправлено. В почтовом ящике этого письма нет — ищите его здесь.
                                        </p>
                                    )}

                                    {/* Номера заказов и адреса в письме — ссылками:
                                        ссылка на каталог выглядела неработающей
                                        (Лена Парфёнова 12.10.2026). */}
                                    <p className="mt-1 whitespace-pre-wrap text-[13px] leading-snug text-gray-800">
                                        {message.text
                                            ? <TextWithOrderLinks text={message.text} />
                                            : '— пусто —'}
                                    </p>

                                    {message.quoted && (
                                        <>
                                            <button data-view
                                                onClick={() => setExpanded((current) => {
                                                    const next = new Set(current);
                                                    if (next.has(message.key)) next.delete(message.key);
                                                    else next.add(message.key);
                                                    return next;
                                                })}
                                                className="mt-1 text-[11px] font-semibold text-blue-700 hover:underline"
                                            >
                                                {expanded.has(message.key) ? 'Скрыть цитату' : '··· показать цитату'}
                                            </button>
                                            {expanded.has(message.key) && (
                                                <pre className="mt-1 whitespace-pre-wrap border-l-2 border-gray-200 pl-2 text-[11px] text-gray-500">
                                                    {message.quoted}
                                                </pre>
                                            )}
                                        </>
                                    )}

                                    <button
                                        onClick={() => {
                                            setReplyTo({ to: message.from || open.participants[0] || null, subject: message.subject, quote: message.text });
                                            setComposing(true);
                                        }}
                                        className="mt-1 mr-3 text-[11px] font-semibold text-blue-700 hover:underline"
                                    >
                                        ответить
                                    </button>

                                    {/* «Ответить всем» — когда в ПИСЬМЕ КЛИЕНТА
                                        несколько человек: снабженец, бухгалтер,
                                        начальник. Иначе разговор разваливается
                                        на два. На своём письме кнопки нет: там
                                        отвечать некому (проверка 11.10.2026). */}
                                    {message.direction === 'in' && othersInConversation(message).length > 0 && (
                                        <button
                                            onClick={() => {
                                                setReplyTo({
                                                    to: message.from || open.participants[0] || null,
                                                    subject: message.subject,
                                                    quote: message.text,
                                                    cc: othersInConversation(message),
                                                });
                                                setComposing(true);
                                            }}
                                            className="mt-1 mr-3 text-[11px] font-semibold text-blue-700 hover:underline"
                                        >
                                            ответить всем
                                        </button>
                                    )}

                                    <button
                                        onClick={() => forward(message)}
                                        className="mt-1 mr-3 text-[11px] font-semibold text-blue-700 hover:underline"
                                    >
                                        переслать
                                    </button>

                                    {message.attachments.length > 0 && (
                                        <ul className="mt-1.5 flex flex-wrap gap-2">
                                            {message.attachments.map((file) => (
                                                <li key={file.name} className="text-[11px]">
                                                    {message.emailId ? (
                                                        <a
                                                            href={orderFileHref({ orderNumber, emailId: message.emailId, name: file.name })}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                            className="font-semibold text-blue-700 hover:underline"
                                                        >
                                                            {file.name}
                                                        </a>
                                                    ) : (
                                                        <span className="text-gray-600">{file.name}</span>
                                                    )}
                                                    {size(file.size) ? <span className="ml-1 text-gray-400">{size(file.size)}</span> : null}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </article>
                            ))}
                        </div>

                        {composing && (
                            /* Композер в треде, а не поверх карточки: человек видит,
                               на что отвечает, пока пишет. */
                            <div className="border-t border-gray-300">
                                <OrderReplyForm
                                    orderNumber={orderNumber}
                                    replyTo={replyTo}
                                    onClose={() => { setComposing(false); setReplyTo(null); }}
                                    onSent={() => { setComposing(false); setReplyTo(null); void load(); }}
                                />
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
        </>
    );
}
