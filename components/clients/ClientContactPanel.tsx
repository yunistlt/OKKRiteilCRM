'use client';

/**
 * «Связаться с клиентом» — звонок, письмо и итог контакта прямо из карточки
 * клиента.
 *
 * Андрей 11.12.2026: план дня ведёт задачу «развитие клиента» в карточку
 * клиента, а позвонить и написать можно было только из заказа — менеджер был в
 * ловушке. Звонок и письмо отсюда привязываются к КЛИЕНТУ, не к заказу.
 * Задача развития закрывается, когда за день есть звонок (разговор состоялся)
 * или письмо И итог: комментарий и дата следующего контакта.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Mail, Phone, Loader, Check, ChevronDown, ChevronUp, Pencil } from 'lucide-react';
import { useAuth } from '@/components/auth/AuthProvider';
import { FormError } from '@/components/ui/FormError';
import CallRecordingButton from '@/components/calls/CallRecordingButton';
import LetterMarksLine from '@/components/LetterMarksLine';
import type { LetterMarks } from '@/lib/email/letter-marks';

export type ContactPhone = {
    value: string;
    label: string;
    /** Имя человека, у которого записан номер; нет — номер без имени. */
    name?: string | null;
    /** Другие номера того же человека: они останутся за прежним именем. */
    otherPhones?: string[];
};
export type ContactEmail = { value: string; label: string };
export type ContactLogEvent = {
    at: string;
    kind: 'call' | 'letter' | 'note';
    text: string;
    by: string | null;
    nextContactAt?: string | null;
    answered?: boolean;
    phone?: string | null;
    recordingUrl?: string | null;
    marks?: LetterMarks | null;
};

const KIND_LABEL: Record<ContactLogEvent['kind'], string> = {
    call: 'Звонок',
    letter: 'Письмо',
    note: 'Итог',
};

const ruDate = (iso: string) => String(iso).slice(0, 10).split('-').reverse().join('.');
const ruDateTime = (iso: string) =>
    new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Завтра по часам браузера — самая ранняя дата следующего контакта. */
