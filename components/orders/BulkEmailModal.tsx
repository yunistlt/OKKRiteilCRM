'use client';

/**
 * Письмо сразу по нескольким заказам.
 *
 * Владелец 05.10.2026: «нужна функция выделения нескольких заказов и
 * возможность отправить все сразу письма-шаблоны, перенос даты после отправки
 * писем».
 *
 * Шаблон применяется к каждому заказу отдельно: с заданием для ИИ письмо
 * пишется под конкретный заказ, обычный — подставляет его данные. Поэтому это
 * не рассылка одинакового текста, а пачка персональных писем.
 */
import { useEffect, useState } from 'react';
import { FormError } from '@/components/ui/FormError';

type Template = { code: string; name: string; mode?: string };

/**
 * Сколько заказов уходит одним запросом.
 *
 * Письмо от ИИ пишется несколько секунд, а запрос живёт не дольше пяти минут.
 * Двести заказов в тендерных статусах одним запросом не уходят — шлём
 * порциями по очереди и показываем, сколько уже ушло (владелец 14.12.2026).
 */
const CHUNK = 20;

/**
 * Сколько писем показываем перед отправкой.
 *
 * Двести писем никто не читает, а собирать каждое письмом от ИИ — платно и
 * долго. Показываем первые, остальные собираются тем же шаблоном.
 */
const PREVIEW_LIMIT = 10;

function chunks<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