function tomorrow(): string {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Набрать номер из карточки клиента. Что получилось — словами и, если набор пошёл, с номером звонка. */
async function startCall(phone: string, clientId: string, managerId: number | null): Promise<{ note: string; callId?: string; ok: boolean }> {
    try {
        const res = await fetch('/api/calls/initiate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phoneNumber: phone.trim(), managerId, clientId }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) throw new Error(data?.error || 'Звонок не пошёл');
        return data.mock
            ? { ok: true, note: 'Демо-режим: звонок не совершён, ключи телефонии не заданы.' }
            : { ok: true, note: `Сначала звонит ваш телефон — ответьте в Linphone, и ОКК наберёт ${phone}.`, callId: data.callSid };
    } catch (e: any) {
        return { ok: false, note: e?.message || 'Звонок не пошёл' };
    }
}

type CallOutcome = Awaited<ReturnType<typeof startCall>>;

function CallButton({ phone, clientId, managerId, onDone }: {
    phone: ContactPhone;
    clientId: string;
    managerId: number | null;
    onDone: (outcome: CallOutcome) => void;
}) {
    const [busy, setBusy] = useState(false);
    const digits = phone.value.replace(/\D/g, '');

    const call = async () => {
        setBusy(true);
        onDone(await startCall(phone.value, clientId, managerId));
        setBusy(false);
    };

    return (
        <button
            type="button"
            onClick={call}
            disabled={busy || !managerId || digits.length < 6}
            title={!managerId ? 'Ваша учётная запись не связана с менеджером — звонить нечем' : `Позвонить на ${phone.value} · ${phone.label}`}
            className="flex max-w-full items-center gap-1 border border-gray-300 px-1.5 py-0.5 hover:border-gray-900 hover:bg-gray-900 hover:text-white disabled:opacity-30"
        >
            {busy ? <Loader size={11} className="shrink-0 animate-spin" /> : <Phone size={11} className="shrink-0" />}
            <span className="font-semibold tabular-nums">{phone.value}</span>
            <span className="truncate text-[10px] opacity-60">{phone.label}</span>
        </button>
    );
}

export default function ClientContactPanel({
    clientId,
    clientName,
    phones,
    wrongPhones = [],
    emails,
    log,
    onChanged,
}: {
    clientId: string;
    clientName: string;
    phones: ContactPhone[];
    /** Отмечены «не тот номер»: звонить не предлагаем, отметку можно снять. */
    wrongPhones?: ContactPhone[];
    emails: ContactEmail[];
    log: ContactLogEvent[];
    onChanged: () => void;
}) {
    const { user } = useAuth();
    const managerId = user?.retail_crm_manager_id ?? null;
    // Менеджер по развитию писем не отправляет: оставляет заявку, письмо шлёт
    // ИИ ОКК (владелец 13.12.2026, 15.12.2026, lib/own-crm/dev-letter.ts).
    const canMail = user?.role !== 'client_dev';
    const [botRequest, setBotRequest] = useState('');
    const [botBusy, setBotBusy] = useState(false);
    const [botNote, setBotNote] = useState<string | null>(null);
    const [botError, setBotError] = useState<string | null>(null);
    // В карточке нет почты — спрашиваем её тут же, а не отправляем искать поле.
    const [needEmail, setNeedEmail] = useState(false);
    const [botEmail, setBotEmail] = useState('');
    const sendBotLetter = async () => {
        setBotBusy(true);
        setBotNote(null);
        setBotError(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/dev-letter`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ request: botRequest, email: needEmail ? botEmail : undefined }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                setNeedEmail(data?.code === 'need_email');
                throw new Error(data?.error || 'Письмо не ушло');
            }
            setNeedEmail(false);
            setBotEmail('');
            setBotNote(data.queued
                ? 'Заявка принята. Разговор ещё не пришёл из телефонии — письмо уйдёт само, когда он придёт.'
                : data.duplicate
                ? `По этому разговору письмо уже ушло на ${data.to}.`
                : `ИИ ОКК отправил письмо «${data.subject}» на ${data.to}${data.items ? `, товаров в подборке: ${data.items}` : ''}.`);
            setBotRequest('');
            onChanged();
        } catch (e: any) {
            setBotError(e?.message || 'Письмо не ушло');
        } finally {
            setBotBusy(false);
        }
    };

    const [callNote, setCallNote] = useState<string | null>(null);
    const [callProblem, setCallProblem] = useState<string | null>(null);
    /**
     * Чем кончился набор. «Позвонить» — обратный вызов: сначала звонит телефон
     * менеджера. Не ответил он — клиенту не звонили, и об этом надо сказать, а
     * не молчать (15.12.2026, 29 попыток подряд). Спрашиваем раз в 15 секунд,
     * не дольше двух минут и только на открытой вкладке.
     */
    const [watched, setWatched] = useState<string | null>(null);
    useEffect(() => {
        if (!watched) return;
        let tries = 0;
        const timer = setInterval(async () => {
            if (document.hidden) return;
            tries += 1;
            const data = await fetch(`/api/calls/${watched}/status`).then((r) => r.json()).catch(() => null);
            if (data?.state === 'own_phone') {
                setCallNote(null);
                setCallProblem(data.message);
            }
            if ((data?.state && data.state !== 'waiting') || tries >= 8) {
                setWatched(null);
                if (data?.state !== 'waiting') onChangedRef.current();
            }
        }, 15_000);
        return () => clearInterval(timer);
    }, [watched]);
    const onChangedRef = useRef(onChanged);
    onChangedRef.current = onChanged;
    const onDialed = (outcome: CallOutcome) => {
        setCallNote(outcome.ok ? outcome.note : null);
        setCallProblem(outcome.ok ? null : outcome.note);
        setWatched(outcome.callId ?? null);
        onChanged();
    };

    // Новый номер клиента — не уходя из «Позвонить» (Ярослав, 16.12.2026).
    const [adding, setAdding] = useState(false);
    const [newPhone, setNewPhone] = useState('');
    const [newName, setNewName] = useState('');
    const [addBusy, setAddBusy] = useState(false);
    const [addNote, setAddNote] = useState<string | null>(null);
    const [addError, setAddError] = useState<string | null>(null);
    const addPhone = async (thenCall: boolean) => {
        setAddBusy(true);
        setAddNote(null);
        setAddError(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/new-phone`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: newPhone, name: newName.trim() || undefined }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Номер не сохранился');
            setAddNote([
                data.already ? `Номер ${data.phone} уже есть в карточке.` : `Номер ${data.phone} добавлен.`,
                data.boundCalls ? 'Ваш разговор по нему привязан к клиенту.' : null,
            ].filter(Boolean).join(' '));
            setAdding(false);
            setNewPhone('');
            setNewName('');
            if (thenCall) onDialed(await startCall(data.phone, clientId, managerId));
            else onChanged();
        } catch (e: any) {
            setAddError(e?.message || 'Номер не сохранился');
        } finally {
            setAddBusy(false);
        }
    };

    // Имя у телефона — правка на месте (Ярослав, 16.12.2026).
    const [naming, setNaming] = useState<ContactPhone | null>(null);
    const [nameDraft, setNameDraft] = useState('');
    const [nameBusy, setNameBusy] = useState(false);
    const [nameError, setNameError] = useState<string | null>(null);
    const saveName = async () => {
        if (!naming) return;
        setNameBusy(true);
        setNameError(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/phone-name`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: naming.value, name: nameDraft }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Имя не сохранилось');
            setNaming(null);
            onChanged();
        } catch (e: any) {
            setNameError(e?.message || 'Имя не сохранилось');
        } finally {
            setNameBusy(false);
        }
    };

    // «Не тот номер» — по последнему номеру, на который звонили сегодня.
    const [marking, setMarking] = useState(false);
    const lastCall = log.find((event) => event.kind === 'call' && event.phone);
    const samePhone = (a: string, b: string) => a.replace(/\D/g, '').slice(-10) === b.replace(/\D/g, '').slice(-10);
    const lastDialed = lastCall?.phone
        && new Date(lastCall.at).toDateString() === new Date().toDateString()
        && phones.some((p) => samePhone(p.value, lastCall.phone!))
        ? lastCall.phone
        : null;
    // Разговор сегодня был — переносить без звонка нечего.
    const talkedToday = log.some((event) => event.kind === 'call' && event.answered
        && new Date(event.at).toDateString() === new Date().toDateString());
    const markPhone = async (phone: string, wrong: boolean) => {
        setMarking(true);
        setNoteError(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/wrong-phone`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, wrong }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Отметка не записалась');
            onChanged();
        } catch (e: any) {
            setNoteError(e?.message || 'Отметка не записалась');
        } finally {
            setMarking(false);
        }
    };
    // Телефоны — в одну строку (живые первыми, порядок задаёт карточка);
    // не влезли — кнопка «все N» разворачивает.
    const [allPhones, setAllPhones] = useState(false);
    const [phonesOverflow, setPhonesOverflow] = useState(false);
    const phonesRow = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const el = phonesRow.current;
        if (!el) return;
        const measure = () => {
            // Номер, влезший наполовину, прячем целиком — обрезанная плашка читается как мусор.
            let cut = false;
            Array.from(el.children).forEach((child) => {
                const node = child as HTMLElement;
                const fits = allPhones || node.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1;
                node.style.visibility = fits ? '' : 'hidden';
                if (!fits) cut = true;
            });
            setPhonesOverflow(cut);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [phones.length, allPhones]);

    // Письмо
    const [letterOpen, setLetterOpen] = useState(false);
    const [to, setTo] = useState('');
    const [subject, setSubject] = useState('');
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const [letterNote, setLetterNote] = useState<string | null>(null);
    const [letterError, setLetterError] = useState<string | null>(null);
    // Ключ письма: повторное нажатие «Отправить» не шлёт второе письмо.
    const letterKey = useRef<string>('');

    // Итог контакта
    const [comment, setComment] = useState('');
    const [nextDate, setNextDate] = useState('');
    const [saving, setSaving] = useState(false);
    const [noteMsg, setNoteMsg] = useState<string | null>(null);
    const [noteError, setNoteError] = useState<string | null>(null);

    // Почты клиента — галочками в «Кому» (Андрей 11.12.2026), в шапке их нет.
    const [pickerOpen, setPickerOpen] = useState(false);
    const splitTo = (value: string) => value.split(/[,;\s]+/).map((a) => a.trim()).filter(Boolean);
    const chosen = splitTo(to).map((a) => a.toLowerCase());
    const toggleAddress = (address: string) => {
        const list = splitTo(to);
        const has = list.some((a) => a.toLowerCase() === address.toLowerCase());
        setTo((has ? list.filter((a) => a.toLowerCase() !== address.toLowerCase()) : [...list, address]).join(', '));
    };

    const openLetter = () => {
        setTo('');
        setPickerOpen(emails.length > 0);
        setLetterOpen(true);
        setLetterNote(null);
        setLetterError(null);
        letterKey.current = `client-${clientId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    };

    const sendLetter = async () => {
        setSending(true);
        setLetterError(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/mail`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to, subject, text, clientKey: letterKey.current }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Письмо не ушло');
            setLetterOpen(false);
            setPickerOpen(false);
            setSubject('');
            setText('');
            setLetterNote(`Письмо на ${to} отправлено и привязано к клиенту.`);
            onChanged();
        } catch (e: any) {
            setLetterError(e?.message || 'Письмо не ушло');
        } finally {
            setSending(false);
        }
    };

    const saveNote = async (withoutCall = false) => {
        setSaving(true);
        setNoteError(null);
        setNoteMsg(null);
        try {
            const res = await fetch(`/api/clients/${clientId}/contact-note`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ comment, nextContactAt: nextDate, ...(withoutCall ? { withoutCall } : {}) }),
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw new Error(data?.error || 'Итог не сохранился');
            setComment('');
            setNextDate('');
            setNoteMsg(withoutCall
                ? `Клиент перенесён без звонка и вернётся в ваш план ${ruDate(nextDate)}.`
                : `Итог записан. Следующий контакт — ${ruDate(nextDate)}.`);
            onChanged();
        } catch (e: any) {
            setNoteError(e?.message || 'Итог не сохранился');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div data-train="client-contact" className="mb-3 border border-gray-200 bg-white text-xs">
            <div
                className="flex items-baseline gap-2 border-b border-gray-200 bg-gray-100 px-3 py-1"
                title={canMail
                    ? 'Звонок и письмо отсюда привязываются к клиенту, а не к заказу. Задача «развитие клиента» закроется, когда будет звонок или письмо и итог — комментарий и дата следующего контакта.'
                    : 'Звонок отсюда привязывается к клиенту, а не к заказу. Письма отправляет ИИ ОКК по вашей заявке. Задача «развитие клиента» закроется, когда будет разговор и итог — комментарий и дата следующего контакта. Звонить не нужно — «Перенести без звонка».'}
            >
                <span className="font-bold uppercase tracking-wide text-gray-700">Связаться с клиентом</span>
                <span className="truncate text-[11px] text-gray-500">{canMail ? 'звонок или письмо + итог закрывают задачу развития' : 'разговор + итог закрывают задачу развития'}</span>
            </div>

            {/* «Позвонить» шире за счёт «Итога»: на 13 дюймах не было видно имени рядом с номером. */}
            <div className="grid grid-cols-1 gap-px bg-gray-200 lg:grid-cols-[minmax(0,calc(33.333%+15px))_minmax(0,1fr)_minmax(0,calc(33.333%-15px))]">
                {/* Позвонить */}
                <div data-train="client-call" className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Позвонить</div>
                    {phones.length === 0 && (
                        <div className="text-gray-500">Телефонов нет — добавьте новый номер.</div>
                    )}
                    {phones.length > 0 && (
                        <div className="flex items-start gap-1">
                            {/* Одна строка; остальное — разворотом (Андрей 11.12.2026). */}
                            <div ref={phonesRow} className={`flex min-w-0 flex-1 gap-1 ${allPhones ? 'flex-wrap' : 'flex-nowrap overflow-hidden'}`}>
                                {phones.map((p) => (
                                    <span key={`${p.value}-${p.label}`} className="flex max-w-full items-center">
                                        <CallButton phone={p} clientId={clientId} managerId={managerId} onDone={onDialed} />
                                        <button
                                            type="button"
                                            onClick={() => { setNaming(p); setNameDraft(p.name ?? ''); setNameError(null); }}
                                            title={p.name ? `Исправить имя: ${p.name}` : 'Подписать, кто отвечает по номеру'}
                                            aria-label={`Имя у телефона ${p.value}`}
                                            className="shrink-0 p-1 text-gray-400 hover:text-gray-900"
                                        >
                                            <Pencil size={11} />
                                        </button>
                                    </span>
                                ))}
                            </div>
                            {(phonesOverflow || allPhones) && (
                                <button
                                    type="button"
                                    onClick={() => setAllPhones(!allPhones)}
                                    title={allPhones ? 'Свернуть в одну строку' : 'Показать все номера'}
                                    className="flex shrink-0 items-center gap-0.5 px-1 py-0.5 text-[11px] font-semibold text-blue-700 hover:underline"
                                >
                                    {allPhones ? <>свернуть <ChevronUp size={12} /></> : <>все {phones.length} <ChevronDown size={12} /></>}
                                </button>
                            )}
                        </div>
                    )}
                    {!managerId && phones.length > 0 && (
                        <div className="mt-1 text-[11px] text-red-700">Ваша учётная запись не связана с менеджером — звонить нечем. Скажите администратору.</div>
                    )}
                    {naming && (
                        <form className="mt-1" onSubmit={(e) => { e.preventDefault(); void saveName(); }}>
                            <div className="text-[11px] text-gray-500">
                                Кто отвечает по <span className="tabular-nums">{naming.value}</span>
                            </div>
                            <div className="flex items-center gap-2">
                                <input
                                    autoFocus
                                    value={nameDraft}
                                    onChange={(e) => setNameDraft(e.target.value)}
                                    placeholder="Как зовут"
                                    aria-label="Как зовут по этому номеру"
                                    maxLength={100}
                                    className="min-w-0 flex-1 border border-gray-300 px-2 py-1"
                                />
                                <button
                                    type="submit"
                                    disabled={nameBusy || nameDraft.trim().length < 2 || nameDraft.trim() === (naming.name ?? '')}
                                    className="shrink-0 bg-gray-900 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-white hover:bg-blue-600 disabled:opacity-30"
                                >
                                    {nameBusy ? 'Сохраняем…' : 'Сохранить'}
                                </button>
                                <button type="button" onClick={() => setNaming(null)} className="shrink-0 text-[11px] text-gray-500 hover:underline">
                                    Отменить
                                </button>
                            </div>
                            {!!naming.name && !!naming.otherPhones?.length && (
                                <div className="mt-0.5 text-[11px] text-gray-500">
                                    Сменится только у этого номера. Остальные останутся за «{naming.name}».
                                </div>
                            )}
                            {nameError && <FormError>{nameError}</FormError>}
                        </form>
                    )}
                    {!adding && (
                        <button type="button" onClick={() => { setAdding(true); setAddNote(null); }} className="mt-1 text-[11px] font-semibold text-blue-700 hover:underline">
                            + Новый номер
                        </button>
                    )}
                    {adding && (
                        <div className="mt-1 space-y-1">
                            <div className="flex gap-1">
                                <input type="tel" value={newPhone} onChange={(e) => setNewPhone(e.target.value)} placeholder="Телефон" aria-label="Новый телефон клиента" className="min-w-0 flex-1 border border-gray-300 px-2 py-1 tabular-nums" />
                                <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Как зовут" aria-label="Как зовут" maxLength={100} className="min-w-0 flex-1 border border-gray-300 px-2 py-1" />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => addPhone(true)}
                                    disabled={addBusy || !managerId || newPhone.replace(/\D/g, '').length < 10}
                                    className="flex items-center gap-1 bg-gray-900 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-white hover:bg-blue-600 disabled:opacity-30"
                                >
                                    {addBusy ? <Loader size={11} className="animate-spin" /> : <Phone size={11} />} Добавить и позвонить
                                </button>
                                <button
                                    type="button"
                                    onClick={() => addPhone(false)}
                                    disabled={addBusy || newPhone.replace(/\D/g, '').length < 10}
                                    title="Уже поговорили по этому номеру — разговор привяжется к клиенту"
                                    className="text-[11px] font-semibold text-blue-700 hover:underline disabled:opacity-40"
                                >
                                    Только добавить
                                </button>
                                <button type="button" onClick={() => { setAdding(false); setAddError(null); }} className="text-[11px] text-gray-500 hover:underline">
                                    Отменить
                                </button>
                            </div>
                        </div>
                    )}
                    {addError && <FormError>{addError}</FormError>}
                    {addNote && <div className="mt-1 text-[11px] text-green-800">{addNote}</div>}
                    {callNote && <div className="mt-2 text-[11px] text-gray-700">{callNote}</div>}
                    {callProblem && <FormError>{callProblem}</FormError>}
                    {wrongPhones.map((p) => (
                        <div key={p.value} className="mt-1 text-[11px] text-gray-500">
                            Не тот номер: <span className="tabular-nums line-through">{p.value}</span>{' '}
                            <button type="button" disabled={marking} onClick={() => markPhone(p.value, false)} className="font-semibold text-blue-700 hover:underline">
                                вернуть
                            </button>
                        </div>
                    ))}
                </div>

                {/* Заявка на письмо — пишет и отправляет ИИ ОКК */}
                {!canMail && (
                <div data-train="client-letter" className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Заявка на письмо</div>
                    <textarea
                        value={botRequest}
                        onChange={(e) => setBotRequest(e.target.value)}
                        rows={2}
                        maxLength={500}
                        placeholder="Что прислать клиенту"
                        aria-label="Что прислать клиенту"
                        className="w-full border border-gray-300 px-2 py-1"
                    />
                    {needEmail && (
                        <input
                            type="email"
                            value={botEmail}
                            onChange={(e) => setBotEmail(e.target.value)}
                            placeholder="Почта клиента"
                            aria-label="Почта клиента"
                            className="mt-1 w-full border border-gray-300 px-2 py-1"
                        />
                    )}
                    <button
                        type="button"
                        onClick={sendBotLetter}
                        disabled={botBusy || botRequest.trim().length < 3 || (needEmail && !botEmail.includes('@'))}
                        className="mt-1 flex items-center gap-1 border border-gray-900 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-gray-900 hover:bg-gray-900 hover:text-white disabled:opacity-40"
                    >
                        {botBusy ? <><Loader size={12} className="animate-spin" /> ИИ готовит…</> : <><Mail size={12} /> Передать ИИ ОКК</>}
                    </button>
                    <div className="mt-1 text-[11px] text-gray-500">Письмо напишет и отправит ИИ ОКК — на почту, вписанную в заявку, иначе на почту из карточки клиента.</div>
                    {botError && <FormError>{botError}</FormError>}
                    {botNote && <div className="mt-2 text-[11px] text-gray-700">{botNote}</div>}
                </div>
                )}

                {/* Написать письмо */}
                {canMail && (
                <div data-train="client-letter" className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Написать письмо</div>
                    {!letterOpen && (
                        <button
                            type="button"
                            onClick={openLetter}
                            className="flex items-center gap-1 border border-gray-900 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-gray-900 hover:bg-gray-900 hover:text-white"
                        >
                            <Mail size={12} /> Новое письмо
                        </button>
                    )}
                    {letterOpen && (
                        <div className="space-y-1.5">
                            <div className="relative">
                                <span className="text-[11px] text-gray-500">Кому</span>
                                <div className="flex">
                                    <input
                                        value={to}
                                        onChange={(e) => setTo(e.target.value)}
                                        className="min-w-0 flex-1 border border-gray-300 px-2 py-1"
                                        placeholder={emails.length ? 'выберите почты справа или впишите адрес' : 'почта клиента'}
                                    />
                                    {emails.length > 0 && (
                                        <button
                                            type="button"
                                            onClick={() => setPickerOpen(!pickerOpen)}
                                            title="Почты клиента"
                                            className="flex shrink-0 items-center border border-l-0 border-gray-300 px-1.5 hover:bg-gray-100"
                                        >
                                            <ChevronDown size={14} />
                                        </button>
                                    )}
                                </div>
                                {pickerOpen && emails.length > 0 && (
                                    <div className="absolute left-0 right-0 z-20 mt-px max-h-56 overflow-auto border border-gray-300 bg-white shadow-lg">
                                        {emails.map((e) => (
                                            <label key={`${e.value}-${e.label}`} className="flex cursor-pointer items-center gap-2 px-2 py-1 hover:bg-gray-50">
                                                <input type="checkbox" checked={chosen.includes(e.value.toLowerCase())} onChange={() => toggleAddress(e.value)} />
                                                <span className="truncate font-semibold text-gray-900">{e.value}</span>
                                                <span className="truncate text-[11px] text-gray-500">{e.label}</span>
                                            </label>
                                        ))}
                                        <button type="button" onClick={() => setPickerOpen(false)} className="w-full border-t border-gray-200 px-2 py-1 text-left text-[11px] font-semibold text-blue-700 hover:bg-gray-50">
                                            Готово
                                        </button>
                                    </div>
                                )}
                            </div>
                            <label className="block">
                                <span className="text-[11px] text-gray-500">Тема</span>
                                <input value={subject} onChange={(e) => setSubject(e.target.value)} className="w-full border border-gray-300 px-2 py-1" placeholder={`Для ${clientName}`} />
                            </label>
                            <label className="block">
                                <span className="text-[11px] text-gray-500">Текст</span>
                                <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className="w-full border border-gray-300 px-2 py-1" />
                            </label>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={sendLetter}
                                    disabled={sending || !to.trim() || !subject.trim() || !text.trim()}
                                    className="bg-gray-900 px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-white hover:bg-blue-600 disabled:opacity-30"
                                >
                                    {sending ? 'Отправляем…' : 'Отправить'}
                                </button>
                                <button type="button" onClick={() => { setLetterOpen(false); setPickerOpen(false); }} className="text-[11px] font-semibold text-gray-500 hover:underline">
                                    Отменить
                                </button>
                            </div>
                            {letterError && <FormError>{letterError}</FormError>}
                        </div>
                    )}
                    {letterNote && <div className="mt-2 text-[11px] text-gray-700">{letterNote}</div>}
                </div>
                )}

                {/* Итог контакта */}
                <div data-train="client-note" className="bg-white px-3 py-2">
                    <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Итог контакта</div>
                    <textarea
                        value={comment}
                        onChange={(e) => setComment(e.target.value)}
                        rows={2}
                        placeholder="Чем закончился разговор"
                        aria-label="Комментарий — чем закончился разговор"
                        className="w-full border border-gray-300 px-2 py-1"
                    />
                    <div className="mt-1 flex items-center gap-1">
                        <input
                            type="date"
                            min={tomorrow()}
                            value={nextDate}
                            onChange={(e) => setNextDate(e.target.value)}
                            title="Дата следующего контакта"
                            aria-label="Дата следующего контакта"
                            className="min-w-0 flex-1 border border-gray-300 px-2 py-1"
                        />
                        <button
                            type="button"
                            onClick={() => saveNote()}
                            disabled={saving || !comment.trim() || !nextDate}
                            className="shrink-0 bg-gray-900 px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-white hover:bg-blue-600 disabled:opacity-30"
                        >
                            {saving ? 'Сохраняем…' : 'Записать итог'}
                        </button>
                    </div>
                    {!canMail && !talkedToday && (
                        <button
                            type="button"
                            onClick={() => saveNote(true)}
                            disabled={saving || !comment.trim() || !nextDate}
                            title={comment.trim() && nextDate
                                ? 'Клиент уйдёт из сегодняшнего плана и вернётся в этот день. Контактом не засчитается.'
                                : 'Звонить сегодня не нужно: напишите причину и поставьте дату'}
                            className="mr-1 mt-1 border border-gray-300 px-2 py-0.5 text-[11px] font-semibold text-gray-700 hover:border-gray-900 disabled:opacity-40"
                        >
                            Перенести без звонка
                        </button>
                    )}
                    {lastDialed && (
                        <button
                            type="button"
                            disabled={marking}
                            onClick={() => markPhone(lastDialed, true)}
                            title="Ответила другая компания или человек. Номер останется в карточке с отметкой, но в «Позвонить» его не будет."
                            className="mt-1 border border-gray-300 px-2 py-0.5 text-[11px] font-semibold text-gray-700 hover:border-gray-900 disabled:opacity-40"
                        >
                            Не тот номер: <span className="tabular-nums">{lastDialed}</span>
                        </button>
                    )}
                    {noteMsg && <div className="mt-2 flex items-center gap-1 text-[11px] text-green-800"><Check size={12} /> {noteMsg}</div>}
                    {noteError && <FormError>{noteError}</FormError>}
                </div>
            </div>

            {log.length > 0 && (
                <div className="border-t border-gray-200">
                    <div className="bg-gray-50 px-3 py-1 text-[11px] font-bold uppercase tracking-wide text-gray-500">Контакты из карточки</div>
                    <div className="max-h-20 overflow-auto">
                        {log.map((event, index) => (
                            <div key={`${event.at}-${index}`} className="flex gap-3 border-b border-gray-100 px-3 py-1">
                                <span className="w-28 shrink-0 tabular-nums text-gray-500">{ruDateTime(event.at)}</span>
                                <span className="w-14 shrink-0 font-semibold text-gray-700">{KIND_LABEL[event.kind]}</span>
                                <span className="min-w-0 flex-1 text-gray-900">
                                    {event.text}
                                    {event.kind === 'note' && event.nextContactAt && (
                                        <span className="text-gray-500"> · следующий контакт {ruDate(event.nextContactAt)}</span>
                                    )}
                                    {event.marks && <LetterMarksLine marks={event.marks} />}
                                </span>
                                {event.recordingUrl && <span className="shrink-0"><CallRecordingButton url={event.recordingUrl} /></span>}
                                {event.by && <span className="shrink-0 text-gray-500">{event.by}</span>}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