export default function BulkEmailModal({
    numbers,
    onClose,
    onDone,
}: {
    numbers: string[];
    onClose: () => void;
    onDone: () => void;
}) {
    const [templates, setTemplates] = useState<Template[]>([]);
    const [templateCode, setTemplateCode] = useState('');
    const [subject, setSubject] = useState('');
    const [body, setBody] = useState('');
    const [nextContact, setNextContact] = useState('');
    const [sending, setSending] = useState(false);
    /** Показывать письма перед отправкой или слать сразу — выбор человека. */
    const [withPreview, setWithPreview] = useState(true);
    const [letters, setLetters] = useState<Array<{ number: string; to: string | null; client: string | null; subject: string; text: string; reason?: string }> | null>(null);
    const [result, setResult] = useState<{ sent: number; moved: number; failed: Array<{ number: string; reason?: string }>; notMoved: Array<{ number: string; reason: string }> } | null>(null);
    const [error, setError] = useState<string | null>(null);
    /** Сколько заказов уже обработано при отправке порциями. */
    const [progress, setProgress] = useState<number | null>(null);

    useEffect(() => {
        fetch('/api/settings/templates?kind=email&active=true')
            .then((r) => r.json())
            .then((d) => setTemplates(d.email || []))
            .catch(() => undefined);
    }, []);

    /** Собрать письма и показать, ничего не отправляя. */
    const buildPreview = async () => {
        setSending(true);
        setError(null);
        try {
            const res = await fetch('/api/orders/bulk-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    numbers: numbers.slice(0, PREVIEW_LIMIT),
                    templateCode: templateCode || null,
                    subject: templateCode ? null : subject,
                    body: templateCode ? null : body,
                    preview: true,
                }),
            });
            const payload = await res.json();
            if (!res.ok) throw new Error(payload.error || 'Не удалось собрать письма');
            setLetters(payload.letters ?? []);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setSending(false);
        }
    };

    const send = async () => {
        setSending(true);
        setError(null);
        setProgress(0);
        const total = {
            sent: 0,
            moved: 0,
            failed: [] as Array<{ number: string; reason?: string }>,
            notMoved: [] as Array<{ number: string; reason: string }>,
        };
        let done = 0;
        try {
            for (const part of chunks(numbers, CHUNK)) {
                try {
                    const res = await fetch('/api/orders/bulk-email', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            numbers: part,
                            templateCode: templateCode || null,
                            subject: templateCode ? null : subject,
                            body: templateCode ? null : body,
                            nextContact: nextContact || null,
                        }),
                    });
                    const payload = await res.json().catch(() => ({}));
                    if (!res.ok) throw new Error(payload.error || 'почта не ответила');
                    total.sent += payload.sent ?? 0;
                    total.moved += payload.moved ?? 0;
                    total.failed.push(...(payload.failed ?? []));
                    total.notMoved.push(...(payload.notMoved ?? []));
                } catch (e: any) {
                    // Порция не ушла — остальные всё равно шлём, а эти
                    // заказы называем в итоге поимённо.
                    total.failed.push(...part.map((number) => ({ number, reason: e?.message || 'порция не ушла' })));
                }
                done += part.length;
                setProgress(done);
            }
            setResult(total);
            onDone();
        } finally {
            setSending(false);
            setProgress(null);
        }
    };

    const sendingLabel = progress !== null
        ? `Отправлено ${progress.toLocaleString('ru-RU')} из ${numbers.length.toLocaleString('ru-RU')}…`
        : 'Отправляем…';

    return (
        <div className="fixed inset-0 z-[150] flex items-start justify-center overflow-auto bg-black/40 p-6" onClick={sending ? undefined : onClose}>
            <div className="w-full max-w-2xl bg-white p-4" onClick={(e) => e.stopPropagation()}>
                <div className="mb-3 flex items-center justify-between border-b border-gray-200 pb-2">
                    <h3 className="text-lg font-semibold text-gray-900">Письмо по {numbers.length.toLocaleString('ru-RU')} заказам</h3>
                    {/* Пока порции уходят, окно не закрываем: закрытие оборвёт отправку на середине. */}
                    <button onClick={sending ? undefined : onClose} disabled={sending} className="px-2 text-xl leading-none text-gray-400 hover:text-gray-900">×</button>
                </div>

                {letters ? (
                    <div className="space-y-3">
                        <p className="text-sm text-gray-600">
                            Так уйдут письма. Прочитайте и отправьте — или вернитесь и поменяйте шаблон.
                            {numbers.length > letters.length && (
                                <> Показаны первые {letters.length} из {numbers.length.toLocaleString('ru-RU')} — остальные соберутся тем же шаблоном.</>
                            )}
                        </p>
                        <div className="max-h-[50vh] space-y-3 overflow-auto">
                            {letters.map((letter) => (
                                <div key={letter.number} className="border border-gray-200 p-3">
                                    <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-gray-500">
                                        <span>Заказ №{letter.number}{letter.client ? ` · ${letter.client}` : ''}</span>
                                        <span>{letter.to || 'почты нет'}</span>
                                    </div>
                                    {letter.reason ? (
                                        <p className="mt-1 text-sm text-amber-800">Письмо не уйдёт: {letter.reason}</p>
                                    ) : (
                                        <>
                                            <div className="mt-1 text-sm font-semibold text-gray-900">{letter.subject}</div>
                                            <p className="mt-1 whitespace-pre-line text-sm text-gray-800">{letter.text}</p>
                                        </>
                                    )}
                                </div>
                            ))}
                        </div>

                        {error && <FormError>{error}</FormError>}

                        <div className="flex items-center gap-2 border-t border-gray-200 pt-3">
                            <button
                                onClick={send}
                                disabled={sending || (numbers.length <= letters.length && letters.every((l) => l.reason))}
                                className="bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:bg-gray-300"
                            >
                                {sending
                                    ? sendingLabel
                                    : numbers.length > letters.length
                                        ? `Отправить по ${numbers.length.toLocaleString('ru-RU')} заказам`
                                        : `Отправить ${letters.filter((l) => !l.reason).length} писем`}
                            </button>
                            <button
                                onClick={() => setLetters(null)}
                                disabled={sending}
                                className="border border-gray-300 px-4 py-2 text-sm text-gray-700"
                            >
                                Назад
                            </button>
                        </div>
                    </div>
                ) : result ? (
                    <div className="space-y-2 text-sm">
                        <p className="text-gray-900">Отправлено писем: <b>{result.sent.toLocaleString('ru-RU')}</b> из {numbers.length.toLocaleString('ru-RU')}.</p>
                        {result.moved > 0 && <p className="text-gray-700">Дата следующего контакта перенесена у {result.moved} заказов.</p>}
                        {result.notMoved.length > 0 && (
                            <div>
                                <p className="text-gray-700">Письмо ушло, но дата контакта не перенесена:</p>
                                <ul className="mt-1 max-h-40 space-y-0.5 overflow-auto text-xs text-gray-600">
                                    {result.notMoved.map((f) => (
                                        <li key={f.number}>№{f.number} — {f.reason}</li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        {result.failed.length > 0 && (
                            <div>
                                <p className="text-gray-700">Не ушли:</p>
                                <ul className="mt-1 max-h-60 space-y-0.5 overflow-auto text-xs text-gray-600">
                                    {result.failed.map((f) => (
                                        <li key={f.number}>№{f.number} — {f.reason || 'причина неизвестна'}</li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        <button onClick={onClose} className="mt-2 bg-gray-900 px-4 py-2 text-sm font-semibold text-white">Закрыть</button>
                    </div>
                ) : (
                    <div className="space-y-3">
                        <div>
                            <label className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">Шаблон письма</label>
                            <select
                                value={templateCode}
                                onChange={(e) => setTemplateCode(e.target.value)}
                                className="w-full border border-gray-300 px-2 py-1 text-sm"
                            >
                                <option value="">Свой текст на все заказы</option>
                                {templates.map((t) => (
                                    <option key={t.code} value={t.code}>
                                        {t.name}{t.mode === 'ai' ? ' — письмо под каждый заказ' : ''}
                                    </option>
                                ))}
                            </select>
                            <p className="mt-1 text-[11px] text-gray-500">
                                Шаблон применяется к каждому заказу отдельно: подставятся его номер, клиент и состав.
                            </p>
                        </div>

                        {!templateCode && (
                            <>
                                <div>
                                    <label className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">Тема</label>
                                    <input
                                        value={subject}
                                        onChange={(e) => setSubject(e.target.value)}
                                        placeholder="О чём письмо"
                                        className="w-full border border-gray-300 px-2 py-1 text-sm"
                                    />
                                </div>
                                <div>
                                    <label className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">Текст</label>
                                    <textarea
                                        value={body}
                                        onChange={(e) => setBody(e.target.value)}
                                        rows={8}
                                        placeholder="Текст письма — уйдёт одинаковым по всем выбранным заказам"
                                        className="w-full border border-gray-300 px-2 py-1 text-sm"
                                    />
                                </div>
                            </>
                        )}

                        <div>
                            <label className="mb-1 block text-[11px] uppercase tracking-wide text-gray-500">
                                Перенести дату следующего контакта
                            </label>
                            <input
                                type="date"
                                value={nextContact}
                                onChange={(e) => setNextContact(e.target.value)}
                                className="border border-gray-300 px-2 py-1 text-sm"
                            />
                            <p className="mt-1 text-[11px] text-gray-500">
                                Дату двигаем только тем заказам, по которым письмо действительно ушло.
                            </p>
                        </div>

                        {/* Письма можно сперва прочитать, а можно отправить не
                            глядя — решение владельца 05.10.2026. */}
                        <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-700">
                            <input
                                type="checkbox"
                                checked={withPreview}
                                onChange={(e) => setWithPreview(e.target.checked)}
                                className="h-4 w-4"
                            />
                            Показать письма перед отправкой
                        </label>

                        {error && <FormError>{error}</FormError>}

                        <div className="flex items-center gap-2 border-t border-gray-200 pt-3">
                            <button
                                onClick={withPreview ? buildPreview : send}
                                disabled={sending || (!templateCode && !(subject.trim() && body.trim()))}
                                className="bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:bg-gray-300"
                            >
                                {sending
                                    ? (withPreview ? 'Собираем письма…' : sendingLabel)
                                    : withPreview
                                        ? `Собрать ${Math.min(numbers.length, PREVIEW_LIMIT)} писем для проверки`
                                        : `Отправить по ${numbers.length} заказам`}
                            </button>
                            <button onClick={onClose} disabled={sending} className="border border-gray-300 px-4 py-2 text-sm text-gray-700">Отмена</button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
